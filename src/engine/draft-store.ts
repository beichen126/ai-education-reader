import { useSyncExternalStore } from 'react'
import { materialModesFor, type MaterialModes, type StableId } from './types'
import type { DeepSeekDocument } from '../api/deepseek-documents'
import { getSetting, setSetting, deleteSetting } from '../storage/storage'
import { existsAttachment } from './attachment-service'

/**
 * Per-conversation composer draft. The in-memory map is the synchronous source of
 * truth for React; persistence to IndexedDB (settings store, namespaced key
 * draft:<conversationId>) is a best-effort async layer so drafts survive reloads.
 * Non-empty drafts are persisted; empty drafts are not kept as rows.
 */
export type Draft = { text: string; imageIds: StableId[]; materialModes?: MaterialModes }
const KEY = 'draft:'
const BRANCH_PREFIX = 'B:'
/** The persisted settings key for a conversation's draft (used by atomic send accept). */
export function draftSettingKey(conversationId: string): string { return KEY + conversationId }
/** In-memory draft-map key for a branch thread (keeps root + branch drafts isolated). */
export function branchThreadKey(branchId: StableId): string { return BRANCH_PREFIX + branchId }
/** The persisted settings key for a branch's draft (isolated namespace, never collides with root). */
export function branchDraftSettingKey(branchId: StableId): string { return 'draft-branch:' + branchId }
/** Map a draft thread key to its persisted settings key. Root keeps the v1 'draft:<id>' shape. */
function storageKeyFor(threadId: string): string {
  if (threadId.startsWith(BRANCH_PREFIX)) return 'draft-branch:' + threadId.slice(BRANCH_PREFIX.length)
  return KEY + threadId
}
const VERSION = 1
const TEXT_DEBOUNCE_MS = 500

const drafts = new Map<string, Draft>()
// Remote file references are kept for the current app session, keyed by the same thread as text.
const documentDrafts = new Map<string, DeepSeekDocument[]>()
const emptyDocuments: DeepSeekDocument[] = []
const subs = new Set<() => void>()
const textTimers = new Map<string, ReturnType<typeof setTimeout>>()

function emit() { subs.forEach(f => f()) }
function subscribe(fn: () => void) { subs.add(fn); return () => { subs.delete(fn) } }

export function setDraftDocuments(id: string, documents: DeepSeekDocument[]): void {
  if (documents.length) documentDrafts.set(id, documents)
  else documentDrafts.delete(id)
  emit()
}

export function useDraftDocuments(id: string): DeepSeekDocument[] {
  return useSyncExternalStore(subscribe, () => documentDrafts.get(id) ?? emptyDocuments)
}

/** Stable reference: materializes an empty draft on first read so useSyncExternalStore sees a constant snapshot. */
export function getDraft(id: string): Draft {
  let d = drafts.get(id)
  if (!d) { d = { text: '', imageIds: [] }; drafts.set(id, d) }
  return d
}
function put(id: string, d: Draft) { drafts.set(id, d); emit() }
function cancelTextTimer(id: string) { const t = textTimers.get(id); if (t !== undefined) { clearTimeout(t); textTimers.delete(id) } }

const pendingDraftWrites = new Set<Promise<void>>()
async function writeDraft(id: string): Promise<void> {
  const d = drafts.get(id)
  // An empty draft leaves no storage row -> no stale empty entries.
  if (!d || (d.text === '' && d.imageIds.length === 0)) {
    await deleteSetting(storageKeyFor(id))
    return
  }
  await setSetting(storageKeyFor(id), { version: VERSION, ...d })
}
function persistDraft(id: string, strict = false): Promise<void> {
  const write = writeDraft(id)
  pendingDraftWrites.add(write)
  const handled = write.finally(() => pendingDraftWrites.delete(write))
  return strict ? handled : handled.catch(e => { console.error('[draft] persist failed', id, e) })
}

/** Text is debounced so a keystroke storm doesn't spam IndexedDB transactions. */
export function setDraftText(id: string, text: string): void {
  put(id, { ...getDraft(id), text })
  cancelTextTimer(id)
  textTimers.set(id, setTimeout(() => { textTimers.delete(id); void persistDraft(id) }, TEXT_DEBOUNCE_MS))
}

export function addDraftImages(id: string, ids: StableId[]): void {
  const cur = getDraft(id)
  put(id, { ...cur, imageIds: [...new Set([...cur.imageIds, ...ids])] })
  void persistDraft(id)
}

export function replaceDraftImageSelection(id: string, scope: readonly StableId[], selected: readonly StableId[], modes?: MaterialModes): void {
  const current = getDraft(id)
  const scoped = new Set(scope)
  const chosen = new Set(selected)
  const retained = current.imageIds.filter(image => !scoped.has(image) || chosen.has(image))
  const imageIds = [...new Set([...retained, ...selected])]
  const keptModes = materialModesFor(imageIds.filter(image => !scoped.has(image)), current.materialModes)
  put(id, { text: current.text, imageIds, ...materialModesFor(imageIds, { ...keptModes.materialModes, ...modes }) })
  void persistDraft(id)
}
/** Update the in-memory draft object without any database write. Used when the durable
 *  draft row was already committed atomically (e.g. PDF Context commit) — must NOT issue a
 *  second DB mutation. */
export function updateDraftMemory(id: string, d: Draft): void {
  put(id, d)
}
export function removeDraftImages(id: string, ids: readonly StableId[]): Promise<void> {
  const cur = getDraft(id)
  const removed = new Set(ids)
  const imageIds = cur.imageIds.filter(x => !removed.has(x))
  put(id, { text: cur.text, imageIds, ...materialModesFor(imageIds, cur.materialModes) })
  return persistDraft(id)
}
export function removeDraftImage(id: string, img: StableId): void { void removeDraftImages(id, [img]) }

/** Clear text + image ids WITHOUT deleting attachments (ownership moves to a Message on send).
 * Memory is updated synchronously; the persisted row is removed and awaited. */
export async function clearDraft(id: string): Promise<void> {
  clearDraftMemory(id)
  try { await deleteSetting(storageKeyFor(id)) } catch (e) { console.error('[draft] clear delete failed', id, e) }
}
export async function deleteDraft(id: string): Promise<void> {
  cancelTextTimer(id)
  const hasDocuments = documentDrafts.delete(id)
  if (drafts.delete(id) || hasDocuments) emit()
  try { await deleteSetting(storageKeyFor(id)) } catch (e) { console.error('[draft] delete failed', id, e) }
}
/** Clear ONLY the in-memory draft state (no database mutation). Used after the durable
 *  send-accept transaction already deleted the draft row atomically — clearing memory
 *  here must not issue an extra (duplicate) write. */
export function clearDraftMemory(id: string): void {
  cancelTextTimer(id)
  documentDrafts.delete(id)
  put(id, { text: '', imageIds: [] })
}

/** Test/utility hook: flush a conversation's pending debounced text persist now. */
export async function flushDraft(id: string, strict = false): Promise<void> { cancelTextTimer(id); await persistDraft(id, strict) }
/** Best-effort flush of every pending text draft (used on pagehide / visibilitychange). */
export async function flushAllDrafts(strict = false): Promise<void> {
  const ids = [...textTimers.keys()]
  const pending = [...pendingDraftWrites]
  for (const id of ids) { cancelTextTimer(id); pending.push(persistDraft(id, strict)) }
  if (strict) await Promise.all(pending)
  else await Promise.allSettled(pending)
}

function parseDraft(raw: any): Draft | null {
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') return null
  if (!Array.isArray(raw.imageIds)) return null
  const imageIds = raw.imageIds.filter((x: any): x is string => typeof x === 'string')
  return { text: raw.text, imageIds, ...materialModesFor(imageIds, raw.materialModes) }
}

/** Drop the in-memory draft cache (e.g. after a backup restore replaced all data). */
export function resetDrafts(): void {
  for (const id of textTimers.keys()) { const t = textTimers.get(id); if (t !== undefined) clearTimeout(t) }
  textTimers.clear(); drafts.clear(); documentDrafts.clear(); emit()
}

/**
 * Restore persisted drafts for a list of conversations at boot. Prunes image ids whose
 * attachment no longer exists (so the UI never shows a ghost). Corrupt entries are
 * dropped and their persisted record deleted. Never throws — a bad draft must not
 * take down the whole app.
 */
/** Restore one persisted draft row into memory, pruning attachments that no longer exist. */
async function restoreDraft(threadId: string, storageKey: string): Promise<void> {
  let raw: any
  try { raw = await getSetting(storageKey) } catch (e) { console.error('[draft] read failed', threadId, e); return }
  if (raw === undefined) return
  const d = parseDraft(raw)
  if (!d) { try { await deleteSetting(storageKey) } catch { /* ignore */ } return }
  const pruned: StableId[] = []
  let changed = false
  for (const img of d.imageIds) {
    let ok = false
    try { ok = await existsAttachment(img) } catch { ok = false }
    if (ok) pruned.push(img); else changed = true
  }
  const restored = { text: d.text, imageIds: pruned, ...materialModesFor(pruned, d.materialModes) }
  drafts.set(threadId, restored)
  if (changed) try { await setSetting(storageKey, { version: VERSION, ...restored }) } catch { /* ignore */ }
}

export async function initDrafts(conversationIds: string[]): Promise<void> {
  try {
    for (let i = 0; i < conversationIds.length; i += 16) {
      await Promise.all(conversationIds.slice(i, i + 16).map(id => restoreDraft(id, draftSettingKey(id))))
    }
  } catch (e) {
    console.error('[draft] initDrafts failed', e)
  }
  emit()
}

/** Restore every BRANCH draft (keyed draft-branch:<branchId>) at boot. */
export async function initBranchDrafts(branchIds: StableId[]): Promise<void> {
  try {
    for (const id of branchIds) await restoreDraft(branchThreadKey(id), branchDraftSettingKey(id))
  } catch (e) {
    console.error('[draft] initBranchDrafts failed', e)
  }
  emit()
}

// ---- Branch draft accessors (isolated namespace, distinct map keys from root drafts) ----
export function getBranchDraft(branchId: StableId): Draft { return getDraft(branchThreadKey(branchId)) }
export function setBranchDraftText(branchId: StableId, text: string): void { setDraftText(branchThreadKey(branchId), text) }
export function addBranchDraftImages(branchId: StableId, ids: StableId[]): void { addDraftImages(branchThreadKey(branchId), ids) }
export function removeBranchDraftImage(branchId: StableId, img: StableId): void { removeDraftImage(branchThreadKey(branchId), img) }
export function clearBranchDraftMemory(branchId: StableId): void { clearDraftMemory(branchThreadKey(branchId)) }
export async function deleteBranchDraft(branchId: StableId): Promise<void> { await deleteDraft(branchThreadKey(branchId)) }
export async function flushBranchDraft(branchId: StableId): Promise<void> { await flushDraft(branchThreadKey(branchId)) }

export function useDraftText(id: string): string { return useSyncExternalStore(subscribe, () => getDraft(id).text) }
export function useDraftImageIds(id: string): StableId[] { return useSyncExternalStore(subscribe, () => getDraft(id).imageIds) }
export function useDraftMaterialModes(id: string): MaterialModes | undefined { return useSyncExternalStore(subscribe, () => getDraft(id).materialModes) }
export function useHasDraft(id: string): boolean {
  return useSyncExternalStore(subscribe, () => {
    const draft = getDraft(id)
    return !!draft.text.trim() || draft.imageIds.length > 0
  })
}

