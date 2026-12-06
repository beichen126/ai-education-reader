import { useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Modal, Button } from '../dsh/primitives'
import { useCopyFeedback } from '../dsh/primitives/use-copy-feedback'
import { useSettings } from '../engine/settings-store'
import { getAttachment } from '../engine/attachment-service'
import type { Attachment } from '../engine/types'
import { clearPageOcr, ensurePageOcr, readPageOcr } from './document-ocr'
import { deepSeekServiceProfiles as deepSeekOcrProfiles, selectedDeepSeekServiceProfile as selectedOcrProfile, selectDeepSeekServiceProfile as selectOcrProfile } from '../engine/deepseek-service-profile'
import { ocrPageIssue, recognizedOcrText, type OcrPage } from '../api/deepseek-ocr'
import { clearImageOcr, ensureProjectImageOcr } from '../projects/project-materials'
import { getSessionsCurrent, useSessions } from '../engine/sessions-store'
import { branchThreadKey, flushDraft, getDraft, setDraftText } from '../engine/draft-store'
import { getActiveBranch, getBranch } from '../branches/branch-store'
import { galleryActions } from '../gallery/gallery-store'
import { documentUiActions } from './document-ui-store'
import { layoutStore } from '../engine/layout-store'
import { tx } from '../engine/locale'
import { useBackTarget } from '../engine/back-navigation'
import css from './pdf-ocr.module.css'

function OcrProfileChoice() {
  useSettings(s => s.apiProfiles)
  const [, refresh] = useState(0)
  const profiles = deepSeekOcrProfiles()
  return <div className={css.profile}>
    {profiles.length > 0 ? <label>{tx('OCR 使用', 'OCR account')} <select aria-label="DeepSeek OCR 配置" value={selectedOcrProfile()?.id || ''} onChange={e => { selectOcrProfile(e.target.value); refresh(n => n + 1) }}>{profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label> : <span>{tx('请在 API 配置中保存 DeepSeek 官方 Key，无需切换当前对话模型。', 'Save a DeepSeek official API profile first; keep your current chat model.')}</span>}
    <small>{tx('缺少可用结果或主动重识别时调用 DeepSeek，按服务计费。异常结果会自动重试一次。', 'DeepSeek is called for missing or refreshed results and may charge for usage. Unusable results are retried once.')}</small>
  </div>
}

export function PdfContextMode({ value, onChange, disabled = false }: { value: 'image' | 'ocr'; onChange: (mode: 'image' | 'ocr') => void; disabled?: boolean }) {
  return <div className={css.mode} data-testid="pdf-context-mode">
    <label>{tx('发送方式', 'Send as')} <select aria-label={tx('PDF 发送方式', 'PDF send mode')} value={value} disabled={disabled} onChange={e => onChange(e.target.value as 'image' | 'ocr')}><option value="image">{tx('页面图片', 'Page images')}</option><option value="ocr">{tx('OCR 文本 · DeepSeek', 'OCR text · DeepSeek')}</option></select></label>
    {value === 'ocr' && <><small>{tx('保留页面预览；模型只接收 OCR 文本，输入框保持不变。', 'Keep page previews; send only OCR text to the model without changing your message.')}</small><OcrProfileChoice /></>}
  </div>
}

export function AttachmentPageOcr({ attachmentId, onUpdate, onAddedToDraft, inlineTarget, allowDraft = true }: { attachmentId: string; onUpdate?: (result: OcrPage | undefined) => void; onAddedToDraft?: () => void; inlineTarget?: HTMLElement; allowDraft?: boolean }) {
  const [attachment, setAttachment] = useState<Attachment>()
  useEffect(() => {
    let active = true
    void getAttachment(attachmentId).then(value => { if (active) setAttachment(value) }).catch(() => {})
    return () => { active = false }
  }, [attachmentId])
  if (attachment?.id !== attachmentId || attachment.transcript) return null
  const { documentId, pageNumber } = attachment.source ?? {}
  return <PdfPageOcrButton key={attachmentId} documentId={documentId} page={pageNumber} attachmentId={attachmentId} cached={attachment.ocr ?? attachment.materialOcr} startOnOpen={!!attachment.source && !inlineTarget} onAttachmentUpdate={onUpdate} onAddedToDraft={onAddedToDraft} inlineTarget={inlineTarget} allowDraft={allowDraft} render={async () => {
    const { readDocumentSourceBlob } = await import('./document-service')
    const { openPdfSession, closePdfSession, renderSessionPage } = await import('../pdf/pdf-session')
    const { session } = await openPdfSession(await readDocumentSourceBlob(documentId!))
    try { return (await renderSessionPage(session, pageNumber)).blob }
    finally { await closePdfSession(session) }
  }} />
}

export function PdfPageOcrButton({ documentId, page, attachmentId, render, cached, startOnOpen = false, onAttachmentUpdate, onAddedToDraft, inlineTarget, allowDraft = true }: { documentId?: string; page?: number; attachmentId?: string; render: () => Promise<Blob>; cached?: OcrPage; startOnOpen?: boolean; onAttachmentUpdate?: (result: OcrPage | undefined) => void; onAddedToDraft?: () => void; inlineTarget?: HTMLElement; allowDraft?: boolean }) {
  const [open, setOpen] = useState(false), [result, setResult] = useState(cached), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [libraryPage, setLibraryPage] = useState(!!documentId)
  const generation = useRef(0)
  const more = useRef<HTMLDetailsElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  function closeResult() {
    setOpen(false)
    if (inlineTarget) requestAnimationFrame(() => trigger.current?.focus())
  }
  useBackTarget(open && !!inlineTarget, closeResult, 15)
  useEffect(() => {
    const token = ++generation.current
    setResult(cached); setBusy(false); setError(''); setOpen(false)
    setLibraryPage(!!documentId)
    if (documentId && page) void readPageOcr(documentId, page).then(r => {
      if (token !== generation.current) return
      setLibraryPage(r !== null)
      if (r !== null) setResult(r)
    }).catch(() => {})
    return () => { generation.current++ }
  }, [documentId, page, cached])
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopImmediatePropagation()
        if (more.current?.open) {
          more.current.open = false
          more.current.querySelector('summary')?.focus()
        } else closeResult()
      }
      else if (['ArrowLeft', 'ArrowRight', '+', '=', '-'].includes(event.key)) event.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, inlineTarget])
  const canChange = libraryPage || !!attachmentId
  async function update(action: 'recognize' | 'refresh' | 'clear') {
    if (!canChange || busy) return
    const token = generation.current
    setBusy(true); setError('')
    try {
      let next: OcrPage | undefined
      if (libraryPage && documentId && page) {
        if (action === 'clear') await clearPageOcr(documentId, page)
        else next = await ensurePageOcr(documentId, page, render, { refresh: action === 'refresh' })
      } else if (attachmentId) {
        if (action === 'clear') await clearImageOcr(attachmentId)
        else next = await ensureProjectImageOcr(attachmentId, action === 'refresh')
        onAttachmentUpdate?.(next)
      }
      if (token === generation.current) setResult(next)
    }
    catch (e) { if (token === generation.current) setError(e instanceof Error ? e.message : 'OCR 失败') }
    finally { if (token === generation.current) setBusy(false) }
  }
  async function openResult() {
    setOpen(true)
    const token = generation.current
    if (documentId && page) {
      try {
        const latest = await readPageOcr(documentId, page)
        if (token !== generation.current || busy) return
        if (latest !== null) setResult(latest)
        if (latest === undefined && startOnOpen && selectedOcrProfile()) void update('recognize')
      } catch { /* Keep the currently displayed text if local storage is unavailable. */ }
    } else if (startOnOpen && !result && selectedOcrProfile()) void update('recognize')
  }
  const title = page ? tx('第 ' + page + ' 页 · OCR', 'Page ' + page + ' · OCR') : 'OCR'
  const content = open && <>
      {!result && canChange && <OcrProfileChoice />}
      {error && <p className={css.status} role="alert">{error}</p>}
      {result ? <OcrResult key={result.recognizedAt} result={result} more={more} allowDraft={allowDraft}
        onRefresh={canChange && !busy && selectedOcrProfile() ? () => void update('refresh') : undefined}
        onClear={canChange && !busy ? () => void update('clear') : undefined}
        onAdded={() => {
          setOpen(false)
          onAddedToDraft?.()
          galleryActions.close()
          documentUiActions.close()
          layoutStore.actions.closeNarrowSidebar()
        }} /> : canChange && <div className={css.resultActions}>
        <Button variant="primary" disabled={busy || !selectedOcrProfile()} onClick={() => void update('recognize')}>{tx('识别并保存此页', 'Recognize and save page')}</Button>
      </div>}
      {busy && <p className={css.status} role="status">{tx('正在处理 OCR…', 'Processing OCR…')}</p>}
  </>
  return <>
    <button ref={trigger} type="button" className={css.trigger} disabled={!canChange && !result} onClick={() => void openResult()} data-testid="pdf-page-ocr">{inlineTarget ? 'OCR' : result ? tx('查看 OCR', 'View OCR') : tx('OCR 识别', 'OCR')}</button>
    {open && (inlineTarget ? createPortal(
      <section className={css.fullPage} aria-label={title} data-testid="reading-ocr-page">
        <header className={css.fullPageHeader}>
          <Button autoFocus variant="outline" onClick={closeResult}>{tx('返回图片', 'Back to image')}</Button>
          <h2>{title}</h2>
        </header>
        <div className={css.fullPageContent}>{content}</div>
      </section>,
      inlineTarget,
    ) : <Modal open onClose={closeResult} title={page ? tx('第 ' + page + ' 页 · DeepSeek OCR', 'Page ' + page + ' · DeepSeek OCR') : 'DeepSeek OCR'} closeLabel={tx('关闭', 'Close')} className={css.modal} contentClassName={css.content} rootClassName={css.overlay}>{content}</Modal>)}
  </>
}

function OcrResult({ result, more, onRefresh, onClear, onAdded, allowDraft }: { result: OcrPage; more: RefObject<HTMLDetailsElement>; onRefresh?: () => void; onClear?: () => void; onAdded: () => void; allowDraft: boolean }) {
  const issue = ocrPageIssue(result)
  const text = issue ? '' : recognizedOcrText(result)
  const reader = useRef<HTMLDivElement>(null)
  const anchor = useRef<number | null>(null)
  const drag = useRef<{ id: number; x: number; y: number; frame: number }>()
  const pickedForInsert = useRef('')
  const insertedByTouch = useRef(false)
  const [nativeSelection, setNativeSelection] = useState('')
  const [touchSelection, setTouchSelection] = useState<{ from: number; to: number }>()
  const [slideSelect, setSlideSelect] = useState(false)
  const [notice, setNotice] = useState('')
  const adding = useRef(false)
  const conversationId = useSessions(s => s.current)
  const copy = useCopyFeedback(text)
  useEffect(() => {
    const update = () => {
      const selection = window.getSelection()
      setNativeSelection(selection && reader.current?.contains(selection.anchorNode) && reader.current.contains(selection.focusNode) ? selection.toString().trim() : '')
    }
    const dismissMenu = (event: PointerEvent) => {
      if (more.current?.open && !more.current.contains(event.target as Node)) more.current.open = false
    }
    document.addEventListener('selectionchange', update)
    document.addEventListener('pointerdown', dismissMenu)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('pointerdown', dismissMenu)
      if (drag.current) cancelAnimationFrame(drag.current.frame)
    }
  }, [more])
  const offsetAt = (x: number, y: number): number | null => {
    const caret = document.caretRangeFromPoint?.(x, y)
    if (!caret || !reader.current?.contains(caret.startContainer)) return null
    const prefix = document.createRange()
    prefix.selectNodeContents(reader.current)
    prefix.setEnd(caret.startContainer, caret.startOffset)
    return prefix.toString().length
  }
  function extendSelection(x: number, y: number) {
    const start = anchor.current
    const rect = reader.current?.getBoundingClientRect()
    if (start === null || !rect) return
    const end = offsetAt(Math.max(rect.left + 2, Math.min(x, rect.right - 2)), Math.max(rect.top + 2, Math.min(y, rect.bottom - 2)))
    if (end === null) return
    const from = Math.min(start, end), to = Math.max(start, end)
    setTouchSelection(previous => previous?.from === from && previous.to === to ? previous : { from, to })
  }
  function scrollWhileSelecting() {
    const pointer = drag.current, element = reader.current
    if (!pointer || !element) return
    const rect = element.getBoundingClientRect()
    const edge = Math.min(44, rect.height / 4)
    const above = rect.top + edge - pointer.y
    const below = pointer.y - rect.bottom + edge
    const direction = above > 0 ? -1 : below > 0 ? 1 : 0
    if (direction) {
      const before = element.scrollTop
      element.scrollTop += direction * Math.min(18, Math.max(2, Math.max(above, below) * 0.4))
      if (element.scrollTop !== before) extendSelection(pointer.x, pointer.y)
    }
    pointer.frame = requestAnimationFrame(scrollWhileSelecting)
  }
  const selected = nativeSelection || (touchSelection ? text.slice(touchSelection.from, touchSelection.to).trim() : '')
  async function insert(insertText: string) {
    if (!allowDraft || !conversationId || adding.current) return
    adding.current = true
    try {
      const branchId = await getActiveBranch(conversationId)
      const branch = branchId ? await getBranch(branchId) : undefined
      if (getSessionsCurrent() !== conversationId) return
      const key = branch?.conversationId === conversationId ? branchThreadKey(branch.id) : conversationId
      const previous = getDraft(key).text
      const next = previous.trim() ? previous.trimEnd() + '\n\n' + insertText : insertText
      setDraftText(key, next)
      try { await flushDraft(key, true) }
      catch (error) {
        if (getDraft(key).text === next) setDraftText(key, previous)
        throw error
      }
      if (getSessionsCurrent() === conversationId) onAdded()
    } catch { setNotice(tx('草稿尚未保存。', 'The draft has not been saved.')) }
    finally { adding.current = false }
  }
  return <>
    {issue && <p className={css.status} role="alert">{issue}</p>}
    {text && <div ref={reader} tabIndex={0} role="region" aria-label={tx('OCR 结果', 'OCR result')} className={css.result} data-slide-select={slideSelect || undefined}
      onPointerDown={event => {
        if (!slideSelect || event.pointerType === 'mouse' || drag.current) return
        anchor.current = offsetAt(event.clientX, event.clientY)
        if (anchor.current === null) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        window.getSelection()?.removeAllRanges()
        setTouchSelection(undefined)
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, frame: requestAnimationFrame(scrollWhileSelecting) }
      }} onPointerMove={event => {
        const pointer = drag.current
        if (pointer?.id !== event.pointerId) return
        pointer.x = event.clientX
        pointer.y = event.clientY
        extendSelection(pointer.x, pointer.y)
      }} onLostPointerCapture={event => {
        if (drag.current?.id !== event.pointerId) return
        cancelAnimationFrame(drag.current.frame)
        drag.current = undefined
        anchor.current = null
      }}>{touchSelection ? <>{text.slice(0, touchSelection.from)}<mark className={css.selection}>{text.slice(touchSelection.from, touchSelection.to)}</mark>{text.slice(touchSelection.to)}</> : text}</div>}
    <div className={css.resultActions}>
      {text && <Button variant="ghost" aria-pressed={slideSelect} className={css.slideToggle} onClick={() => setSlideSelect(value => !value)}>{slideSelect ? tx('恢复滚动', 'Resume scrolling') : tx('滑动选字', 'Drag to select')}</Button>}
      {text && allowDraft && <Button variant="primary" disabled={!conversationId} className={css.insert}
        aria-label={selected ? tx('选中文字加入草稿', 'Add selection to draft') : tx('全文加入草稿', 'Add all text to draft')}
        onPointerDown={() => { pickedForInsert.current = selected; insertedByTouch.current = false }}
        onPointerUp={event => {
          if (event.pointerType !== 'touch' || !event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY))) return
          insertedByTouch.current = true
          void insert(pickedForInsert.current || selected || text)
        }} onClick={event => {
          if (event.detail && insertedByTouch.current) return
          void insert((event.detail ? pickedForInsert.current || selected : selected) || text)
        }}>
        {selected ? tx('加入选段', 'Add selection') : tx('加入全文', 'Add full text')}
      </Button>}
      <details ref={more} className={css.more} data-empty={!text || undefined} onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
      }}>
        <summary aria-label={tx('更多 OCR 操作', 'More OCR actions')} title={tx('更多 OCR 操作', 'More OCR actions')}>⋯</summary>
        <div className={css.moreActions}>
          {text && <button type="button" onClick={copy.onCopy} aria-live="polite">{copy.copied ? tx('已复制', 'Copied') : copy.failed ? tx('复制失败，重试', 'Copy failed. Retry') : tx('复制 OCR 文本', 'Copy OCR text')}</button>}
          <button type="button" disabled={!onRefresh} onClick={() => { more.current.open = false; onRefresh?.() }}>{tx('重新识别', 'Recognize again')}</button>
          <button type="button" disabled={!onClear} onClick={() => { more.current.open = false; onClear?.() }}>{tx('清除 OCR', 'Clear OCR')}</button>
        </div>
      </details>
    </div>
    {notice && <p className={css.status} role="status">{notice}</p>}
  </>
}
