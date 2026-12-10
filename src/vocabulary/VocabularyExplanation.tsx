import { useEffect, useRef } from 'react'
import { Button, Modal } from '../dsh/primitives'
import { tx } from '../engine/locale'
import { GenUiActions } from '../genui/GenUiBlock'
import { RenderedMarkdown } from '../markdown/RenderedMarkdown'
import { askExplanation, explanationPositions, keepExplanationPartial, retryExplanation, setExplanationDraft, stopExplanation, useExplanation } from './explanation-queue'
import css from './vocabulary-study.module.css'

export function VocabularyExplanation({ word, onClose }: { word?: string; onClose: () => void }) {
  const scroll = useRef<HTMLDivElement>(null)
  const thread = useExplanation(word ?? '')
  const title = tx('词汇讲解', 'Vocabulary explanation')
  useEffect(() => {
    const element = scroll.current
    if (word && element) element.scrollTop = explanationPositions.get(word) ?? 0
  }, [word])

  function ask(question: string) {
    if (!word || !question.trim() || thread.phase || thread.error) return
    const element = scroll.current
    if (element) requestAnimationFrame(() => { element.scrollTop = element.scrollHeight })
    askExplanation(word, question)
  }
  if (!word) return null
  return <Modal headless open title={title} onClose={onClose} rootClassName={css.explanationLayer} className={css.explanation}>
    <header className={css.explainerHeader}>
      <Button variant="outline" onClick={onClose}>{tx('返回背词', 'Back to vocabulary')}</Button>
      <h2>{word}</h2>
    </header>
    <div ref={scroll} className={css.explainerScroll} onScroll={event => explanationPositions.set(word, event.currentTarget.scrollTop)}>
      <div className={css.explainerColumn}>
        <GenUiActions.Provider value={async text => ask(text)}>
          {thread.lines.map(line => line.role === 'user'
            ? <p className={css.followUp} key={line.id}>{line.content}</p>
            : <RenderedMarkdown key={line.id} messageId={line.id} content={line.content} vocabularyGenUi />)}
          {thread.partial && <RenderedMarkdown messageId="vocabulary-explanation-stream" content={thread.partial} vocabularyGenUi />}
        </GenUiActions.Provider>
        {thread.phase && !thread.partial && <p role="status">{thread.phase === 'queued' ? tx('等待生成…', 'Waiting to generate…') : tx('正在生成讲解…', 'Generating explanation…')}</p>}
        {thread.notice && <p role="status">{thread.notice}</p>}
        {thread.error && <div className={css.explainerError}>
          <p role="alert">{thread.error}</p>
          <Button size="sm" variant="outline" onClick={() => retryExplanation(word)}>{tx('重试', 'Retry')}</Button>
          {thread.partial && <Button size="sm" variant="outline" onClick={() => keepExplanationPartial(word)}>{tx('保留内容并继续', 'Keep text and continue')}</Button>}
        </div>}
      </div>
    </div>
    <form className={css.explainerCompose} onSubmit={event => { event.preventDefault(); ask(thread.draft) }}>
      <textarea aria-label={tx('追问', 'Follow-up question')} placeholder={tx('继续追问…', 'Ask a follow-up…')} rows={1} maxLength={4000}
        value={thread.draft} onChange={event => {
          const draft = event.target.value
          setExplanationDraft(word, draft)
        }} />
      {thread.phase
        ? <Button variant="outline" onClick={() => stopExplanation(word)}>{tx('停止', 'Stop')}</Button>
        : <Button variant="primary" type="submit" disabled={!thread.lines.some(line => line.role === 'assistant') || !!thread.error || !thread.draft.trim()}>
          {tx('发送', 'Send')}
        </Button>}
    </form>
  </Modal>
}
