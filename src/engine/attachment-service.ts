import { PROJECTS_KEY, readProjectRecords } from '../projects/project-records'
import { companionImageIds, COMPANION_KEY } from '../companion/store'
// attachmentService — the single authority for attachment lifecycle. The UI never
// touches IndexedDB, OPFS, Blob, objectURL, or base64 directly.
import { newStableId, materialModesFor, type Attachment, type MaterialModes, type PdfAttachmentSource, type StableId } from './types'
import { saveAttachmentRow, saveAttachmentRows, getAttachmentRow, deleteAttachment as deleteAttachmentRow, attachmentExists, getConversation, type StoredAttachmentRow } from '../storage/storage'
import { idbRunTxn, idbUpdate } from '../storage/idb'
import { getBranch } from '../branches/branch-store'
import { BRANCH_DRAFT_PREFIX } from '../branches/branch-types'
import { persistBinary, readBinary, deleteBinary, type StoredBinary } from '../storage/binary-store'
import { PreviewReadQueue } from './preview-read-queue'

export type AttachmentErrorKind = 'unsupported-format' | 'read-failed' | 'missing-attachment' | 'image-too-large'
export class AttachmentError extends Error { readonly kind: AttachmentErrorKind; constructor(kind: AttachmentErrorKind, m: string) { super(m); this.kind = kind } }
export function attachmentErrorLabel(kind: AttachmentErrorKind): string {
  switch (kind) {
    case 'unsupported-format': return '不支持的图片格式（支持 JPEG/PNG/GIF/WebP）。'
    case 'read-failed': return '图片读取失败，请重试。'
    case 'missing-attachment': return '图片附件已丢失，请重新添加。'
    case 'image-too-large': return '图片过大，请换一张较小的图片。'
    default: return '图片处理失败。'
  }
}

const SUPPORTED_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
type PreviewUrlEntry = { url?: string; pending?: Promise<string>; refs: number; controller?: AbortController }
const urlRegistry = new Map<string, PreviewUrlEntry>()
const previewReads = new PreviewReadQueue(typeof navigator !== 'undefined' && navigator.hardwareConcurrency >= 8 ? 4 : 2)
const pdfPreviewRenders = new PreviewReadQueue(1)

async function previewBlobOf(id: StableId, active: () => boolean, signal?: AbortSignal): Promise<Blob> {
  const row = await getAttachmentRow(id)
  if (!row?.meta.source?.previewDeferred) return blobOf(id)
  return pdfPreviewRenders.run(async () => {
    if (!active()) throw new AttachmentError('read-failed', 'preview released')
    const latest = await getAttachmentRow(id)
    if (!latest) throw new AttachmentError('missing-attachment', 'attachment missing')
    const source = latest.meta.source
    if (!source?.previewDeferred) return blobOf(id)
    if (!source.documentId) throw new AttachmentError('missing-attachment', 'PDF source missing')
    const { readDocumentSourceBlob } = await import('../documents/document-service')
    const { openPdfSession, closePdfSession, renderSessionThumbnail } = await import('../pdf/pdf-session')
    const original = await readDocumentSourceBlob(source.documentId)
    if (!active()) throw new AttachmentError('read-failed', 'preview released')
    const { session } = await openPdfSession(original)
    try {
      if (!active()) throw new AttachmentError('read-failed', 'preview released')
      const { blob } = await renderSessionThumbnail(session, source.pageNumber, 1280, signal)
      if (!active()) throw new AttachmentError('read-failed', 'preview released')
      // Atomic update of an existing row: deleting a draft while rendering cannot resurrect it.
      await idbUpdate('attachments', id, current => ({ ...current,
        meta: { ...current.meta, mimeType: blob.type, size: blob.size, updatedAt: Date.now(), source: { ...current.meta.source, previewDeferred: false } },
        binary: { storage: 'idb', blob, size: blob.size, mimeType: blob.type },
      }))
      if (latest.binary?.storage === 'opfs') { try { await deleteBinary(latest.binary) } catch { /* cleaned by orphan collection */ } }
      return blob
    } finally { await closePdfSession(session) }
  })
}

export function isSupportedImage(file: { type: string; size: number }): boolean { return SUPPORTED_MIME.has(file.type) && file.size > 0 }

// ---- batch write with all-or-nothing semantics (Stage 9.4D.1) ----------------
// Binary bytes are persisted to OPFS FIRST (each gets a unique app path), refs are
// collected, then ALL metadata rows are committed in ONE IndexedDB transaction.
// If ANY binary write fails, the whole batch falls back to storage:'idb' (every blob
// goes inline in IndexedDB), so a transient OPFS failure never fails the upload and
// there is never a mix of partial-OPFS + partial-IDB for a single batch. Only a
// Quota / IndexedDB-write failure surfaces as an error (after cleaning staged OPFS).
async function stageAttachmentRows(metas: Attachment[], blobs: Blob[]): Promise<StoredAttachmentRow[]> {
  if (metas.length === 0) return []
  for (const m of metas) {
    if (!(m && typeof m.id === 'string')) throw new AttachmentError('read-failed', 'invalid attachment meta')
  }
  const written: StoredBinary[] = []
  const needIdbFallback = await persistAllOpfs('attachments', metas, blobs, written)
  let refs: StoredBinary[]
  if (!needIdbFallback) refs = written
  else {
    for (const w of written) { try { await deleteBinary(w) } catch { /* orphan */ } }
    refs = blobs.map(b => ({ storage: 'idb', blob: b, size: b.size, mimeType: b.type || 'application/octet-stream' }))
  }
  try {
    for (const ref of refs) {
      if (ref.storage === 'idb' && typeof File !== 'undefined' && ref.blob instanceof File) {
        // Detach native Android picker files from their content URI before IndexedDB
        // commits the transaction. The copy also survives picker permission expiry.
        ref.blob = new Blob([await ref.blob.arrayBuffer()], { type: ref.mimeType })
      }
    }
  } catch {
    await Promise.allSettled(refs.map(ref => deleteBinary(ref)))
    throw new AttachmentError('read-failed', 'could not read selected image files')
  }
  return metas.map((m, i) => ({ id: m.id, meta: m, binary: refs[i], recordVersion: 2 }))
}

async function writeBatch(namespace: 'attachments', metas: Attachment[], blobs: Blob[]): Promise<StoredAttachmentRow[]> {
  if (metas.length === 0) return []
  const rows = await stageAttachmentRows(metas, blobs)
  try { await saveAttachmentRows(rows) }
  catch (e) { for (const rrow of rows) { if (rrow.binary && rrow.binary.storage === 'opfs') { try { await deleteBinary(rrow.binary) } catch { /* orphan */ } } } throw e }
  return rows
}

/** Try to persist every blob to OPFS (requireOpfsWhenAvailable). Returns true if ANY write */
function persistAllOpfs(namespace: 'attachments', metas: Attachment[], blobs: Blob[], written: StoredBinary[]): Promise<boolean> {
  return (async () => {
    try {
      for (let i = 0; i < metas.length; i++) {
        const ref = await persistBinary(namespace, metas[i].id, blobs[i], { requireOpfsWhenAvailable: true })
        written.push(ref)
      }
      return false
    } catch {
      return true
    }
  })()
}

export async function saveFiles(files: File[]): Promise<Attachment[]> {
  const now = Date.now()
  const metas: Attachment[] = []
  const blobs: Blob[] = []
  for (const f of files) {
    if (!isSupportedImage(f)) throw new AttachmentError('unsupported-format', 'unsupported image');
    metas.push({ id: newStableId(), name: f.name, mimeType: f.type, size: f.size, createdAt: now, updatedAt: now });
    blobs.push(f);
  }
  await writeBatch('attachments', metas, blobs);
  return metas;
}

export type GeneratedImageInput = { blob: Blob; name: string; source?: PdfAttachmentSource; ocr?: import('../api/deepseek-ocr').OcrPage; transcript?: import('../youtube/transcript').YoutubeTranscript }

export type DraftOwnership = { conversationId: string; text: string; existingImageIds: string[] }

/**
 * Commit a set of generated attachment binaries PLUS their Draft ownership ATOMICALLY.
 * Binary bytes are staged to OPFS first (never in the IDB txn), then ONE readwrite
 * transaction across ['attachments','settings'] commits the attachment metadata rows AND
 * the draft:<conversationId> row together (resolve on transaction.oncomplete). A failure
 * commits NEITHER; staged OPFS binaries are deleted best-effort. This is the true
 * write-first/stage/commit/cleanup shape for PDF Context / Document->Context / image uploads.
 */
export type DraftCommitDeps = {
  failTxn?: boolean
  /** Text and images can change while large binaries are staging. */
  getCurrentDraft?: () => { text: string; imageIds: string[]; materialModes?: MaterialModes }
}
export async function saveGeneratedImagesAndDraft(images: GeneratedImageInput[], draft: DraftOwnership, deps: DraftCommitDeps = {}): Promise<Attachment[]> {
  // Verify the target conversation still exists BEFORE staging/committing. Never allow
  // getDraft on a deleted conversation to create a durable orphan attachment graph.
  if (!(await getConversation(draft.conversationId))) {
    throw new AttachmentError('read-failed', '目标会话已不存在，无法加入。')
  }
  const now = Date.now()
  const metas: Attachment[] = []
  const blobs: Blob[] = []
  for (const g of images) {
    if (!(g.blob instanceof Blob) || g.blob.size <= 0) throw new AttachmentError('read-failed', 'empty blob')
    if (!SUPPORTED_MIME.has(g.blob.type)) throw new AttachmentError('unsupported-format', 'unsupported image')
    metas.push({ id: newStableId(), name: g.name || 'generated.jpg', mimeType: g.blob.type, size: g.blob.size, createdAt: now, updatedAt: now, ...(g.source ? { source: g.source } : {}), ...(g.ocr ? { ocr: g.ocr } : {}), ...(g.transcript ? { transcript: g.transcript } : {}) })
    blobs.push(g.blob)
  }
  const rows = await stageAttachmentRows(metas, blobs)
  try {
    await idbRunTxn(['attachments', 'settings'], (txn) => {
      // Test seam: abort the metadata transaction (used by failure-injection tests to prove
      // neither attachment rows nor draft refs commit, and staged OPFS binaries are cleaned).
      if (deps.failTxn) { txn.abort(); return }
      const aos = txn.objectStore('attachments')
      for (const row of rows) aos.put(row)
      const sos = txn.objectStore('settings')
      const newIds = rows.map(r => r.id)
      const current = deps.getCurrentDraft?.()
      const text = current?.text ?? draft.text
      const imageIds = [...new Set([...(current?.imageIds ?? draft.existingImageIds), ...newIds])]
      if (text !== '' || imageIds.length > 0) {
        sos.put({ key: 'draft:' + draft.conversationId, value: { version: 1, text, imageIds, ...materialModesFor(imageIds, current?.materialModes) } })
      } else {
        sos.delete('draft:' + draft.conversationId)
      }
    })
  } catch (e) {
    // Best-effort cleanup of staged OPFS binaries after a failed metadata transaction.
    for (const row of rows) { if (row.binary && row.binary.storage === 'opfs') { try { await deleteBinary(row.binary) } catch { /* orphan */ } } }
    throw e
  }
  return rows.map(r => r.meta)
}

export type BranchDraftOwnership = { branchId: string; text: string; existingImageIds: string[] }

/**
 * Branch variant of the atomic attachment-ownership commit. Binary bytes are staged to
 * OPFS first; then ONE readwrite transaction across ['attachments','settings'] commits the
 * attachment metadata rows AND the 'draft-branch:<branchId>' draft row together. A failure
 * commits NEITHER; staged binaries are cleaned. Never fire-and-forget the draft after
 * saving attachments (the v1 atomicity rule applies to branches equally).
 */
export async function saveGeneratedImagesAndBranchDraft(images: GeneratedImageInput[], draft: BranchDraftOwnership, deps: DraftCommitDeps = {}): Promise<Attachment[]> {
  // Deletion protection: never commit an attachment/draft ownership graph for a deleted branch.
  if (!(await getBranch(draft.branchId))) throw new AttachmentError('missing-attachment', '分支不存在或已删除，无法保存附件')
  const now = Date.now()
  const metas: Attachment[] = []
  const blobs: Blob[] = []
  for (const g of images) {
    if (!(g.blob instanceof Blob) || g.blob.size <= 0) throw new AttachmentError('read-failed', 'empty blob')
    if (!SUPPORTED_MIME.has(g.blob.type)) throw new AttachmentError('unsupported-format', 'unsupported image')
    metas.push({ id: newStableId(), name: g.name || 'generated.jpg', mimeType: g.blob.type, size: g.blob.size, createdAt: now, updatedAt: now, ...(g.source ? { source: g.source } : {}), ...(g.ocr ? { ocr: g.ocr } : {}), ...(g.transcript ? { transcript: g.transcript } : {}) })
    blobs.push(g.blob)
  }
  const rows = await stageAttachmentRows(metas, blobs)
  try {
    await idbRunTxn(['attachments', 'settings', 'conversationBranches'], (txn) => {
      if (deps.failTxn) { txn.abort(); return }
      const owner = txn.objectStore('conversationBranches').getKey(draft.branchId)
      owner.onsuccess = () => {
        if (owner.result === undefined) { txn.abort(); return }
        const aos = txn.objectStore('attachments')
        for (const row of rows) aos.put(row)
        const sos = txn.objectStore('settings')
        const newIds = rows.map(r => r.id)
        const current = deps.getCurrentDraft?.()
        const text = current?.text ?? draft.text
        const imageIds = [...new Set([...(current?.imageIds ?? draft.existingImageIds), ...newIds])]
        const key = BRANCH_DRAFT_PREFIX + draft.branchId
        if (text !== '' || imageIds.length > 0) {
          sos.put({ key, value: { version: 1, text, imageIds, ...materialModesFor(imageIds, current?.materialModes) } })
        } else {
          sos.delete(key)
        }
      }
    })
  } catch (e) {
    for (const row of rows) { if (row.binary && row.binary.storage === 'opfs') { try { await deleteBinary(row.binary) } catch { /* orphan */ } } }
    throw e
  }
  return rows.map(r => r.meta)
}

/**
 * Atomic ordinary-image upload into a Draft. Converts File[] to GeneratedImageInput, applies
 * the SAME validation as saveFiles (unsupported format / too large), then commits the
 * attachment metadata rows AND the draft:<conversationId> row in ONE IndexedDB transaction
 * (via saveGeneratedImagesAndDraft). On failure neither commits and staged OPFS binaries are
 * cleaned. This is the ordinary-image equivalent of the PDF Context atomic path (P0). */
export async function saveImagesAndDraft(files: File[], draft: DraftOwnership, deps: DraftCommitDeps = {}): Promise<Attachment[]> {
  const inputs: GeneratedImageInput[] = files.map((f) => {
    if (!isSupportedImage(f)) throw new AttachmentError('unsupported-format', 'unsupported image')
    return { blob: f, name: f.name }
  })
  return saveGeneratedImagesAndDraft(inputs, draft, deps)
}

function generatedImages(images: GeneratedImageInput[]) {
  if (!Array.isArray(images) || images.length === 0) throw new AttachmentError('read-failed', 'no generated images');
  const now = Date.now()
  const metas: Attachment[] = []
  const blobs: Blob[] = []
  for (const g of images) {
    if (!(g.blob instanceof Blob) || g.blob.size <= 0) throw new AttachmentError('read-failed', 'empty blob');
    if (!SUPPORTED_MIME.has(g.blob.type)) throw new AttachmentError('unsupported-format', 'unsupported image');
    metas.push({ id: newStableId(), name: g.name || 'generated.jpg', mimeType: g.blob.type, size: g.blob.size, createdAt: now, updatedAt: now, ...(g.source ? { source: g.source } : {}), ...(g.ocr ? { ocr: g.ocr } : {}), ...(g.transcript ? { transcript: g.transcript } : {}) });
    blobs.push(g.blob);
  }
  return { metas, blobs }
}

export async function saveGeneratedImages(images: GeneratedImageInput[]): Promise<Attachment[]> {
  const { metas, blobs } = generatedImages(images)
  await writeBatch('attachments', metas, blobs)
  return metas;
}

/** Atomically publish staged assets together with the setting that references them. */
export async function saveGeneratedImagesWithSetting(
  images: GeneratedImageInput[],
  key: string,
  update: (value: unknown, ids: string[]) => unknown,
  isCancelled?: () => boolean,
): Promise<boolean> {
  if (isCancelled?.()) return false
  const { metas, blobs } = generatedImages(images)
  const rows = await stageAttachmentRows(metas, blobs)
  let cancelled = false
  let updateError: unknown
  try {
    await idbRunTxn(['attachments', 'settings'], txn => {
      const settings = txn.objectStore('settings')
      const request = settings.get(key)
      request.onsuccess = () => {
        try {
          if (isCancelled?.()) { cancelled = true; txn.abort(); return }
          const value = update(request.result?.value, rows.map(row => row.id))
          for (const row of rows) txn.objectStore('attachments').put(row)
          const write = settings.put({ key, value })
          write.onsuccess = () => {
            if (isCancelled?.()) { cancelled = true; txn.abort() }
          }
        } catch (error) {
          updateError = error
          txn.abort()
        }
      }
    })
    return true
  } catch (error) {
    await Promise.allSettled(rows.flatMap(row => row.binary?.storage === 'opfs' ? [deleteBinary(row.binary)] : []))
    if (cancelled) return false
    throw updateError ?? error
  }
}

export async function sumAttachmentBytes(ids: StableId[]): Promise<number> {
  let total = 0
  for (const id of ids) { const a = await getAttachment(id); if (a) total += a.size }
  return total
}


export async function getAttachment(id: StableId): Promise<Attachment | undefined> { const row = await getAttachmentRow(id); return row ? row.meta : undefined }
export async function getAttachments(ids: StableId[]): Promise<Attachment[]> {
  const out: Attachment[] = []
  for (const id of ids) { const a = await getAttachment(id); if (a) out.push(a) }
  return out
}
export async function existsAttachment(id: StableId): Promise<boolean> { return attachmentExists(id) }

async function blobOf(id: StableId): Promise<Blob> {
  const row = await getAttachmentRow(id);
  if (!row) throw new AttachmentError('missing-attachment', 'attachment missing');
  try {
    if (row.binary) return await readBinary(row.binary);
    if (row.blob instanceof Blob) return row.blob;
    throw new Error('no binary');
  } catch (e) {
    if (e instanceof AttachmentError) throw e;
    throw new AttachmentError('missing-attachment', 'binary missing');
  }
}

export async function ensurePreviewUrl(id: StableId): Promise<string> {
  const existing = urlRegistry.get(id)
  if (existing) {
    existing.refs++
    if (existing.url) return existing.url
    return existing.pending!
  }
  const entry: PreviewUrlEntry = { refs: 1, controller: new AbortController() }
  urlRegistry.set(id, entry)
  entry.pending = previewReads.run(() => {
    if (urlRegistry.get(id) !== entry || entry.refs <= 0) throw new AttachmentError('read-failed', 'preview released')
    return previewBlobOf(id, () => urlRegistry.get(id) === entry && entry.refs > 0, entry.controller?.signal)
  }).then(blob => {
    // The last consumer may have unmounted while IndexedDB/OPFS was still being read.
    // Do not create an ownerless object URL after that happens.
    if (urlRegistry.get(id) !== entry || entry.refs <= 0) throw new AttachmentError('read-failed', 'preview released')
    const url = URL.createObjectURL(blob)
    entry.url = url
    entry.pending = undefined
    return url
  }).catch(error => {
    if (urlRegistry.get(id) === entry) urlRegistry.delete(id)
    throw error
  })
  return entry.pending
}
export function releasePreviewUrl(id: StableId): void {
  const e = urlRegistry.get(id); if (!e) return; e.refs--;
  if (e.refs <= 0) { e.controller?.abort(); urlRegistry.delete(id); if (e.url) URL.revokeObjectURL(e.url) }
}

export async function readAttachmentImage(id: StableId): Promise<Blob> {
  return previewBlobOf(id, () => true)
}

export async function toDataUrl(id: StableId): Promise<string> {
  return imageBlobToDataUrl(await readAttachmentImage(id))
}

export async function imageBlobToDataUrl(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let bin = ''; const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as any)
  return 'data:' + blob.type + ';base64,' + btoa(bin)
}

export async function deleteAttachment(id: StableId): Promise<void> {
  const e = urlRegistry.get(id); if (e) { e.controller?.abort(); if (e.url) URL.revokeObjectURL(e.url); urlRegistry.delete(id) }
  const row = await getAttachmentRow(id);
  await deleteAttachmentRow(id);
  if (row && row.binary && row.binary.storage === 'opfs') { try { await deleteBinary(row.binary) } catch { /* orphan */ } }
}
export function releaseAllPreviews(): void { for (const [id, e] of urlRegistry) { e.controller?.abort(); if (e.url) URL.revokeObjectURL(e.url); urlRegistry.delete(id) } }

/** Read graph roots and delete unreferenced metadata in the same transaction. */
async function purgeUnusedAttachments(ids?: Iterable<StableId>, cutoff = Infinity): Promise<number> {
  const candidates = ids === undefined ? undefined : [...new Set(ids)]
  if (candidates?.length === 0) return 0
  const removed: StoredAttachmentRow[] = []
  await idbRunTxn(['conversations', 'conversationBranches', 'settings', 'attachments'], txn => {
    const live = new Set<string>()
    const attachments = txn.objectStore('attachments')
    let pending = 3
    const remove = (row: StoredAttachmentRow | undefined) => {
      if (!row || live.has(row.id) || (row.meta?.createdAt ?? 0) >= cutoff) return
      attachments.delete(row.id)
      removed.push(row)
    }
    const finishRoot = () => {
      if (--pending !== 0) return
      if (candidates) {
        for (const id of candidates) {
          if (live.has(id)) continue
          const request = attachments.get(id)
          request.onsuccess = () => remove(request.result)
        }
      } else {
        const request = attachments.openCursor()
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) return
          remove(cursor.value)
          cursor.continue()
        }
      }
    }
    for (const name of ['conversations', 'conversationBranches']) {
      const request = txn.objectStore(name).getAll()
      request.onsuccess = () => {
        for (const row of request.result) {
          for (const message of row.messages ?? []) for (const id of message.images ?? []) live.add(id)
        }
        finishRoot()
      }
    }
    const settings = txn.objectStore('settings').getAll()
    settings.onsuccess = () => {
      for (const { key, value } of settings.result) {
        if (key === COMPANION_KEY) for (const id of companionImageIds(value)) live.add(id)
        if (key === PROJECTS_KEY) {
          for (const project of readProjectRecords(value)) for (const id of project.attachmentIds) live.add(id)
        }
        if (typeof key === 'string' && (key.startsWith('draft:') || key.startsWith(BRANCH_DRAFT_PREFIX))) {
          if (Array.isArray(value?.imageIds)) for (const id of value.imageIds) live.add(id)
        }
      }
      finishRoot()
    }
  })
  await Promise.allSettled(removed.map(async row => {
    const entry = urlRegistry.get(row.id)
    if (entry) {
      entry.controller?.abort()
      if (entry.url) URL.revokeObjectURL(entry.url)
      urlRegistry.delete(row.id)
    }
    if (row.binary?.storage === 'opfs') await deleteBinary(row.binary)
  }))
  return removed.length
}

export async function deleteUnreferencedAttachments(ids: Iterable<StableId>): Promise<void> {
  try { await purgeUnusedAttachments(ids) } catch { /* retried by orphan cleanup */ }
}

/** Background sweeps leave recently staged attachments alone. */
export async function cleanupOrphanAttachments(graceMs = 24 * 60 * 60 * 1000): Promise<{ removed: number }> {
  try { return { removed: await purgeUnusedAttachments(undefined, Date.now() - graceMs) } }
  catch { return { removed: 0 } }
}

/** Model projection keeps the saved preview, but OCR attachments transmit text only. */
export async function toModelAttachment(id: StableId, mode?: 'image' | 'ocr'): Promise<string | { text: string }> {
  const meta = await getAttachment(id)
  const ocr = mode === 'image' ? undefined : meta?.ocr ?? (mode === 'ocr' ? meta?.materialOcr : undefined)
  if (ocr) {
    const { validOcrPage, ocrContextText } = await import('../api/deepseek-ocr')
    if (!validOcrPage(ocr)) throw new AttachmentError('read-failed', 'invalid OCR metadata')
    return { text: ocrContextText(ocr, meta.name) }
  }
  if (meta?.transcript) { const {validTranscript,transcriptContext}=await import('../youtube/transcript'); if(!validTranscript(meta.transcript))throw new AttachmentError('read-failed','invalid transcript'); return {text:transcriptContext(meta.transcript)} }
  if (mode === 'ocr' && meta) return { text: '【OCR · ' + meta.name + '】\n（此附件的 OCR 文字已清除或不可用。）' }
  if (mode === 'ocr') throw new AttachmentError('read-failed', 'missing OCR metadata')
  return toDataUrl(id)
}
