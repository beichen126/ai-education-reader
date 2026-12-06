import { memo } from 'react'
import { MarkdownBlocks } from './MarkdownBlocks'

/** Read-only Markdown with source-preserving partial copy, without study marks. */
export const RenderedMarkdown = memo(function RenderedMarkdown({ content, messageId, vocabularyGenUi }: { content: string; messageId: string; vocabularyGenUi?: boolean }) {
  return <div data-user-markdown=""><MarkdownBlocks content={content} messageId={messageId} vocabularyGenUi={vocabularyGenUi} exposeMessageId={false} /></div>
})
