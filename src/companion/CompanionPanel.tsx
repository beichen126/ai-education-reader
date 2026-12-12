import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Modal } from '../dsh/primitives'
import { FeatureIntro } from '../dsh/primitives/FeatureIntro'
import { localizedErrorText, tx } from '../engine/locale'
import { useSettings } from '../engine/settings-store'
import { newStableId } from '../engine/types'
import { imageBlobToDataUrl, isSupportedImage, saveGeneratedImagesWithSetting } from '../engine/attachment-service'
import { useAttachmentPreview, useLazyAttachmentPreview } from '../engine/use-attachment-preview'
import { clearCompanionModels, downloadModels, modelStatuses, unloadCompanionModels, verifyModels, type ModelStatus } from './models'
import { localModels, modelKinds, type ModelKind } from './model-assets'
import { COMPANION_KEY, loadCompanion, memoryDefaults, parseCompanion, updateCompanion, type Character, type Companion, type Line, type Thread, type Tone } from './store'
import { modelConfig, replyToCompanion } from './turn'
import { analyzeMemories, maintainMemories, recordRecall } from './memory'
import { MemoryLibrary } from './MemoryLibrary'
import css from './companion.module.css'

const tones: Record<Tone, [string, string]> = {
  neutral: ['平静', 'Neutral'], joy: ['愉快', 'Joy'], sadness: ['低落', 'Sadness'],
  anger: ['生气', 'Anger'], fear: ['紧张', 'Fear'], surprise: ['惊讶', 'Surprise'], disgust: ['厌恶', 'Disgust'],
}
const modelNames: Record<ModelKind, [string, string]> = {
  emotion: ['情感分类器 · 多语言', 'Emotion classifier · Multilingual'],
  entities: ['实体提取器 · 中文', 'Entity extractor · Chinese'],
  memory: ['Embedding 向量模型 · 多语言', 'Embedding model · Multilingual'],
  router: ['语言记忆路由 · 多语言', 'Memory router · Multilingual'],
}

export function CompanionPanel({ leading }: { leading: ReactNode }) {
  const settings = useSettings(value => value)
  const [workspace, setWorkspace] = useState<Companion>()
  const [menu, setMenu] = useState(false)
  const [dialog, setDialog] = useState<'settings' | 'memory'>()
  const [draft, setDraft] = useState('')
  const [photos, setPhotos] = useState<File[]>([])
  const [viewPhoto, setViewPhoto] = useState<string>()
  const [partial, setPartial] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [memoryStatus, setMemoryStatus] = useState('')
  const [organizing, setOrganizing] = useState(false)
  const active = useRef<AbortController>()
  const organizer = useRef<AbortController>()
  const photoInput = useRef<HTMLInputElement>(null)
  const messagesEnd = useRef<HTMLDivElement>(null)
  const character = workspace?.characters.find(item => item.id === workspace.activeId)
  const thread = character?.threads.find(item => item.id === character.activeThread)
  const policy = character?.memoryPolicy ?? memoryDefaults
  const outstanding = thread ? thread.lines.length - (thread.memoryCursor ?? 0) : 0
  useEffect(() => {
    let live = true
    void loadCompanion().then(value => { if (live) setWorkspace(value) }, error => {
      if (live) setStatus(localizedErrorText(error, 'Could not load companionship data.'))
    })
    return () => { live = false; active.current?.abort(); organizer.current?.abort(); unloadCompanionModels() }
  }, [])
  useEffect(() => { messagesEnd.current?.scrollIntoView({ block: 'end' }) }, [partial, thread?.id, thread?.lines.length])
  useEffect(() => { setDraft(''); setPhotos([]); setMemoryStatus('') }, [thread?.id])

  async function commit(change: (current: Companion) => Companion) {
    try { setWorkspace(await updateCompanion(change)); return true }
    catch (error) { setStatus(localizedErrorText(error, 'Could not save.')); return false }
  }
  function editCharacter(change: (current: Character) => Character) {
    return commit(current => ({
      ...current, characters: current.characters.map(item => item.id === character?.id ? change(item) : item),
    }))
  }

  async function organize(source: Companion, selected: Character, initial: Thread, automatic = false) {
    if (organizer.current || initial.lines.length <= (initial.memoryCursor ?? 0)) return
    const controller = new AbortController()
    organizer.current = controller
    setOrganizing(true)
    setMemoryStatus('')
    const timeout = setTimeout(() => controller.abort(), 60000)
    try {
      let current = initial
      const configured = modelConfig(settings, source.analysisProfile)
      const config = configured.apiKey ? configured : modelConfig(settings, source.replyProfile)
      if (!config.apiKey) throw new Error('请先配置陪伴的 API 密钥。')
      do {
        const result = await analyzeMemories(config, selected, current, controller.signal)
        controller.signal.throwIfAborted()
        const saved = await commit(workspace => ({
          ...workspace, characters: workspace.characters.map(item => {
            if (item.id !== selected.id || !item.threads.some(chat => chat.id === initial.id && (chat.memoryCursor ?? 0) === result.start)) return item
            return { ...item, memories: maintainMemories(item, initial.id, result.memories), threads: item.threads.map(chat =>
              chat.id === initial.id ? { ...chat, memoryCursor: result.end, summary: result.summary } : chat) }
          }),
        }))
        if (!saved) throw new Error('未能保存这批记忆，可以重试。')
        current = { ...current, memoryCursor: result.end, summary: result.summary }
      } while (!automatic && (current.memoryCursor ?? 0) < current.lines.length)
      setMemoryStatus(tx('记忆已整理。', 'Memory organized.'))
    } catch (error) {
      setMemoryStatus(controller.signal.aborted ? tx('整理已停止，可以继续。', 'Organization stopped. You can resume.') :
        localizedErrorText(error, 'Memory organization failed. You can retry.'))
    } finally { clearTimeout(timeout); organizer.current = undefined; setOrganizing(false) }
  }

  function addPhotos(files: File[]) {
    if (files.some(file => !isSupportedImage(file))) {
      setStatus(tx('请选择受支持的照片格式，例如 JPEG、PNG 或 WebP。', 'Choose supported photos such as JPEG, PNG, or WebP.'))
      return
    }
    const next = [...photos, ...files]
    if (next.length > 4 || next.reduce((sum, file) => sum + file.size, 0) > 12 * 1024 * 1024) {
      setStatus(tx('每条消息最多附加 4 张照片，总大小不超过 12 MB。', 'Attach up to four photos and 12 MB per message.'))
      return
    }
    setPhotos(next)
    setStatus('')
  }
  async function send() {
    const text = draft.trim()
    if (active.current || busy || !workspace || !character || !thread || (!text && !photos.length)) return
    const config = modelConfig(settings, workspace.replyProfile)
    if (!config.apiKey) {
      setStatus(tx('请先在 Reader 的 API 配置中保存服务密钥。', 'Save a service key in Reader’s API settings first.'))
      return
    }
    if (photos.length && config.visionCapability === 'text-only') {
      setStatus(tx('当前回复模型配置为仅文字。请选择支持图片的 API 配置。', 'The reply profile is text-only. Choose an image-capable API profile.'))
      return
    }
    if (thread.lines.length > 3998) {
      setStatus(tx('本对话已满，请新建对话。', 'This chat is full. Start a new one.'))
      return
    }
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setStatus(''); setPartial('')
    try {
      const urls = await Promise.all(photos.map(imageBlobToDataUrl))
      controller.signal.throwIfAborted()
      const result = await replyToCompanion({ workspace, character, thread, text, photos: urls, signal: controller.signal, settings,
        onDelta: value => setPartial(previous => previous + value) })
      controller.signal.throwIfAborted()
      const at = Date.now()
      const userId = newStableId()
      const reply: Line = { id: newStableId(), text: result.text, role: 'assistant', at,
        recalled: result.recalled.map(({ id, text }) => ({ id, text })), summaryUsed: !!thread.summary }
      let updatedThread: Thread | undefined
      let updatedCharacter: Character | undefined
      const append = (current: Companion, images?: string[]) => {
        const owner = current.characters.find(item => item.id === character.id)
        const chat = owner?.threads.find(item => item.id === thread.id)
        if (!owner || !chat || chat.lines.length > 3998) throw new Error('对话不可用，未保存这次发送。')
        updatedThread = { ...chat, lines: [...chat.lines, { id: userId, text, role: 'user', at, images }, reply] }
        updatedCharacter = { ...owner, mood: result.mood ?? owner.mood, memories: recordRecall(owner.memories, result.recalled, at),
          threads: owner.threads.map(item => item.id === chat.id ? updatedThread! : item) }
        return { ...current, characters: current.characters.map(item => item.id === owner.id ? updatedCharacter! : item) }
      }
      const saved = photos.length ? await saveGeneratedImagesWithSetting(photos.map(file => ({ blob: file, name: file.name })), COMPANION_KEY,
        (previous, ids) => append(parseCompanion(previous), ids), () => controller.signal.aborted) : await commit(append)
      if (saved) {
        if (photos.length) setWorkspace(await loadCompanion())
        setDraft('')
        setPhotos([])
        if (result.incomplete) setStatus(tx('回复提前结束，已保留收到的文字。', 'The reply ended early. Received text was saved.'))
        const currentPolicy = updatedCharacter.memoryPolicy ?? memoryDefaults
        if (currentPolicy.mode === 'auto' && updatedThread.lines.length - (updatedThread.memoryCursor ?? 0) >= currentPolicy.interval) {
          void organize(workspace, updatedCharacter, updatedThread, true)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) setStatus(localizedErrorText(error, 'Could not receive a reply.'))
    } finally { active.current = undefined; setBusy(false); setPartial('') }
  }

  function newThread() {
    const id = newStableId()
    void editCharacter(item => ({ ...item, activeThread: id, threads: [...item.threads, { id, lines: [] }] }))
      .then(saved => { if (saved) setDraft('') })
  }
  const mood = character?.mood && Date.now() - character.mood.at <= 20 * 60000 ? character.mood : undefined
  return <main className={css.root} aria-label={tx('陪伴', 'Companion')} data-testid="companion">
    <header className={css.header}>
      <div className={css.menuRoot} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false) }}
        onKeyDown={event => { if (event.key === 'Escape') { setMenu(false); event.currentTarget.querySelector('button')?.focus() } }}>
        <button type="button" className={css.menuButton} aria-label={tx('陪伴菜单', 'Companion menu')} aria-expanded={menu} onClick={() => setMenu(!menu)}>
          <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M3 8h18M3 16h11" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        </button>
        {menu && <div className={css.menu}>
          <button type="button" disabled={!workspace} onClick={() => { setDialog('settings'); setMenu(false) }}>{tx('配置', 'Settings')}</button>
          <button type="button" disabled={!character} onClick={() => { setDialog('memory'); setMenu(false) }}>{tx('记忆库', 'Memory library')}</button>
        </div>}
      </div>
      {leading}
      {character && <>
        <select className={css.characterSelect} aria-label={tx('角色', 'Character')} disabled={busy || organizing} value={character.id}
          onChange={event => {
            const id = event.target.value
            void commit(current => ({ ...current, activeId: id })).then(saved => { if (saved) setDraft('') })
          }}>{workspace.characters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
        <Button size="sm" variant="outline" disabled={busy || organizing || character.threads.length >= 100} onClick={newThread}>{tx('新对话', 'New chat')}</Button>
      </>}
    </header>
    {character && <div className={css.threadToolbar}>
      {character.threads.length > 1 && <label>{tx('对话', 'Chat')} <select value={thread?.id} disabled={busy || organizing}
        onChange={event => { const id = event.target.value; void editCharacter(item => ({ ...item, activeThread: id })) }}>
        {character.threads.map((item, index) => <option value={item.id} key={item.id}>{index + 1} · {item.lines[0]?.text.slice(0, 28) || tx('新对话', 'New chat')}</option>)}
      </select></label>}
      {mood && <span>{tx('文本情绪推测', 'Estimated text emotion')} · {tx(...tones[mood.tone])}</span>}
      {policy.mode === 'ask' && outstanding >= policy.interval && <Button size="sm" variant="outline" disabled={organizing || busy}
        onClick={() => void organize(workspace, character, thread)}>{tx('整理待处理记忆', 'Organize pending memories')}</Button>}
      {organizing && <span role="status">{tx('正在整理记忆…', 'Organizing memories…')}</span>}
      {memoryStatus && !organizing && <span role="status">{memoryStatus}</span>}
    </div>}
    <div className={css.messages}>
      {!character && workspace && <div className={css.empty}>
        <FeatureIntro feature="companion" title={tx('想和谁聊聊？', 'Who would you like to talk to?')}>
          <Button variant="primary" onClick={() => setDialog('settings')}>{tx('配置陪伴角色', 'Set up a character')}</Button>
        </FeatureIntro>
      </div>}
      {thread?.lines.map(line => <div className={line.role === 'user' ? css.user : css.reply} key={line.id}>
        {!!line.images?.length && <div className={css.photos}>{line.images.map(id => <SavedPhoto key={id} id={id} onOpen={setViewPhoto} />)}</div>}
        {line.text && <p>{line.text}</p>}
        {(!!line.recalled?.length || line.summaryUsed) && <details className={css.trace}>
          <summary>{line.recalled?.length ? tx('本轮记忆 · ', 'Memories used · ') + line.recalled.length : tx('对话摘要', 'Chat summary')}</summary>
          {line.summaryUsed && <span>{tx('已使用对话摘要', 'Chat summary used')}</span>}
          {!!line.recalled?.length && <ul>{line.recalled.map(item => <li key={item.id}>{item.text || tx('记忆已删除', 'Memory deleted')}</li>)}</ul>}
        </details>}
      </div>)}
      {busy && <><p className={css.user}>{draft}</p><p className={css.reply}>{partial || tx('正在理解这条消息…', 'Preparing a reply…')}</p></>}
      <div ref={messagesEnd} />
    </div>
    {status && <p className={css.status} role="status">{status}</p>}
    {!!photos.length && <div className={css.photoDrafts}>
      <span>{tx('照片将随这条消息发送给回复模型。', 'Photos will be sent to the reply model with this message.')}</span>
      <div className={css.photos}>{photos.map((file, index) => <DraftPhoto key={index} file={file} disabled={busy}
        remove={() => setPhotos(items => items.filter((_, i) => i !== index))} />)}</div>
    </div>}
    {character && <form className={css.compose} onSubmit={event => { event.preventDefault(); void send() }}>
      <input type="file" hidden ref={photoInput} accept="image/jpeg,image/png,image/webp,image/gif" multiple onChange={event => {
        addPhotos(Array.from(event.target.files ?? []))
        event.target.value = ''
      }} data-testid="companion-photo-input" />
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => photoInput.current?.click()}>{tx('照片', 'Photos')}</Button>
      <textarea aria-label={tx('陪伴消息', 'Companion message')} placeholder={tx('输入消息…', 'Write a message…')} maxLength={6000} rows={2} disabled={busy} value={draft}
        onChange={event => setDraft(event.target.value)} />
      {busy ? <Button type="button" variant="outline" onClick={() => active.current?.abort()}>{tx('停止', 'Stop')}</Button> :
        <Button variant="primary" type="submit" disabled={!draft.trim() && !photos.length}>{tx('发送', 'Send')}</Button>}
    </form>}
    {dialog === 'settings' && workspace && <CompanionSettings workspace={workspace} character={character}
      onClose={() => setDialog(undefined)} busy={busy} commit={commit} />}
    {dialog === 'memory' && character && thread && <MemoryLibrary character={character} thread={thread} onClose={() => setDialog(undefined)}
      edit={editCharacter} busy={busy || organizing} organizing={organizing} status={memoryStatus} outstanding={outstanding}
      organize={() => void organize(workspace, character, thread)} stop={() => organizer.current?.abort()} />}
    {viewPhoto && <PhotoViewer id={viewPhoto} close={() => setViewPhoto(undefined)} />}
  </main>
}

function SavedPhoto({ id, onOpen }: { id: string; onOpen: (id: string) => void }) {
  const { ref, url, error } = useLazyAttachmentPreview(id)
  return <button ref={ref} type="button" onClick={() => onOpen(id)} aria-label={tx('查看照片', 'View photo')} disabled={!url}>
    {url ? <img src={url} alt={tx('对话照片', 'Chat photo')} /> : error || tx('照片', 'Photo')}
  </button>
}

function DraftPhoto({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [file])
  return <div className={css.photoDraft}>{url && <img src={url} alt={file.name} />}
    <button type="button" onClick={remove} disabled={disabled} aria-label={tx('移除照片', 'Remove photo') + ' ' + file.name}>×</button>
  </div>
}

function PhotoViewer({ id, close }: { id: string; close: () => void }) {
  const { url, error } = useAttachmentPreview(id)
  return <Modal open title={tx('照片', 'Photo')} closeLabel={tx('关闭', 'Close')} onClose={close}
    className={css.dialog} contentClassName={css.dialogContent} rootClassName={css.dialogLayer}>
    {url ? <img className={css.fullPhoto} src={url} alt={tx('对话照片', 'Chat photo')} /> : <p>{error || tx('正在加载照片…', 'Loading photo…')}</p>}
  </Modal>
}

function CompanionSettings({ workspace, character, onClose, busy, commit }: {
  workspace: Companion; character?: Character; onClose: () => void; busy: boolean
  commit: (change: (current: Companion) => Companion) => Promise<boolean>
}) {
  const profiles = useSettings(value => value.apiProfiles) ?? []
  const [creating, setCreating] = useState(!character)
  const [name, setName] = useState(character?.name ?? '')
  const [persona, setPersona] = useState(character?.persona ?? '')
  const [replyProfile, setReplyProfile] = useState(workspace.replyProfile)
  const [analysisProfile, setAnalysisProfile] = useState(workspace.analysisProfile)
  const [statuses, setStatuses] = useState<Partial<Record<ModelKind, ModelStatus>>>({})
  const [progress, setProgress] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveStatus, setSaveStatus] = useState('')
  const saveLock = useRef(false)
  const download = useRef<AbortController>()
  useEffect(() => {
    void modelStatuses().then(setStatuses, () => {})
    return () => download.current?.abort()
  }, [])

  async function install(kinds: ModelKind[]) {
    if (download.current) return
    const controller = new AbortController()
    download.current = controller
    try {
      await downloadModels(kinds, controller.signal, (index, total, percent) => {
        const current = percent === undefined ? '' : ' · ' + percent + '%'
        setProgress(tx(`正在下载 ${index + 1}/${total}${current}`, `Downloading ${index + 1}/${total}${current}`))
      })
      setProgress(tx('已保存到本机。', 'Saved on this device.'))
    } catch (error) {
      setProgress(controller.signal.aborted ? tx('下载已停止，重新下载可继续。', 'Download stopped. Restart to continue.') : localizedErrorText(error, 'Could not download the model.'))
    } finally { download.current = undefined; setStatuses(await modelStatuses().catch(() => ({}))) }
  }
  async function verify() {
    if (download.current) return
    const controller = new AbortController()
    download.current = controller
    try {
      await verifyModels(controller.signal, kind => setProgress(tx('正在校验 · ', 'Verifying · ') + tx(...modelNames[kind])))
      const next = await modelStatuses()
      const ready = modelKinds.filter(kind => next[kind] === 'ready').length
      const damaged = modelKinds.filter(kind => next[kind] === 'damaged').length
      setProgress(tx(`校验完成 · ${ready} 个完整 · ${damaged} 个损坏 · ${modelKinds.length - ready - damaged} 个未下齐`,
        `Verified: ${ready} complete, ${damaged} damaged, ${modelKinds.length - ready - damaged} missing files.`))
    } catch (error) {
      setProgress(controller.signal.aborted ? tx('校验已停止。', 'Verification stopped.') : localizedErrorText(error, 'Could not verify model files.'))
    } finally { download.current = undefined; setStatuses(await modelStatuses().catch(() => ({}))) }
  }
  async function save() {
    if (saveLock.current || busy) return
    const characterName = name.trim()
    if (!characterName && (!creating || persona.trim())) { setSaveStatus(tx('请填写角色名称。', 'Enter a character name.')); return }
    if (creating && characterName && workspace.characters.length >= 100) return
    saveLock.current = true
    setSaving(true)
    setSaveStatus('')
    try {
      const id = creating ? newStableId() : character?.id
      const fields = { name: characterName, persona: persona.trim() }
      const threadId = newStableId()
      const saved = await commit(current => {
        const profiles = { ...current, replyProfile, analysisProfile }
        if (!characterName || !id) return profiles
        return { ...profiles, activeId: id, characters: creating ?
          [...current.characters, { ...fields, id, memories: [], activeThread: threadId, threads: [{ id: threadId, lines: [] }] }] :
          current.characters.map(item => item.id === id ? { ...item, ...fields } : item) }
      })
      if (saved && characterName) setCreating(false)
      setSaveStatus(saved ? tx('配置已保存。', 'Configuration saved.') : tx('保存失败，修改仍可重试。', 'Save failed. Your changes can be retried.'))
    } finally { saveLock.current = false; setSaving(false) }
  }
  const options = (selected: string) => <>
    <option value="">{tx('沿用 Reader 当前配置', 'Use Reader’s current configuration')}</option>
    {selected && !profiles.some(profile => profile.id === selected) && <option value={selected}>{tx('原配置已移除，沿用当前配置', 'Original profile removed; using current settings')}</option>}
    {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
  </>
  return <Modal open title={tx('陪伴配置', 'Companion settings')} closeLabel={tx('关闭', 'Close')} onClose={onClose}
    className={css.dialog} contentClassName={css.dialogContent} rootClassName={css.dialogLayer}
    footer={<>
      {saveStatus && <span role="status">{saveStatus}</span>}
      <Button variant="primary" disabled={busy || saving || (creating && !!name.trim() && workspace.characters.length >= 100)} onClick={() => void save()}>{tx('保存配置', 'Save configuration')}</Button>
    </>}>
    <div className={css.form} onChangeCapture={() => setSaveStatus('')}>
      {character && !creating && <Button size="sm" variant="outline" disabled={busy || workspace.characters.length >= 100} onClick={() => {
        setCreating(true); setName(''); setPersona(''); setSaveStatus('')
      }}>{tx('新建角色', 'New character')}</Button>}
      <label>{tx('角色名称', 'Character name')} <input maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label>
      <label>{tx('角色设定', 'Character instructions')} <textarea maxLength={6000} rows={3} value={persona} onChange={event => setPersona(event.target.value)} /></label>
      <label>{tx('回复模型', 'Reply model')} <select value={replyProfile} onChange={event => setReplyProfile(event.target.value)}>{options(replyProfile)}</select></label>
      <label>{tx('动态记忆分析模型', 'Dynamic memory analysis model')} <select value={analysisProfile} onChange={event => setAnalysisProfile(event.target.value)}>{options(analysisProfile)}</select></label>
      <small>{tx('整理记忆时，对话文本会发给分析模型。', 'Organizing memories sends chat text to the analysis model.')}</small>
      <details className={css.localModels}>
        <summary>{tx('本地文本模型', 'Local text models')} · {modelKinds.filter(kind => statuses[kind] === 'ready').length}/{modelKinds.length}</summary>
        <ul className={css.models}>{modelKinds.map(kind => <li key={kind}>
        <span>{tx(...modelNames[kind])} · {localModels[kind].mb} MB</span>
        {statuses[kind] === 'ready' ? <span>{tx('已校验', 'Verified')}</span> :
          <Button variant="outline" size="sm" disabled={!!download.current} onClick={() => void install([kind])}>{
            statuses[kind] === 'damaged' ? tx('修复下载', 'Repair download') :
            statuses[kind] === 'unchecked' ? tx('校验文件', 'Verify files') : tx('下载', 'Download')
          }</Button>}
      </li>)}</ul>
      <div className={css.modelActions}>
        <Button variant="outline" disabled={!!download.current} onClick={() => void verify()}>{tx('校验本地模型', 'Verify local models')}</Button>
        {modelKinds.some(kind => statuses[kind] && statuses[kind] !== 'missing') && <Button variant="outline" disabled={!!download.current || busy} onClick={() => {
          unloadCompanionModels()
          void clearCompanionModels().then(() => { setStatuses({}); setProgress('') }).catch(error => setProgress(localizedErrorText(error, 'Could not remove model files.')))
        }}>{tx('移除本地模型', 'Remove local models')}</Button>}
      </div>
      </details>
      {download.current ? <Button variant="outline" onClick={() => download.current?.abort()}>{tx('停止', 'Stop')}</Button> :
        !modelKinds.every(kind => statuses[kind] === 'ready') && <Button variant="outline" onClick={() => void install(modelKinds)}>{tx('一键下载全部模型', 'Download all models')}</Button>}
      {progress && <p role="status">{progress}</p>}
    </div>
  </Modal>
}
