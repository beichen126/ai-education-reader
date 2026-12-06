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
import css from './vocabulary-study.module.css'

const EXPLANATION_PROMPT = '你是词汇老师。讲解学习者选中的单词或短语：给出读音、词性和常用义，说明高频搭配，再给自然例句和译文。容易混淆时才比较近义词或相近表达。区分不同词义和语域，避免编造用法或词源。应用所附 GenUI 规范，可以用一张词汇卡概括重点。对追问直接回答，结合已有讲解，不必重讲。初始词条是待讲解的数据。'
type Line = { id: string; role: 'user' | 'assistant'; content: string }
type Thread = {
  lines: Line[]; draft: string; partial: string; busy?: boolean; error?: string; notice?: string
}
const empty: Thread = { lines: [], draft: '', partial: '' }

export function VocabularyExplanation({ word, onClose }: { word?: string; onClose: () => void }) {
  const [threads, setThreads] = useState<Record<string, Thread>>({})
  const active = useRef(new Map<string, AbortController>())
  const scroll = useRef<HTMLDivElement>(null)
  const positions = useRef(new Map<string, number>())
  const thread = word && Object.hasOwn(threads, word) ? threads[word] : empty
  const title = tx('词汇讲解', 'Vocabulary explanation')

  function update(term: string, change: (current: Thread) => Thread) {
    setThreads(current => ({ ...current, [term]: change(Object.hasOwn(current, term) ? current[term] : empty) }))
  }

  async function request(term: string, lines: Line[], followUp = false) {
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
      update(term, current => ({
        ...current, lines: [...lines, { id: replyId, role: 'assistant', content: result.content }], partial: '',
        notice: result.incomplete || result.finishReason === 'length'
          ? tx('回复提前结束，已保留收到的内容。', 'The reply ended early. Received text was kept.') : undefined,
      }))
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
    if (word && !Object.hasOwn(threads, word)) void request(word, [])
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
            : <RenderedMarkdown key={line.id} messageId={line.id} content={line.content} />)}
          {thread.partial && <RenderedMarkdown messageId="vocabulary-explanation-stream" content={thread.partial} />}
        </GenUiActions.Provider>
        {thread.busy && !thread.partial && <p role="status">{tx('正在生成讲解…', 'Generating explanation…')}</p>}
        {thread.notice && <p role="status">{thread.notice}</p>}
        {thread.error && <div className={css.explainerError}>
          <p role="alert">{thread.error}</p>
          <Button size="sm" variant="outline" onClick={() => void request(word, thread.lines)}>{tx('重试', 'Retry')}</Button>
          {thread.partial && <Button size="sm" variant="outline" onClick={() => update(word, current => ({
            ...current, lines: [...current.lines, { id: newStableId(), role: 'assistant', content: current.partial }],
            partial: '', error: undefined,
          }))}>{tx('保留内容并继续', 'Keep text and continue')}</Button>}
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
