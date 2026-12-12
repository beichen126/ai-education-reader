import { useProjects, updateProject } from '../projects/project-store'
import { ProjectMaterialImport } from '../projects/ProjectMaterialImport'
import { ensureProjectImageOcr } from '../projects/project-materials'
import { flushAllDrafts, getDraft, replaceDraftImageSelection } from '../engine/draft-store'
import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { useSessions } from '../engine/sessions-store'
import { useGallery, galleryActions, type GalleryState, type GalleryView } from './gallery-store'
import { useAttachmentPreview, useLazyAttachmentPreview } from '../engine/use-attachment-preview'
import { MediaInvertButton, useMediaInversion } from '../dsh/MediaInversion'
import { ZoomableImageDialog } from './ZoomableImageDialog'
import { AttachmentPageOcr } from '../documents/PdfOcrControls'
import { clampIndex } from './zoom'
import css from './gallery.module.css'
import { tx } from '../engine/locale'
import { useBackTarget } from '../engine/back-navigation'
import { deleteUnreferencedAttachments } from '../engine/attachment-service'
import { usableOcrPage } from '../api/deepseek-ocr'
import type { MaterialModes } from '../engine/types'
import { Modal, Button } from '../dsh/primitives'
import { FeatureIntro } from '../dsh/primitives/FeatureIntro'
import { documentUiActions } from '../documents/document-ui-store'
import { timestamp, type YoutubeTranscript } from '../youtube/transcript'
import { useBranchChat } from '../cockpit/use-branch-chat'
import { branchThreadKey, useDraftImageIds, useDraftMaterialModes } from '../engine/draft-store'
import { useAttachmentMetaState } from '../engine/use-attachment-metas'
import { useDialogFocus } from '../engine/use-dialog-focus'
import { loadGalleryPage, saveGalleryPage } from '../engine/workspace-resume'

export function Gallery() {
  const state = useGallery(value => value)
  return <GalleryContent state={state} openViewer={galleryActions.openViewer} showList={galleryActions.showList} />
}

export function ReadingGallery({ conversationId, projectId, leading, onReturnToChat }: {
  conversationId?: string
  projectId?: string
  leading: ReactNode
  onReturnToChat: () => void
}) {
  const scope = projectId ? 'project:' + projectId : conversationId ? 'chat:' + conversationId : undefined
  const [position, setPosition] = useState<{ view: GalleryView; index: number; attachmentId?: string }>(() => {
    const saved = scope ? loadGalleryPage(scope) : undefined
    return { view: 'viewer', index: 0, ...saved }
  })
  return <GalleryContent
    state={{ ...position, open: true, convId: conversationId, projectId }}
    reading={{ leading, onReturnToChat, resumeViewer: () => setPosition(previous => ({ ...previous, view: 'viewer' })) }}
    openViewer={(index, attachmentId) => {
      if (scope && attachmentId) saveGalleryPage(scope, { attachmentId, index })
      setPosition({ view: 'viewer', index, attachmentId })
    }}
    showList={() => setPosition(previous => ({ ...previous, view: 'list' }))}
  />
}

function GalleryContent({ state: g, reading, openViewer, showList }: {
  state: GalleryState
  reading?: { leading: ReactNode; onReturnToChat: () => void; resumeViewer: () => void }
  openViewer: (index: number, attachmentId?: string) => void
  showList: () => void
}) {
  const { inverted, mediaClass } = useMediaInversion()
  const dialogRef = useRef<HTMLDivElement>(null)
  const conv = useSessions(s => s.byId[s.current || ''])
  const projects = useProjects()
  const project = projects.find(item => item.id === g.projectId)
  const ownedChat = !!project && conv?.projectId === project.id
  const [projectError, setProjectError] = useState('')
  const [selection, setSelection] = useState<Set<string> | null>(null)
  const [managing, setManaging] = useState(false)
  const [sendMode, setSendMode] = useState<'auto' | 'image' | 'ocr'>('auto')
  const [confirm, setConfirm] = useState<'ocr' | 'delete'>()
  const [busy, setBusy] = useState(false)
  const [ocrOverrides, setOcrOverrides] = useState<Map<string, boolean>>(new Map())
  const [notice, setNotice] = useState('')
  const operation = useRef<AbortController>()
  const [continuous, setContinuous] = useState(false)
  const anchor = useRef<string>()
  const drag = useRef<{ id: string; pointerId: number; before: Set<string>; last: string; moved: boolean }>()
  const suppressClick = useRef(false)
  const convId = conv ? conv.id : undefined
  const { effectiveMessages, activeBranchId, ready } = useBranchChat(g.open ? conv : undefined)
  const draftKey = activeBranchId ? branchThreadKey(activeBranchId) : convId ?? ''
  const draftIds = useDraftImageIds(g.open ? draftKey : '')
  const draftModes = useDraftMaterialModes(g.open ? draftKey : '')
  const sent = useMemo(() => [...new Set(effectiveMessages.flatMap(message => message.role === 'user' ? message.images : []))], [effectiveMessages])
  const sharedIds = project?.attachmentIds
  const showChat = !project || (ownedChat && ready)
  const attachmentIds = useMemo(() => [...new Set([...(sharedIds ?? []), ...(showChat ? [...sent, ...draftIds] : [])])], [sharedIds, showChat, sent, draftIds])
  const { metas, pending } = useAttachmentMetaState(attachmentIds)
  const transcriptById = new Map(metas.flatMap(meta => meta.transcript ? [[meta.id, meta.transcript] as const] : []))
  const metaById = new Map(metas.map(meta => [meta.id, meta]))
  const shared = new Set(sharedIds)
  const imageIds = (project || reading ? attachmentIds : sent).filter(id => !transcriptById.has(id) && (!reading || metaById.has(id)))
  const viewAt = (index: number) => openViewer(index, imageIds[index])
  const projectImageIds = imageIds.filter(id => shared.has(id))
  const conversationImageIds = imageIds.filter(id => !shared.has(id))
  function endSelection() {
    setSelection(null)
    setManaging(false)
    setConfirm(undefined)
    setContinuous(false)
    anchor.current = undefined
    drag.current = undefined
    suppressClick.current = false
  }
  function startSelection(manage: boolean) {
    setSelection(new Set())
    setManaging(manage)
    setSendMode('auto')
    setProjectError('')
    setNotice('')
  }
  function selectRange(from: string, to: string, before: Set<string>, remove = false) {
    const start = projectImageIds.indexOf(from), end = projectImageIds.indexOf(to)
    if (start < 0 || end < 0) return
    const next = new Set(before)
    for (const id of projectImageIds.slice(Math.min(start, end), Math.max(start, end) + 1)) {
      if (remove) next.delete(id)
      else next.add(id)
    }
    setSelection(next)
  }
  function selectItem(id: string) {
    if (!selection || busy) return
    if (suppressClick.current) { suppressClick.current = false; return }
    if (continuous && anchor.current && projectImageIds.includes(id)) {
      selectRange(anchor.current, id, selection)
      anchor.current = undefined
      return
    }
    if (continuous && projectImageIds.includes(id)) anchor.current = id
    const next = new Set(selection)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelection(next)
  }
  function startDrag(event: PointerEvent<HTMLButtonElement>, id: string) {
    suppressClick.current = false
    if (!continuous || !selection || busy || !event.isPrimary || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id, pointerId: event.pointerId, before: selection, last: id, moved: false }
  }
  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-project-material]')?.dataset.projectMaterial
    if (!target || target === gesture.last || !projectImageIds.includes(target)) return
    gesture.last = target
    gesture.moved = true
    anchor.current = undefined
    selectRange(gesture.id, target, gesture.before, gesture.before.has(gesture.id))
  }
  function finishDrag(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.pointerId !== event.pointerId) return
    suppressClick.current = drag.current.moved && event.type === 'pointerup'
    drag.current = undefined
  }
  const hasOcr = (id: string) => ocrOverrides.get(id) ?? usableOcrPage(metaById.get(id)?.ocr ?? metaById.get(id)?.materialOcr)
  const updateOcrAvailability = (id: string, available: boolean) => setOcrOverrides(previous => new Map(previous).set(id, available))
  function addToDraft(ids: string[], mode: typeof sendMode) {
    const images = ids.filter(id => !transcriptById.has(id))
    const modes: MaterialModes = Object.fromEntries(images.map(id => [id, mode === 'auto' ? hasOcr(id) ? 'ocr' : 'image' : mode]))
    replaceDraftImageSelection(draftKey, ids, ids, modes)
    setNotice(tx('已加入提问草稿 · ' + ids.length + ' 项', 'Added to draft · ' + ids.length + ' items'))
  }
  function toggleDraftMaterial(id: string) {
    if (!ownedChat || !ready || !metaById.has(id)) return
    if (getDraft(draftKey).imageIds.includes(id)) {
      replaceDraftImageSelection(draftKey, [id], [])
      setNotice(tx('已从提问草稿移除。', 'Removed from the draft.'))
      return
    }
    addToDraft([id], 'auto')
  }
  const chosenIds = (sharedIds ?? []).filter(id => selection?.has(id) && metaById.has(id))
  const missingOcr = chosenIds.filter(id => !transcriptById.has(id) && !hasOcr(id))
  async function applySelection(confirmed = false) {
    if (!ownedChat || !ready || !chosenIds.length || operation.current) return
    if (sendMode === 'ocr' && missingOcr.length && !confirmed) { setConfirm('ocr'); return }
    const controller = new AbortController()
    operation.current = controller
    setConfirm(undefined)
    setBusy(true)
    setProjectError('')
    try {
      if (sendMode === 'ocr') {
        for (const id of missingOcr) {
          if (controller.signal.aborted) return
          await ensureProjectImageOcr(id)
          if (!controller.signal.aborted) updateOcrAvailability(id, true)
        }
      }
      if (controller.signal.aborted || (!reading && !galleryActions.isOpenFor(convId, project?.id))) return
      addToDraft(chosenIds, sendMode)
      endSelection()
    } catch (error) {
      if (!controller.signal.aborted) setProjectError(error instanceof Error ? error.message : tx('无法准备所选资料。', 'Unable to prepare selected materials.'))
    } finally {
      if (operation.current === controller) { operation.current = undefined; setBusy(false) }
    }
  }
  async function deleteSelected() {
    if (!project || !chosenIds.length || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setBusy(true)
    setConfirm(undefined)
    setProjectError('')
    try {
      await flushAllDrafts(true)
      const removed = new Set(chosenIds)
      await updateProject(project.id, current => ({ ...current, attachmentIds: current.attachmentIds.filter(id => !removed.has(id)) }))
      await deleteUnreferencedAttachments(chosenIds)
      if (controller.signal.aborted) return
      setNotice(tx('已从项目移出 ' + chosenIds.length + ' 项', 'Removed ' + chosenIds.length + ' items from the project'))
      endSelection()
    } catch {
      if (!controller.signal.aborted) setProjectError(tx('无法移出项目资料。', 'Could not remove project materials.'))
    } finally {
      if (operation.current === controller) { operation.current = undefined; setBusy(false) }
    }
  }
  const addAction = (id: string) => {
    if (selection || !ownedChat || !ready || !metaById.has(id)) return null
    const added = draftIds.includes(id)
    const label = added ? tx('从提问草稿移除', 'Remove from draft') : tx('加入提问草稿', 'Add to draft')
    return <button type="button" className={css.closeBtn + ' ' + css.addMaterial} aria-label={label} title={label} aria-pressed={added} onClick={() => toggleDraftMaterial(id)}>{added ? '✓' : '＋'}</button>
  }
  const renderProjectImage = (id: string) => {
    const meta = metaById.get(id)
    const source = meta?.source
    const chapter = source?.selection.kind === 'outline' ? source.selection.title : undefined
    const name = chapter || source?.fileName || meta?.name
    const chosen = selection ? selection.has(id) : draftIds.includes(id)
    const label = source ? tx('第 ' + source.pageNumber + ' 页', 'Page ' + source.pageNumber) : name || tx('正在读取资料…', 'Loading material…')
    return <article key={id} className={css.projectCard} data-project-material={id} data-selected={chosen || undefined} data-used={sent.includes(id) || undefined}>
    <Thumb id={id} index={imageIds.indexOf(id)} openViewer={viewAt} showIndex={false} mediaClass={mediaClass}
      selection={selection ? { label, chosen, continuous, onClick: () => selectItem(id), onPointerDown: event => startDrag(event, id), onPointerMove: moveDrag, onPointerUp: finishDrag, onPointerCancel: finishDrag } : undefined} />
    <div className={css.materialDetails}>
      <div className={css.materialCaption}>
        <strong className={css.materialName} title={source?.fileName ?? name}>{label}</strong>
        {source && name && <span className={css.materialSource} title={source.fileName}>{name}</span>}
        <div className={css.projectCardMeta}>
          {hasOcr(id) && <small>{tx('含 OCR', 'OCR available')}</small>}
          {!selection && (chosen ? <small>{(draftModes?.[id] ?? (meta?.ocr ? 'ocr' : 'image')) === 'ocr' ? tx('本次发送 OCR', 'Send OCR this time') : tx('本次发送原图', 'Send image this time')}</small> : sent.includes(id) && <small>{tx('本会话已用', 'Used in this chat')}</small>)}
        </div>
      </div>
      {addAction(id)}
    </div>
  </article>
  }
  const transcripts = attachmentIds.flatMap(id => {
    const transcript = transcriptById.get(id)
    return transcript ? [{ id, transcript }] : []
  })
  useEffect(() => { if (!reading && g.open && g.convId !== convId) galleryActions.close() }, [reading, g.open, g.convId, convId])
  useEffect(() => {
    setProjectError('')
    setNotice('')
  }, [g.open, project?.id])
  useEffect(() => {
    endSelection()
    return () => { operation.current?.abort(); operation.current = undefined; setBusy(false) }
  }, [g.open, project?.id, draftKey])
  const count = imageIds.length
  const loading = (!project && !!conv && !ready) || (!!reading && pending)
  const viewing = !loading && g.view === 'viewer' && count > 0
  const savedIndex = g.attachmentId ? imageIds.indexOf(g.attachmentId) : -1
  const currentIndex = clampIndex(savedIndex >= 0 ? savedIndex : g.index, count)
  useEffect(() => {
    if (reading && viewing && !g.attachmentId) viewAt(currentIndex)
  }, [reading, viewing, g.attachmentId, currentIndex, viewAt])
  const returnToReading = () => {
    endSelection()
    reading?.resumeViewer()
  }
  const leaveReading = () => {
    endSelection()
    reading?.onReturnToChat()
  }
  const backFromList = () => {
    if (busy) return
    if (selection) endSelection()
    else if (reading && count) returnToReading()
    else if (reading) leaveReading()
    else galleryActions.close()
  }
  useBackTarget(g.open && !!reading && !viewing && !loading, backFromList, 5)
  useBackTarget(!reading && g.open, g.view === 'list' ? backFromList : galleryActions.close, 10)
  useDialogFocus(dialogRef, !reading && g.open && g.convId === convId && g.view === 'list', backFromList)
  if (!g.open || g.convId !== convId) return null
  const viewer = viewing ? <GalleryViewer imageIds={imageIds}
    index={currentIndex}
    openViewer={viewAt} materialAction={id => shared.has(id) ? addAction(id) : null}
    onOcrUpdate={updateOcrAvailability} onClose={g.fromChat ? galleryActions.close : showList} reading={reading}
    allowDraft={!reading || !project || ownedChat}
  /> : null
  const galleryLabel = project ? tx('项目资料', 'Project materials') : tx('图片资料', 'Image materials')
  if (reading && viewer) return <main className={css.reading} aria-label={tx('阅读', 'Reading')} data-testid="reading-gallery">{viewer}</main>
  const listView = g.view === 'list' || !!reading
  const emptyReading = reading && !project && !loading && !count && !transcripts.length
  return (
    <div ref={dialogRef} tabIndex={reading ? undefined : -1} role={reading ? 'main' : 'dialog'} aria-modal={reading ? undefined : true} aria-label={reading ? tx('阅读', 'Reading') : galleryLabel} className={reading ? css.reading : css.overlay} data-testid={reading ? 'reading-gallery' : 'gallery'}
      onKeyDown={reading ? event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.target instanceof HTMLSelectElement) return
        event.preventDefault()
        backFromList()
      } : undefined}>
      <div className={css.head}>
        {reading && <div className={css.readingListToolbar}>
          {reading.leading}
          <div className={css.readingListActions}>
            {!!count && !loading && <button type="button" className={css.closeBtn} autoFocus={g.view === 'list'} disabled={busy} onClick={returnToReading}>{tx('返回阅读', 'Back to reading')}</button>}
            <button type="button" className={css.closeBtn} disabled={busy} onClick={leaveReading}>{tx('退出阅读', 'Exit reading')}</button>
          </div>
        </div>}
        {!emptyReading && <div className={css.headInner}>
          <div className={css.heading}>
            <span className={css.title} title={project?.name}>{project ? project.name + ' · ' + tx('项目资料', 'Project materials') : transcripts.length ? count ? tx('图片与转写稿', 'Images and transcripts') : tx('转写稿', 'Transcripts') : tx('图片', 'Images')}</span>
            {count > 0 && <span className={css.count} data-testid="gallery-count">{tx('共 ' + count + ' 张', count + ' total')}</span>}
          </div>
          <div className={css.headActions}>
            {count > 0 && listView && <MediaInvertButton pressed={inverted} className={css.closeBtn} />}
            {!reading && <button type="button" className={css.closeBtn} onClick={galleryActions.close}>{tx('关闭', 'Close')}</button>}
          </div>
        </div>}
        {project && listView && (selection || !!sharedIds?.length) && (
          <div className={css.selectionBar}>
            {selection ? <>
              <span role="status">{tx('已选 ', 'Selected ')}{selection.size}</span>
              <button type="button" className={css.closeBtn} disabled={busy} aria-pressed={continuous} onClick={() => { anchor.current = undefined; setContinuous(value => !value) }}>{tx('连续选择', 'Continuous selection')}</button>
              <button type="button" className={css.closeBtn} disabled={busy} onClick={endSelection}>{tx('取消', 'Cancel')}</button>
              {managing ? <button type="button" className={css.selectionDelete} disabled={!chosenIds.length || busy} onClick={() => setConfirm('delete')}>{tx('删除所选', 'Delete selected')}</button> : <>
                <select className={css.sendMode} aria-label={tx('项目资料发送方式', 'Project material send mode')} value={sendMode} disabled={busy} onChange={event => setSendMode(event.target.value as typeof sendMode)}>
                  <option value="auto">{tx('按资料类型', 'By material type')}</option>
                  <option value="ocr">{tx('OCR 文本', 'OCR text')}</option>
                  <option value="image">{tx('原图', 'Original images')}</option>
                </select>
                <button type="button" className={css.selectionApply} disabled={!chosenIds.length || busy} onClick={() => void applySelection()}>{busy ? tx('正在准备…', 'Preparing…') : tx('加入本次提问', 'Add to this question')}</button>
              </>}
            </> : <>
              {ownedChat && ready && <button type="button" className={css.closeBtn} onClick={() => startSelection(false)}>{tx('选择资料', 'Select materials')}</button>}
              <button type="button" className={css.closeBtn} onClick={() => startSelection(true)}>{reading ? tx('批量管理', 'Manage items') : tx('管理', 'Manage')}</button>
            </>}
          </div>
        )}
        {listView && projectError && <p className={css.materialStatus} role="alert">{projectError}</p>}
        {listView && notice && <p className={css.materialStatus} role="status">{notice}</p>}
      </div>
      {loading ? <div className={css.empty} role="status">{tx('正在读取图片资料…', 'Loading images…')}</div> :
        emptyReading ? <div className={css.empty}>
          <FeatureIntro feature="reading" title={tx('当前会话还没有图片', 'No images in this chat')}>
            <Button variant="primary" onClick={() => documentUiActions.openLibrary()}>{tx('打开资料库', 'Open library')}</Button>
          </FeatureIntro>
        </div> :
        !project && count === 0 && !transcripts.length ? <div className={css.empty}>{tx('当前会话暂无图片或转写稿', 'No images or transcripts in this chat')}</div> :
        g.view === 'list' || !count ? (
          <div className={css.galleryScroll}>
            {project && <section aria-label={tx('项目资料', 'Project materials')}>
              <div className={css.projectSectionHeader}>
                {managing && <p>{tx('选择要从项目移出的资料。', 'Select materials to remove from this project.')}</p>}
                {!ownedChat && !selection && !!sharedIds?.length && <p>{tx('进入项目会话后可选资料提问。', 'Open a project chat to use these materials.')}</p>}
                {project.archivedAt === undefined && <div hidden={!!selection}><ProjectMaterialImport key={project.id} projectId={project.id} projectName={project.name} /></div>}
              </div>
              {projectImageIds.length > 0 && <div className={css.grid}>{projectImageIds.map(renderProjectImage)}</div>}
              {transcripts.some(item => shared.has(item.id)) && <div className={css.transcriptList}>
                {transcripts.filter(item => shared.has(item.id)).map(({ id, transcript }) => <div className={css.projectCard} key={id} data-project-material={id} data-selected={(selection ? selection.has(id) : draftIds.includes(id)) || undefined} data-used={sent.includes(id) || undefined}>
                  {selection && <label className={css.transcriptSelect}><input type="checkbox" checked={selection.has(id)} disabled={busy} onChange={() => selectItem(id)} />{tx('选择转写稿', 'Select transcript')}</label>}
                  <TranscriptCard transcript={transcript} />
                  {!selection && <div className={css.projectCardActions}>{addAction(id)}</div>}
                </div>)}
              </div>}
            </section>}
            {project && (conversationImageIds.length > 0 || transcripts.some(item => !shared.has(item.id))) && <h2 className={css.projectSectionHeader}>{tx('本会话附件', 'Chat attachments')}</h2>}
            {transcripts.some(item => !shared.has(item.id)) && <div className={css.transcriptList}>{transcripts.filter(item => !shared.has(item.id)).map(({ id, transcript }) => <TranscriptCard key={id} transcript={transcript} />)}</div>}
            {conversationImageIds.length > 0 && <div className={css.grid} data-testid="gallery-grid" aria-label={tx('当前会话图片，共 ' + count + ' 张', count + ' images in this chat')}>
              {conversationImageIds.map(id => <Thumb key={id} id={id} index={imageIds.indexOf(id)} openViewer={viewAt} mediaClass={mediaClass} />)}
            </div>}
          </div>
        ) : viewer}
      {confirm && <Modal open rootClassName={css.projectModal} title={confirm === 'delete' ? tx('从项目删除资料', 'Remove project materials') : tx('识别所选图片', 'Recognize selected images')} closeLabel={tx('取消', 'Cancel')} onClose={() => setConfirm(undefined)} footer={<>
        <Button variant="outline" onClick={() => setConfirm(undefined)}>{tx('取消', 'Cancel')}</Button>
        <Button onClick={() => void (confirm === 'delete' ? deleteSelected() : applySelection(true))}>{confirm === 'delete' ? tx('确认删除', 'Remove selected') : tx('识别并加入草稿', 'Recognize and add to draft')}</Button>
      </>}>
        {confirm === 'delete'
          ? tx('从项目移出 ' + chosenIds.length + ' 项资料。已加入会话或草稿的资料仍可使用。', 'Remove ' + chosenIds.length + ' items from this project. Existing chats and drafts keep their attachments.')
          : tx('所选资料中有 ' + missingOcr.length + ' 张图片尚未识别。这些图片会发送到 DeepSeek OCR，需官方 API Key，并按服务计费。识别结果保存在本机。', missingOcr.length + ' selected images need recognition. They will go to DeepSeek OCR, which requires an official API key and may incur charges. Results are saved locally.')}
      </Modal>}
    </div>
  )
}
type ThumbnailSelection = {
  label: string; chosen: boolean; continuous: boolean; onClick: () => void
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void
  onPointerMove: (event: PointerEvent<HTMLButtonElement>) => void
  onPointerUp: (event: PointerEvent<HTMLButtonElement>) => void
  onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => void
}
function Thumb({ id, index, openViewer, showIndex = true, selection, mediaClass }: { id: string; index: number; openViewer: (index: number) => void; showIndex?: boolean; selection?: ThumbnailSelection; mediaClass?: string }) {
  const { ref, url, error } = useLazyAttachmentPreview(id)
  return (
    <button ref={ref} type="button" className={css.thumb} data-testid="gallery-thumbnail" data-continuous={selection?.continuous || undefined} aria-pressed={selection?.chosen}
      aria-label={selection ? tx('选择 ', 'Select ') + selection.label : tx('查看第 ' + (index + 1) + ' 张图片', 'View image ' + (index + 1))}
      onClick={selection?.onClick ?? (() => openViewer(index))} onPointerDown={selection?.onPointerDown} onPointerMove={selection?.onPointerMove} onPointerUp={selection?.onPointerUp} onPointerCancel={selection?.onPointerCancel}>
      {url ? <img className={mediaClass} src={url} alt="" loading="lazy" decoding="async" draggable={false} /> : <span className={css.missing}>{error ? tx('图片已丢失', 'Image missing') : '…'}</span>}
      {selection && <span className={css.selectionMark} aria-hidden="true">{selection.chosen ? '✓' : ''}</span>}
      {showIndex && <span className={css.index} aria-hidden="true">{index + 1}</span>}
    </button>
  )
}
function GalleryViewer({ imageIds, index, openViewer, materialAction, onOcrUpdate, onClose, reading, allowDraft }: {
  imageIds: string[]
  index: number
  openViewer: (index: number) => void
  materialAction: (id: string) => ReactNode
  onOcrUpdate: (id: string, available: boolean) => void
  onClose: () => void
  allowDraft: boolean
  reading?: { leading: ReactNode; onReturnToChat: () => void }
}) {
  const id = imageIds[index]
  const { url } = useAttachmentPreview(id)
  const [ocrTarget, setOcrTarget] = useState<HTMLDivElement | null>(null)
  const count = imageIds.length
  const viewer = (
    <ZoomableImageDialog
      src={url}
      alt=""
      resetKey={id}
      index={index}
      count={count}
      onPrev={() => openViewer(clampIndex(index - 1, count))}
      onNext={() => openViewer(clampIndex(index + 1, count))}
      onClose={onClose}
      inline={reading && { leading: reading.leading, manageLabel: tx('管理', 'Manage') }}
      headerAction={<>{!reading && materialAction(id)}{(!reading || ocrTarget) &&
        <AttachmentPageOcr key={id} attachmentId={id} inlineTarget={ocrTarget ?? undefined} allowDraft={allowDraft}
          onAddedToDraft={reading?.onReturnToChat} onUpdate={result => onOcrUpdate(id, !!result)} />}
      </>}
      labels={{ close: tx('关闭', 'Close'), prev: tx('上一张', 'Previous'), next: tx('下一张', 'Next'), dialog: tx('图片大图查看', 'Image viewer') }}
    />
  )
  if (!reading) return viewer
  return <div className={css.readingViewer}>
    <div className={css.readingImageSurface}>{viewer}</div>
    <div className={css.readingOcrHost} ref={setOcrTarget} />
  </div>
}

function TranscriptCard({ transcript }: { transcript: YoutubeTranscript }) {
  const text = useMemo(() => transcript.segments.map(segment => '[' + timestamp(segment.start) + '] ' + segment.text).join('\n'), [transcript])
  return <article className={css.transcriptCard}>
    <h3 className={css.transcriptTitle}>{transcript.title}</h3>
    <pre className={css.transcriptText} aria-label={tx('带时间戳的字幕', 'Timestamped transcript')}>{text}</pre>
  </article>
}
