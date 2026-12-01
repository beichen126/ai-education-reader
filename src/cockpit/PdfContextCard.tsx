// PDF context group card: one UI unit for one user PDF selection (a chapter or a
// manual page range). Reuses the existing preview hook for page thumbnails.
// readOnly (sent message) => expandable, no delete. Composer => delete group /
// delete a single page.
import { useState } from 'react'
import type { AttachmentDisplayItem } from '../attachments/attachment-display'
import { useAttachmentPreview, useLazyAttachmentPreview } from '../engine/use-attachment-preview'
import { ZoomableImageDialog } from '../gallery/ZoomableImageDialog'
import { AttachmentPageOcr } from '../documents/PdfOcrControls'
import { IconCloseOutline16 } from '../dsh/primitives'
import { PDF_GROUP_PREVIEW_BATCH, pdfRangesText } from '../pdf/pdf-types'
import css from './cockpit.module.css'
import { tx } from '../engine/locale'

type GroupItem = Extract<AttachmentDisplayItem, { type: 'pdf-group' }>

export function PdfContextCard({
  item, readOnly, onDelete, onRemovePage,
}: {
  item: GroupItem
  readOnly?: boolean
  onDelete?: () => void
  onRemovePage?: (id: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [shown, setShown] = useState(PDF_GROUP_PREVIEW_BATCH)
  const [viewerIdx, setViewerIdx] = useState<number | null>(null)
  const large = item.attachmentIds.length > 30
  const visibleIds = large ? item.attachmentIds.slice(0, shown) : item.attachmentIds
  // Multi-range display (Stage 9.1): 'PDF 30–48, 100–118' — never re-flattened to a fake span.
  const rangeText = pdfRangesText(item.ranges)
  const countText = item.selectedPageCount === item.originalPageCount
    ? rangeText + tx(' · ' + item.originalPageCount + ' 页', ' · ' + item.originalPageCount + ' pages')
    : rangeText + tx(' · 已加入 ' + item.selectedPageCount + '/' + item.originalPageCount + ' 页', ' · Added ' + item.selectedPageCount + '/' + item.originalPageCount + ' pages')

  return (
    <div className={css.groupCard} data-testid="pdf-group-card">
      <div className={css.groupInfo}>
        <span className={css.groupFileName}>📄 {item.fileName}</span>
        {item.title && <span className={css.groupTitle}>{item.title}</span>}
        <span className={css.groupRange}>{countText}
          {item.contextMode === 'ocr' && tx(' · OCR 文本', ' · OCR text')}
          {item.contextMode === 'image' && tx(' · 原图', ' · Original images')}
          {item.contextMode === 'mixed' && tx(' · OCR 与原图', ' · OCR and original images')}
        </span>
      </div>
      <div className={css.groupActions}>
        <button
          type="button"
          className={css.groupBtn}
          data-testid={'pdf-group-expand-' + item.groupId}
          aria-expanded={expanded}
          onClick={() => setExpanded(e => { const next = !e; if (!next) setShown(PDF_GROUP_PREVIEW_BATCH); return next })}
        >
          {expanded ? tx('收起', 'Collapse') : tx('预览页面', 'Preview pages')}
        </button>
        {!readOnly && onDelete && (
          <button type="button" className={css.groupBtn + ' ' + css.groupDel} data-testid={'pdf-group-delete-' + item.groupId} onClick={onDelete}>{tx('删除', 'Delete')}</button>
        )}
      </div>
      {viewerIdx !== null && (
        <GroupViewer2 attachmentIds={item.attachmentIds} index={viewerIdx} onClose={() => setViewerIdx(null)} onPrev={viewerIdx > 0 ? () => setViewerIdx(viewerIdx - 1) : undefined} onNext={viewerIdx < item.attachmentIds.length - 1 ? () => setViewerIdx(viewerIdx + 1) : undefined} />
      )}
      {expanded && (
        <>
        <div className={css.groupPages}>
          {visibleIds.map((id, i) => (
            <GroupPageThumb key={id} id={id} readOnly={readOnly} onRemove={onRemovePage ? () => onRemovePage(id) : undefined} onOpen={() => setViewerIdx(i)} />
          ))}
        </div>
        {large && shown < item.attachmentIds.length && (
          <button type="button" className={css.groupBtn} data-testid="pdf-group-more" onClick={() => setShown(s => Math.min(s + PDF_GROUP_PREVIEW_BATCH, item.attachmentIds.length))}>
            {tx('显示更多 ' + Math.min(PDF_GROUP_PREVIEW_BATCH, item.attachmentIds.length - shown) + ' 页', 'Show ' + Math.min(PDF_GROUP_PREVIEW_BATCH, item.attachmentIds.length - shown) + ' more pages')}
          </button>
        )}
        </>
      )}
    </div>
  )
}

function GroupPageThumb({ id, readOnly, onRemove, onOpen }: { id: string; readOnly?: boolean; onRemove?: () => void; onOpen?: () => void }) {
  const { ref, url } = useLazyAttachmentPreview(id)
  return (
    <span className={css.groupPage}>
      <button ref={ref} type="button" className={css.groupPageBtn} data-testid={'pdf-page-open-' + id} aria-label={tx('查看这一页', 'View this page')} onClick={onOpen}>
        {url ? <img src={url} alt="" loading="lazy" decoding="async" /> : <span className={css.photoLoading}>…</span>}
      </button>
      {!readOnly && onRemove && (
        <button className={css.picDel} data-testid={'pdf-page-del-' + id} onClick={onRemove} aria-label={tx('删除这一页', 'Delete this page')}><IconCloseOutline16 size={12} /></button>
      )}
    </span>
  )
}

function GroupViewer2({ attachmentIds, index, onClose, onPrev, onNext }: { attachmentIds: string[]; index: number; onClose: () => void; onPrev?: () => void; onNext?: () => void }) {
  const id = attachmentIds[index] || ''
  const { url } = useAttachmentPreview(id)
  return (
    <ZoomableImageDialog
      src={url}
      alt=""
      resetKey={id}
      index={index}
      count={attachmentIds.length}
      onPrev={onPrev}
      onNext={onNext}
      onClose={onClose}
      headerAction={<AttachmentPageOcr key={id} attachmentId={id} onAddedToDraft={onClose} />}
      labels={{ close: tx('关闭', 'Close'), prev: tx('上一页', 'Previous page'), next: tx('下一页', 'Next page'), dialog: tx('PDF 页面查看', 'PDF page viewer') }}
    />
  )
}
