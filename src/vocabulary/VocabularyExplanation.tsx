import { useEffect, useRef, useState } from 'react'
import { DeepSeekError, apiRequestDiagnostic, errorKindLabel, streamTextChat, type ApiChatMessage } from '../api/deepseek'
import { Button, Modal } from '../dsh/primitives'
import { localizedErrorText, tx } from '../engine/locale'
import { getSettingsSnapshot } from '../engine/settings-store'
import { newStableId } from '../engine/types'
import { GenUiActions } from '../genui/GenUiBlock'
import { DEFAULT_GENUI_GENERATION_PRESET } from '../genui/generation-presets'
import { resolveGenUiGuidance } from '../genui/generation-guidance'
import { RenderedMarkdown } from '../markdown/RenderedMarkdown'
import { getPromptPreferences } from '../prompts/prompt-preferences'
import { loadExplanation, saveExplanation, type ExplanationLine } from './explanation-store'
import css from './vocabulary-study.module.css'

const EXPLANATION_PROMPT = '讲解给定词条。先用 genui 围栏输出词汇卡，再讲读音、词性、常用义、搭配和例句译文。适用时拆解词根词缀、补充同根词，并辨析近义词与易混词的语义、语域和用法。无把握的词源省略。追问直答。'
type Thread = {
  lines: ExplanationLine[]; draft: string; partial: string; busy?: boolean; error?: string; notice?: string
}
const empty: Thread = { lines: [], draft: '', partial: '' }

export function VocabularyExplanation({ word, onClose, onAvailable }: {
  word?: string; onClose: () => void; onAvailable: (word: string) => void
}) {
  const [threads, setThreads] = useState<Record<string, Thread>>({})
  const active = useRef(new Map<string, AbortController>())
  const scroll = useRef<HTMLDivElement>(null)
  const positions = useRef(new Map<string, number>())
  const thread = word && Object.hasOwn(threads, word) ? threads[word] : empty
  const title = tx('词汇讲解', 'Vocabulary explanation')

  function update(term: string, change: (current: Thread) => Thread) {
    setThreads(current => ({ ...current, [term]: change(Object.hasOwn(current, term) ? current[term] : empty) }))
  }

  async function persist(term: string, lines: ExplanationLine[]) {
    onAvailable(term)
    try { await saveExplanation(term, lines) }
    catch { update(term, current => ({ ...current, notice: tx('讲解已生成，本次未能保存到设备。', 'The explanation is available, but could not be saved on this device.') })) }
  }

  async function request(term: string, lines: ExplanationLine[], followUp = false) {
    if (active.current.has(term)) return
    const { apiKey, apiBaseUrl, model, uiLanguage } = getSettingsSnapshot()
    if (!apiKey.trim()) {
      update(term, current => ({ ...current, lines, draft: followUp ? '' : current.draft,
        error: tx('请先在「设置 → API 配置」保存密钥。', 'Save a key in Settings → API configuration first.') }))
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    active.current.set(term, controller)
    const replyId = newStableId()
    update(term, current => ({ ...current, lines, busy: true, draft: followUp ? '' : current.draft, partial: '', notice: undefined, error: undefined }))
    let received = ''
    let frame: number | undefined
    try {
      const { genUiGenerationPreset = DEFAULT_GENUI_GENERATION_PRESET } = await getPromptPreferences()
      const guidance = await resolveGenUiGuidance(genUiGenerationPreset)
      signal.throwIfAborted()
      const messages: ApiChatMessage[] = [
        { role: 'system', content: [EXPLANATION_PROMPT, uiLanguage === 'en' ? 'Use English explanations unless the learner asks for another language.' : '默认用简体中文讲解。', guidance].filter(Boolean).join('\n\n') },
        { role: 'user', content: JSON.stringify({ word: term }) },
        ...lines.slice(-20).map(({ role, content }) => ({ role, content })),
      ]
      const result = await streamTextChat({
        apiKey, baseUrl: apiBaseUrl, model, signal, messages,
        onDelta: value => {
          received += value
          frame ??= requestAnimationFrame(() => {
            frame = undefined
            if (!signal.aborted) update(term, current => ({ ...current, partial: received }))
          })
        },
      })
      signal.throwIfAborted()
      if (!result.content.trim()) throw new Error(tx('模型没有返回讲解内容。', 'The model returned an empty reply.'))
      if (frame !== undefined) { cancelAnimationFrame(frame); frame = undefined }
      const completed: ExplanationLine[] = [...lines, { id: replyId, role: 'assistant', content: result.content }]
      update(term, current => ({
        ...current, lines: completed, partial: '',
        notice: result.incomplete || result.finishReason === 'length'
          ? tx('回复提前结束，已保留收到的内容。', 'The reply ended early. Received text was kept.') : undefined,
      }))
      await persist(term, completed)
    } catch (error) {
      if (signal.aborted && signal.reason !== 'user-stop') return
      update(term, current => ({
        ...current, partial: received, error: signal.aborted ? tx('已停止生成。', 'Generation stopped.') :
          error instanceof DeepSeekError ? errorKindLabel(error.kind) + apiRequestDiagnostic(error) : localizedErrorText(error, 'Could not generate the explanation.'),
      }))
    } finally {
      if (frame !== undefined) cancelAnimationFrame(frame)
      const owned = active.current.get(term) === controller
      if (owned) {
        active.current.delete(term)
        if (!signal.aborted || signal.reason === 'user-stop') update(term, current => ({ ...current, busy: false }))
      }
    }
  }

  useEffect(() => {
    const requests = active.current
    return () => { for (const controller of requests.values()) controller.abort(); requests.clear() }
  }, [])

  useEffect(() => {
    if (!word || Object.hasOwn(threads, word)) return
    let current = true
    void loadExplanation(word).then(lines => {
      if (!current) return
      if (lines.length) {
        update(word, thread => ({ ...thread, lines }))
        onAvailable(word)
      } else void request(word, [])
    }, () => {
      if (current) update(word, thread => ({ ...thread, error: tx('无法读取本机讲解。', 'Could not load the saved explanation.') }))
    })
    return () => { current = false }
  }, [word])

  useEffect(() => {
    const element = scroll.current
    if (word && element) element.scrollTop = positions.current.get(word) ?? 0
  }, [word])

  function ask(question: string) {
    const content = question.trim()
    if (!word || !content || thread.busy || thread.error) return
    const element = scroll.current
    if (element) requestAnimationFrame(() => { element.scrollTop = element.scrollHeight })
    void request(word, [...thread.lines, { id: newStableId(), role: 'user', content }], true)
  }

  if (!word) return null
  return <Modal headless open title={title} onClose={onClose} rootClassName={css.explanationLayer} className={css.explanation}>
    <header className={css.explainerHeader}>
      <Button variant="outline" onClick={onClose}>{tx('返回背词', 'Back to vocabulary')}</Button>
      <h2>{word}</h2>
    </header>
    <div ref={scroll} className={css.explainerScroll} onScroll={event => positions.current.set(word, event.currentTarget.scrollTop)}>
      <div className={css.explainerColumn}>
        <GenUiActions.Provider value={async text => ask(text)}>
          {thread.lines.map(line => line.role === 'user'
            ? <p className={css.followUp} key={line.id}>{line.content}</p>
            : <RenderedMarkdown key={line.id} messageId={line.id} content={line.content} vocabularyGenUi />)}
          {thread.partial && <RenderedMarkdown messageId="vocabulary-explanation-stream" content={thread.partial} vocabularyGenUi />}
        </GenUiActions.Provider>
        {thread.busy && !thread.partial && <p role="status">{tx('正在生成讲解…', 'Generating explanation…')}</p>}
        {thread.notice && <p role="status">{thread.notice}</p>}
        {thread.error && <div className={css.explainerError}>
          <p role="alert">{thread.error}</p>
          <Button size="sm" variant="outline" onClick={() => void request(word, thread.lines)}>{tx('重试', 'Retry')}</Button>
          {thread.partial && <Button size="sm" variant="outline" onClick={() => {
            const lines: ExplanationLine[] = [...thread.lines, { id: newStableId(), role: 'assistant', content: thread.partial }]
            update(word, current => ({ ...current, lines, partial: '', error: undefined }))
            void persist(word, lines)
          }}>{tx('保留内容并继续', 'Keep text and continue')}</Button>}
        </div>}
      </div>
    </div>
    <form className={css.explainerCompose} onSubmit={event => { event.preventDefault(); ask(thread.draft) }}>
      <textarea aria-label={tx('追问', 'Follow-up question')} placeholder={tx('继续追问…', 'Ask a follow-up…')} rows={1} maxLength={4000}
        value={thread.draft} onChange={event => {
          const draft = event.target.value
          update(word, current => ({ ...current, draft }))
        }} />
      {thread.busy
        ? <Button variant="outline" onClick={() => active.current.get(word)?.abort('user-stop')}>{tx('停止', 'Stop')}</Button>
        : <Button variant="primary" type="submit" disabled={!thread.lines.some(line => line.role === 'assistant') || !!thread.error || !thread.draft.trim()}>
          {tx('发送', 'Send')}
        </Button>}
    </form>
  </Modal>
}
