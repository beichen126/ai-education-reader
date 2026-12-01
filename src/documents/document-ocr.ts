import { idbGet, idbUpdate } from '../storage/idb'
import { recognizeDeepSeekPage, usableOcrPage, validOcrPage, type OcrPage } from '../api/deepseek-ocr'
import { selectedDeepSeekServiceProfile } from '../engine/deepseek-service-profile'

export async function readPageOcr(documentId: string, page: number): Promise<OcrPage | undefined | null> {
  const doc = await idbGet('documents', documentId)
  if (!doc) return null
  const result = doc?.ocrPages?.[page]
  return validOcrPage(result) ? result : undefined
}

const pending = new Map<string, Promise<unknown>>()
function withPageOcr<T>(documentId: string, page: number, run: () => Promise<T>): Promise<T> {
  const key = 'pdf-ocr:' + documentId + ':' + page
  const runLocked = async () => typeof navigator !== 'undefined' && navigator.locks ? await navigator.locks.request(key, run) : await run()
  const previous = pending.get(key)
  const next = previous ? previous.then(runLocked, runLocked) : runLocked()
  pending.set(key, next)
  const clear = () => { if (pending.get(key) === next) pending.delete(key) }
  void next.then(clear, clear)
  return next
}

/** Share and atomically update each page cache across reading, attachments and outline extraction. */
export function ensurePageOcr(documentId: string, page: number, render: () => Promise<Blob>, options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<OcrPage> {
  return withPageOcr(documentId, page, async () => {
    options.signal?.throwIfAborted()
    const cached = await readPageOcr(documentId, page)
    if (!options.refresh && usableOcrPage(cached)) return cached
    const doc = await idbGet('documents', documentId)
    if (!doc || !Number.isInteger(page) || page < 1 || page > doc.pageCount) throw new Error('PDF 页面不存在，请先保存到资料库。')
    const profile = selectedDeepSeekServiceProfile()
    if (!profile) throw new Error('请先在 API 配置中保存一个 DeepSeek 官方配置和 Key；无需切换当前对话模型。')
    const result = await recognizeDeepSeekPage(await render(), profile.config.apiKey, options.signal)
    options.signal?.throwIfAborted()
    await idbUpdate('documents', documentId, (current: any) => ({ ...current, ocrPages: { ...current.ocrPages, [page]: result } }))
    return result
  })
}

export async function clearPageOcr(documentId: string, page: number): Promise<void> {
  await withPageOcr(documentId, page, () => idbUpdate('documents', documentId, current => {
    const ocrPages = { ...current.ocrPages }
    delete ocrPages[page]
    return { ...current, ocrPages }
  }))
}
