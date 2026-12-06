import {WebImageBlock} from '../web-images/WebImageBlock'
import { GenUiBlock } from '../genui/GenUiBlock'
import { isBareGenUi } from '../genui/bare-source'
import { isVocabularyCardJson } from '../genui/vocabulary-schema'
import { createElement, Fragment, useLayoutEffect, useMemo, useRef } from 'react'
import { registerMarkdownSource } from './source-copy'
import type { ReactNode } from 'react'
import { renderToString as katexRenderString } from 'katex'
import { parseMarkdown } from './parse'
import 'katex/dist/katex.min.css'
import { blockIdOf, tableIdOf, mathIdOf, mathKindOf, startOf, endOf } from './block-layer'
import { sanitizeMarkdownHref, isExternalHref } from './link-security'
import type { Annotation } from '../annotations/annotation-types'
import css from './markdown.module.css'
import type { Root } from 'mdast'

type Cur = { v: number }
type RenderCtx = { messageId: string; source: string; annotations?: Annotation[]; vocabularyGenUi?: boolean; onMathAction?: (mathId: string, kind: 'inline' | 'block') => void }
function kathRender(tex: string, display: boolean): string { try { return katexRenderString(tex, { displayMode: display, throwOnError: false, trust: false }) } catch { return tex } }

function sourceAttrs(node: any, kind: 'text' | 'atomic' | 'container') {
  const start = startOf(node)
  const end = endOf(node)
  if (start < 0 || end < start) return {}
  return kind === 'container'
    ? { 'data-source-start': start, 'data-source-end': end, 'data-source-copy-container': '' }
    : { 'data-source-start': start, 'data-source-end': end, 'data-source-copy-leaf': kind }
}

function literalValueRange(node: any, source: string): { start: number; end: number } | null {
  const outerStart = startOf(node)
  const outerEnd = endOf(node)
  const value = typeof node?.value === 'string' ? node.value : ''
  if (outerStart < 0 || outerEnd < outerStart || !value) return null
  const relative = source.slice(outerStart, outerEnd).indexOf(value)
  return relative < 0 ? null : { start: outerStart + relative, end: outerStart + relative + value.length }
}

function literalLeafAttrs(node: any, source: string) {
  const range = literalValueRange(node, source)
  return range
    ? { 'data-source-start': range.start, 'data-source-end': range.end, 'data-source-copy-leaf': 'text' }
    : sourceAttrs(node, 'atomic')
}

function isMathHl(annotations: Annotation[] | undefined, mathId: string): boolean { return !!(annotations && annotations.some((a: any) => a.target && a.target.type === 'math' && a.target.mathId === mathId)) }

function inline(node: any, cur: Cur, ctx: RenderCtx): ReactNode {
  switch (node.type) {
    case 'text': {
      const st = cur.v; cur.v += node.value.length
      return <span data-canonical-start={st} data-canonical-end={cur.v} {...sourceAttrs(node, 'text')}>{node.value}</span>
    }
    case 'break': {
      const st = cur.v; cur.v += 1
      return <br data-canonical-start={st} data-canonical-end={cur.v} {...sourceAttrs(node, 'atomic')} />
    }
    case 'strong': return <strong {...sourceAttrs(node, 'container')}>{node.children ? node.children.map((c: any) => inline(c, cur, ctx)) : ''}</strong>
    case 'emphasis': return <em {...sourceAttrs(node, 'container')}>{node.children ? node.children.map((c: any) => inline(c, cur, ctx)) : ''}</em>
    case 'link': {
      const safe = sanitizeMarkdownHref(typeof node.url === 'string' ? node.url : '')
      const children = node.children ? node.children.map((c: any) => inline(c, cur, ctx)) : ''
      if (safe === null) return <span {...sourceAttrs(node, 'container')}>{children}</span>
      return <a href={safe} {...sourceAttrs(node, 'container')} {...(isExternalHref(safe) ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{children}</a>
    }
    case 'inlineMath': {
      const st = cur.v; cur.v += 1
      const kind = mathKindOf(node)
      const mathId = mathIdOf(ctx.messageId, kind, startOf(node), endOf(node))
      const hl = isMathHl(ctx.annotations, mathId)
      return <span data-canonical-start={st} data-canonical-end={cur.v} {...sourceAttrs(node, 'atomic')} data-math data-math-id={mathId} data-math-kind={kind} data-annotatable="false" className={(kind === 'block' ? css.mathBlock : css.mathInline) + (hl ? ' ' + css.studyMathHighlighted : '')} dangerouslySetInnerHTML={{ __html: kathRender(node.value || '', kind === 'block') }} onClick={(e) => { e.stopPropagation(); if (ctx.onMathAction) ctx.onMathAction(mathId, kind) }}></span>
    }
    case 'inlineCode': {
      const st = cur.v; cur.v += (node.value || '').length
      return <code {...sourceAttrs(node, 'container')}><span data-canonical-start={st} data-canonical-end={cur.v} {...literalLeafAttrs(node, ctx.source)}>{node.value}</span></code>
    }
    default: return node.children ? node.children.map((c: any) => inline(c, cur, ctx)) : (typeof node.value === 'string' ? node.value : '')
  }
}
function inlineList(nodes: any[] | undefined, cur: Cur, ctx: RenderCtx): ReactNode { return nodes ? nodes.map((n, i) => <span key={i}>{inline(n, cur, ctx)}</span>) : null }

function innerBlock(node: any, cur: Cur, ctx: RenderCtx): ReactNode {
  if (node.type === 'math') {
    // List/quote canonical text historically includes the TeX value. Preserve
    // those offsets while rendering the nested formula through the same path
    // as top-level math (source-copy metadata, marking and highlights).
    cur.v += (node.value || '').length
    return blockEl(node, ctx)
  }
  if (node.type === 'paragraph') return <p>{inlineList(node.children, cur, ctx)}</p>
  if (node.type === 'list') { const rows = node.children || []; return node.ordered ? <ol start={node.start ?? 1}>{rows.map((li: any, i: number) => <li key={i}>{innerList(li, cur, ctx)}</li>)}</ol> : <ul>{rows.map((li: any, i: number) => <li key={i}>{innerList(li, cur, ctx)}</li>)}</ul> }
  if (node.type === 'listItem') return <li>{innerList(node, cur, ctx)}</li>
  if (node.type === 'blockquote') return <blockquote>{innerNodes(node.children || [], cur, ctx)}</blockquote>
  return inlineList(node.children, cur, ctx)
}
function innerNodes(nodes: any[], cur: Cur, ctx: RenderCtx): ReactNode { return nodes.map((n, i) => <span key={i}>{innerBlock(n, cur, ctx)}</span>) }
function innerList(li: any, cur: Cur, ctx: RenderCtx): ReactNode { return innerNodes(li.children || [], cur, ctx) }

function blockEl(node: any, ctx: RenderCtx, onTableAction?: (tableId: string) => void): ReactNode {
  const messageId = ctx.messageId
  const annotations = ctx.annotations
  const t = node.type
  const typeCode = t === 'heading' ? 'heading' : t === 'paragraph' ? 'paragraph' : t === 'listItem' ? 'list-item' : t === 'blockquote' ? 'blockquote' : t === 'table' ? 'table' : t === 'code' ? 'code' : t === 'math' ? 'math' : 'paragraph'
  const bid = blockIdOf(messageId, typeCode as any, startOf(node), endOf(node))
  const cur: Cur = { v: 0 }
  if (t === 'heading') { const level = node.depth; return createElement('h' + Math.min(6, Math.max(1, level)), { 'data-block-id': bid, 'data-block-type': 'heading', ...sourceAttrs(node, 'container') }, inlineList(node.children, cur, ctx)) }
  if (t === 'paragraph') {
    if (annotations !== undefined || ctx.vocabularyGenUi) {
      const source = ctx.source.slice(startOf(node), endOf(node))
      if (isBareGenUi(source)) return <GenUiBlock source={source} modern stateKey={messageId+':'+startOf(node)} />
    }
    return <p data-block-id={bid} data-block-type='paragraph' {...sourceAttrs(node, 'container')}>{inlineList(node.children, cur, ctx)}</p>
  }
  if (t === 'list') { const rows = node.children || []; return node.ordered ? <ol start={node.start ?? 1}>{rows.map((li: any, i: number) => <Fragment key={i}>{blockEl(li, ctx)}</Fragment>)}</ol> : <ul>{rows.map((li: any, i: number) => <Fragment key={i}>{blockEl(li, ctx)}</Fragment>)}</ul> }
  if (t === 'listItem') return <li data-block-id={bid} data-block-type='list-item' {...sourceAttrs(node, 'container')}>{innerNodes(node.children || [], cur, ctx)}</li>
  if (t === 'blockquote') return <blockquote data-block-id={bid} data-block-type='blockquote' {...sourceAttrs(node, 'container')}>{innerNodes(node.children || [], cur, ctx)}</blockquote>
  if (t === 'table') {
    const tid = tableIdOf(messageId, startOf(node), endOf(node))
    const rows: any[] = node.children || []
    const whole = !!annotations && annotations.some((a: any) => a.target && a.target.type === 'table' && a.target.tableId === tid)
    const coveredRect = (r: number, c: number) => { if (!annotations) return false; return annotations.some((a: any) => a.target && a.target.type === 'table-cells' && a.target.tableId === tid && r >= a.target.bounds.rowStart && r <= a.target.bounds.rowEnd && c >= a.target.bounds.columnStart && c <= a.target.bounds.columnEnd) }
    return <div className={css.tableBlock + (whole ? ' ' + css.studyTableHighlighted : '')} data-table-id={tid} data-block-id={bid} data-block-type="table">
      {onTableAction && <button className={css.tableAction} data-table-action={tid} onClick={event => { event.stopPropagation(); onTableAction(tid) }}>⋯</button>}
      <div className={css.tableScroll}>
        <table {...sourceAttrs(node, 'container')}><tbody>{rows.map((row: any, r: number) => <tr key={r}>
          {row.children.map((cell: any, c: number) => <td key={c} data-row={r} data-col={c} className={whole || coveredRect(r, c) ? css.studyCellHighlighted : undefined}>
            <div className={css.tableCell}>{inlineList(cell.children, { v: 0 }, ctx)}</div>
          </td>)}
        </tr>)}</tbody></table>
      </div>
    </div>
  }
  if (t === 'math') {
    const mathId = mathIdOf(messageId, 'block', startOf(node), endOf(node))
    const hl = isMathHl(annotations, mathId)
    return <div data-block-id={bid} data-block-type='math' {...sourceAttrs(node, 'atomic')} data-math-id={mathId} data-math-kind="block" data-annotatable='false' className={(css.mathBlock || '') + (hl ? ' ' + css.studyMathHighlighted : '')} dangerouslySetInnerHTML={{ __html: kathRender(node.value || '', true) }} onClick={(e) => { e.stopPropagation(); if (ctx.onMathAction) ctx.onMathAction(mathId, 'block') }}></div>
  }
  if (t === 'code') {
    const value = node.value || ''
    if (node.lang === 'web-image' && ctx.annotations !== undefined) return <WebImageBlock source={value} />
    const genUiFence = node.lang === 'dsh-ui' || node.lang === 'genui' || node.lang === 'json' && node.meta === 'dsh-ui'
    const mislabeledCard = ctx.vocabularyGenUi && (!node.lang || node.lang === 'json') && isVocabularyCardJson(value)
    if ((genUiFence && (ctx.annotations !== undefined || ctx.vocabularyGenUi)) || mislabeledCard) {
      return <GenUiBlock source={value} modern={node.lang === 'genui' || mislabeledCard} stateKey={messageId+':'+startOf(node)} />
    }
    const st = cur.v
    cur.v += value.length
    // Code is ordinary canonical text. Keeping the complete value in one leaf
    // preserves newlines while allowing the selection mapper to calculate a
    // precise substring for single-line and multi-line selections.
    return <pre data-block-id={bid} data-block-type='code' data-annotatable='true' {...sourceAttrs(node, 'container')}><code><span data-canonical-start={st} data-canonical-end={cur.v} {...literalLeafAttrs(node, ctx.source)}>{value}</span></code></pre>
  }
  return null
}

export function MarkdownBlocks({ content, messageId, annotations, vocabularyGenUi, onTableAction, onMathAction, parsedRoot, exposeMessageId = true }: { content: string; messageId: string; annotations?: Annotation[]; vocabularyGenUi?: boolean; onTableAction?: (tableId: string) => void; onMathAction?: (mathId: string, kind: 'inline' | 'block') => void; parsedRoot?: Root; exposeMessageId?: boolean }) {
  const copyRoot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (copyRoot.current) return registerMarkdownSource(copyRoot.current, content)
  }, [content])
  const localRoot = useMemo<Root>(() => parsedRoot ?? parseMarkdown(content), [content, parsedRoot])
  const children = (localRoot.children || []) as any[]
  const ctx: RenderCtx = { messageId, source: content, annotations, vocabularyGenUi, onMathAction }
  return <div ref={copyRoot} data-markdown-source-root="" className={css.markdown} data-message-id={exposeMessageId ? messageId : undefined}>{children.map((n, i) => <span key={i}>{blockEl(n, ctx, onTableAction)}</span>)}</div>
}
