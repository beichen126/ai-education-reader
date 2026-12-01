import { tx } from '../engine/locale'

export type OcrPage = { text: string; finishReason: 'stop' | 'length'; recognizedAt: number }

/** OCR is a standalone official service, never routed through the chat provider. */
export async function recognizeDeepSeekPage(blob: Blob, apiKey: string, signal?: AbortSignal): Promise<OcrPage> {
  if (!apiKey.trim()) throw new Error('请先在 API 配置中保存一个 DeepSeek 官方配置和 Key。')
  if (!blob.size || blob.size > 100 * 1024 * 1024) throw new Error('OCR 文件必须大于 0 且不超过 100 MiB。')
  const form = new FormData()
  form.append('purpose', 'text_recognition')
  form.append('file', blob, 'page.jpg')
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.throwIfAborted()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(), 190000)
  try {
    let issue = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch('https://api.deepseek.com/v1/tools/ocr', {
        method: 'POST', headers: { Authorization: 'Bearer ' + apiKey }, body: form, signal: controller.signal,
      })
      const data = await response.json()
      if (!response.ok || data?.error) throw new Error('DeepSeek OCR 失败（HTTP ' + response.status + '）：' + (typeof data?.error?.message === 'string' ? data.error.message.slice(0, 300) : '请检查密钥、余额或稍后重试。'))
      const page = data?.pages?.[0]
      if (data?.object !== 'ocr.result' || data.page_count !== 1 || !Array.isArray(data.pages) || data.pages.length !== 1 || page?.index !== 0 || typeof page.text !== 'string' || !['stop', 'length'].includes(page.finish_reason)) throw new Error('DeepSeek OCR 返回的页面结果无效。')
      const result: OcrPage = { text: page.text, finishReason: page.finish_reason, recognizedAt: Date.now() }
      issue = ocrPageIssue(result)
      if (!issue) return result
    }
    throw new Error(issue + tx('自动重试后仍未得到可用文字。', 'An automatic retry did not produce usable text.'))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export function validOcrPage(value: unknown): value is OcrPage {
  const p = value as OcrPage | null
  return !!p && typeof p.text === 'string' && ['stop', 'length'].includes(p.finishReason) && Number.isFinite(p.recognizedAt) && p.recognizedAt >= 0
}

export function recognizedOcrText(page: OcrPage): string {
  // Strip positional metadata, retain the actual recognized content and formulas.
  return page.text.replace(/<｜box｜>[\s\S]*?<｜\/box｜>/g, '').replace(/<｜\/?(?:ref|det)｜>/g, '').trim()
}

export function ocrPageIssue(page: OcrPage): string {
  if (page.finishReason === 'length') return tx('OCR 输出达到长度上限。', 'OCR output reached its length limit. ')
  const text = recognizedOcrText(page)
  if (!text) return tx('OCR 没有识别出文字。', 'OCR found no text. ')
  // Detect a runaway character or phrase while allowing punctuation leaders and separators.
  const repeatedCharacter = /([\p{L}\p{N}])\1{31}/u
  const repeatedPhrase = /([\p{L}\p{N}][\s\S]{2,95}?)\1{9}/u
  if (repeatedCharacter.test(text) || repeatedPhrase.test(text)) return tx('OCR 输出异常重复。', 'OCR output repeated abnormally. ')
  return ''
}

export function usableOcrPage(value: unknown): value is OcrPage {
  return validOcrPage(value) && !ocrPageIssue(value)
}

export function ocrContextText(page: OcrPage, name: string): string {
  const issue = ocrPageIssue(page)
  if (issue) return '【PDF OCR · ' + name + '】\n（此页已保存的 OCR 文字不可用。' + issue + '）'
  const text = recognizedOcrText(page)
  return '【PDF OCR · ' + name + '】\n以下文字来自此 PDF 页面的 OCR 识别。\n' + text
}
