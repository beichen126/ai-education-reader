import { useSyncExternalStore } from 'react'
import { DeepSeekError, apiRequestDiagnostic, errorKindLabel, streamTextChat, type ApiChatMessage } from '../api/deepseek'
import { localizedErrorText, tx } from '../engine/locale'
import { getSettingsSnapshot } from '../engine/settings-store'
import { newStableId } from '../engine/types'
import { DEFAULT_GENUI_GENERATION_PRESET } from '../genui/generation-presets'
import { resolveGenUiGuidance } from '../genui/generation-guidance'
import { getPromptPreferences } from '../prompts/prompt-preferences'
import { loadExplanation, saveExplanation, type ExplanationLine } from './explanation-store'

const EXPLANATION_PROMPT = '讲解给定词条。先用 genui 围栏输出词汇卡，再讲读音、词性、常用义、搭配和例句译文。适用时拆解词根词缀、补充同根词，并辨析近义词与易混词的语义、语域和用法。无把握的词源省略。追问直答。'
type Thread = {
  lines: ExplanationLine[]; draft: string; partial: string; phase?: 'queued' | 'running'; error?: string; notice?: string
}
const empty: Thread = { lines: [], draft: '', partial: '' }
const threads = new Map<string, Thread>()
const listeners = new Set<() => void>()
const pending: string[] = []
const active = new Map<string, AbortController>()
const concurrency = 3
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const read = (word: string) => threads.get(word) ?? empty
const update = (word: string, patch: Partial<Thread>) => {
  threads.set(word, { ...read(word), ...patch })
  for (const listener of listeners) listener()
}
export const explanationPositions = new Map<string, number>()
export const useExplanation = (word: string) => useSyncExternalStore(subscribe, () => read(word))
export function useExplanationStates(words: string[]) {
  const key = useSyncExternalStore(subscribe, () => words.map(word => {
    const thread = read(word)
    return thread.phase === 'queued' ? 'q' : thread.phase === 'running' ? 'r' : thread.error ? 'e' : thread.lines.some(line => line.role === 'assistant') ? 'd' : '-'
  }).join(''))
  return new Map(words.map((word, index) => [word, key[index]]))
}
export const setExplanationDraft = (word: string, draft: string) => update(word, { draft })

async function persist(word: string, lines: ExplanationLine[]) {
  try { await saveExplanation(word, lines) }
  catch { update(word, { notice: tx('讲解已生成，本次未能保存到设备。', 'The explanation is available, but could not be saved on this device.') }) }
}

export function keepExplanationPartial(word: string) {
  const thread = read(word)
  if (!thread.partial || thread.phase) return
  const lines: ExplanationLine[] = [...thread.lines, { id: newStableId(), role: 'assistant', content: thread.partial }]
  update(word, { lines, partial: '', error: undefined })
  void persist(word, lines)
}

function enqueue(word: string, lines = read(word).lines, followUp = false) {
  if (read(word).phase) return
  pending.push(word)
  update(word, { lines, phase: 'queued', error: undefined, notice: undefined, partial: '', ...(followUp ? { draft: '' } : {}) })
  drain()
}

export function openExplanation(word: string) {
  if (!threads.has(word)) enqueue(word)
}
export function generateExplanations(words: string[]) {
  for (const word of words) if (!read(word).lines.length) enqueue(word)
}
export function retryExplanation(word: string) {
  if (read(word).error) enqueue(word)
}
export function stopExplanation(word: string) {
  const queued = pending.indexOf(word)
  if (queued !== -1) {
    pending.splice(queued, 1)
    update(word, { phase: undefined, error: tx('已停止生成。', 'Generation stopped.') })
  } else active.get(word)?.abort()
}
export function askExplanation(word: string, content: string) {
  const thread = read(word)
  if (!content.trim() || thread.phase || thread.error || !thread.lines.some(line => line.role === 'assistant')) return
  enqueue(word, [...thread.lines, { id: newStableId(), role: 'user', content: content.trim() }], true)
}

function drain() {
  while (active.size < concurrency && pending.length) {
    const word = pending.shift()!
    const controller = new AbortController()
    active.set(word, controller)
    update(word, { phase: 'running' })
    void generate(word, controller.signal).finally(() => {
      active.delete(word)
      update(word, { phase: undefined })
      drain()
    })
  }
}

async function generate(word: string, signal: AbortSignal) {
  let received = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const lines = read(word).lines
  try {
    if (!lines.length) {
      const saved = await loadExplanation(word)
      signal.throwIfAborted()
      if (saved.length) { update(word, { lines: saved }); return }
    }
    const { apiKey, apiBaseUrl, model, uiLanguage } = getSettingsSnapshot()
    if (!apiKey.trim()) throw new Error(tx('请先在「设置 → API 配置」保存密钥。', 'Save a key in Settings → API configuration first.'))
    const { genUiGenerationPreset = DEFAULT_GENUI_GENERATION_PRESET } = await getPromptPreferences()
    const guidance = await resolveGenUiGuidance(genUiGenerationPreset)
    signal.throwIfAborted()
    const messages: ApiChatMessage[] = [
      { role: 'system', content: [EXPLANATION_PROMPT, uiLanguage === 'en' ? 'Use English explanations unless the learner asks for another language.' : '默认用简体中文讲解。', guidance].filter(Boolean).join('\n\n') },
      { role: 'user', content: JSON.stringify({ word }) },
      ...lines.slice(-20).map(({ role, content }) => ({ role, content })),
    ]
    const result = await streamTextChat({ apiKey, baseUrl: apiBaseUrl, model, signal, messages,
      onDelta: value => {
        received += value
        timer ??= setTimeout(() => {
          timer = undefined
          if (!signal.aborted) update(word, { partial: received })
        }, 80)
      },
    })
    signal.throwIfAborted()
    if (!result.content.trim()) throw new Error(tx('模型没有返回讲解内容。', 'The model returned an empty reply.'))
    clearTimeout(timer)
    const completed: ExplanationLine[] = [...lines, { id: newStableId(), role: 'assistant', content: result.content }]
    update(word, { lines: completed, partial: '', notice: result.incomplete || result.finishReason === 'length'
      ? tx('回复提前结束，已保留收到的内容。', 'The reply ended early. Received text was kept.') : undefined })
    await persist(word, completed)
  } catch (error) {
    update(word, { partial: received, error: signal.aborted ? tx('已停止生成。', 'Generation stopped.') :
      error instanceof DeepSeekError ? errorKindLabel(error.kind) + apiRequestDiagnostic(error) : localizedErrorText(error, 'Could not generate the explanation.') })
  } finally { clearTimeout(timer) }
}
