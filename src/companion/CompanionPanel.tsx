import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Modal } from '../dsh/primitives'
import { localizedErrorText, tx } from '../engine/locale'
import { useSettings } from '../engine/settings-store'
import { newStableId } from '../engine/types'
import { clearCompanionModels, downloadModels, modelStatuses, unloadCompanionModels, verifyModels, type ModelStatus } from './models'
import { localModels, modelKinds, type ModelKind } from './model-assets'
import { loadCompanion, updateCompanion, type Character, type Companion, type Tone } from './store'
import { mergeMemories, modelConfig, replyToCompanion } from './turn'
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
  const [partial, setPartial] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const active = useRef<AbortController>()
  const messagesEnd = useRef<HTMLDivElement>(null)
  const character = workspace?.characters.find(item => item.id === workspace.activeId)
  const thread = character?.threads.find(item => item.id === character.activeThread)
  useEffect(() => {
    let live = true
    void loadCompanion().then(value => { if (live) setWorkspace(value) }, error => {
      if (live) setStatus(localizedErrorText(error, 'Could not load companionship data.'))
    })
    return () => { live = false; active.current?.abort(); unloadCompanionModels() }
  }, [])
  useEffect(() => { messagesEnd.current?.scrollIntoView({ block: 'end' }) }, [partial, thread?.id, thread?.lines.length])

  async function commit(change: (current: Companion) => Companion) {
    try { setWorkspace(await updateCompanion(change)); return true }
    catch (error) { setStatus(localizedErrorText(error, 'Could not save.')); return false }
  }
  function editCharacter(change: (current: Character) => Character) {
    return commit(current => ({
      ...current, characters: current.characters.map(item => item.id === character?.id ? change(item) : item),
    }))
  }
  async function send() {
    const text = draft.trim()
    if (active.current || busy || !workspace || !character || !thread || !text) return
    if (!modelConfig(settings, workspace.replyProfile).apiKey) {
      setStatus(tx('请先在 Reader 的 API 配置中保存服务密钥。', 'Save a service key in Reader’s API settings first.'))
      return
    }
    if (thread.lines.length >= 4000) {
      setStatus(tx('本对话已满，请新建对话。', 'This chat is full. Start a new one.'))
      return
    }
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setStatus(''); setPartial('')
    try {
      const result = await replyToCompanion({ workspace, character, history: thread.lines, text, signal: controller.signal, settings,
        onDelta: value => setPartial(previous => previous + value) })
      controller.signal.throwIfAborted()
      const saved = await editCharacter(current => ({
        ...current,
        mood: result.mood ?? current.mood,
        memories: mergeMemories(current.memories, result.memories),
        threads: current.threads.map(item => item.id === thread.id ? {
          ...item, lines: [...item.lines, { id: newStableId(), text, role: 'user' }, { id: newStableId(), text: result.text, role: 'assistant' }],
        } : item),
      }))
      if (saved) {
        setDraft('')
        if (result.incomplete) setStatus(tx('回复提前结束，已保留收到的文字。', 'The reply ended early. Received text was saved.'))
        else if (!result.analysisAvailable) setStatus(tx('本轮文本分析未完成，回复已保存。', 'Text analysis did not finish. The reply was saved.'))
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
          <button type="button" disabled={!character} onClick={() => { setDialog('memory'); setMenu(false) }}>{tx('记忆', 'Memory')}</button>
        </div>}
      </div>
      {leading}
      {character && <>
        <select className={css.characterSelect} aria-label={tx('角色', 'Character')} disabled={busy} value={character.id}
          onChange={event => {
            const id = event.target.value
            void commit(current => ({ ...current, activeId: id })).then(saved => { if (saved) setDraft('') })
          }}>{workspace.characters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
        <Button size="sm" variant="outline" disabled={busy || character.threads.length >= 100} onClick={newThread}>{tx('新对话', 'New chat')}</Button>
      </>}
    </header>
    {character && <div className={css.threadToolbar}>
      {character.threads.length > 1 && <label>{tx('对话', 'Chat')} <select value={thread?.id} disabled={busy}
        onChange={event => { const id = event.target.value; void editCharacter(item => ({ ...item, activeThread: id })) }}>
        {character.threads.map((item, index) => <option value={item.id} key={item.id}>{index + 1} · {item.lines[0]?.text.slice(0, 28) || tx('新对话', 'New chat')}</option>)}
      </select></label>}
      {mood && <span>{tx('文本情绪推测', 'Estimated text emotion')} · {tx(...tones[mood.tone])}</span>}
    </div>}
    <div className={css.messages}>
      {!character && <div className={css.empty}>
        {workspace && <Button onClick={() => setDialog('settings')}>{tx('配置陪伴角色', 'Set up a character')}</Button>}
      </div>}
      {thread?.lines.map(line => <p className={line.role === 'user' ? css.user : css.reply} key={line.id}>{line.text}</p>)}
      {busy && <><p className={css.user}>{draft}</p><p className={css.reply}>{partial || tx('正在理解这条消息…', 'Preparing a reply…')}</p></>}
      <div ref={messagesEnd} />
    </div>
    {status && <p className={css.status} role="status">{status}</p>}
    {character && <form className={css.compose} onSubmit={event => { event.preventDefault(); void send() }}>
      <textarea aria-label={tx('陪伴消息', 'Companion message')} placeholder={tx('输入消息…', 'Write a message…')} maxLength={6000} rows={2} disabled={busy} value={draft}
        onChange={event => setDraft(event.target.value)} />
      {busy ? <Button type="button" variant="outline" onClick={() => active.current?.abort()}>{tx('停止', 'Stop')}</Button> :
        <Button type="submit" disabled={!draft.trim()}>{tx('发送', 'Send')}</Button>}
    </form>}
    {dialog === 'settings' && workspace && <CompanionSettings workspace={workspace} character={character}
      onClose={() => setDialog(undefined)} busy={busy} commit={commit} />}
    {dialog === 'memory' && character && <Modal open title={tx('动态记忆', 'Dynamic memory')} closeLabel={tx('关闭', 'Close')} onClose={() => setDialog(undefined)}
      className={css.dialog} contentClassName={css.dialogContent} rootClassName={css.dialogLayer}>
      {!character.memories.length && <p>{tx('还没有从对话中识别到可保留的记忆。', 'No lasting memories have been extracted yet.')}</p>}
      <ul className={css.memories}>{character.memories.map(memory => <li key={memory.id}>
        <div><strong>{memory.text}</strong><p>{memory.evidence}</p>{!!memory.entities.length && <small>{memory.entities.join(' · ')}</small>}</div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void editCharacter(item => ({
          ...item, memories: item.memories.filter(candidate => candidate.id !== memory.id),
        }))}>{tx('忘记', 'Forget')}</Button>
      </li>)}</ul>
    </Modal>}
  </main>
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
      <Button disabled={busy || saving || (creating && !!name.trim() && workspace.characters.length >= 100)} onClick={() => void save()}>{tx('保存配置', 'Save configuration')}</Button>
    </>}>
    <div className={css.form} onChangeCapture={() => setSaveStatus('')}>
      {character && !creating && <Button size="sm" variant="outline" disabled={busy || workspace.characters.length >= 100} onClick={() => {
        setCreating(true); setName(''); setPersona(''); setSaveStatus('')
      }}>{tx('新建角色', 'New character')}</Button>}
      <label>{tx('角色名称', 'Character name')} <input maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label>
      <label>{tx('角色设定', 'Character instructions')} <textarea maxLength={6000} rows={3} value={persona} onChange={event => setPersona(event.target.value)} /></label>
      <label>{tx('回复模型', 'Reply model')} <select value={replyProfile} onChange={event => setReplyProfile(event.target.value)}>{options(replyProfile)}</select></label>
      <label>{tx('动态记忆分析模型', 'Dynamic memory analysis model')} <select value={analysisProfile} onChange={event => setAnalysisProfile(event.target.value)}>{options(analysisProfile)}</select></label>
      <small>{tx('分析模型读取本轮文字，提取值得保留的事实；本地识别模型可补充情绪、实体和记忆排序。', 'The analysis model extracts lasting facts from the current message. Local models improve emotion, entity recognition and memory ranking.')}</small>
      <h3>{tx('本地文本模型', 'Local text models')}</h3>
      <ul className={css.models}>{modelKinds.map(kind => <li key={kind}>
        <span>{tx(...modelNames[kind])} · {localModels[kind].mb} MB</span>
        {statuses[kind] === 'ready' ? <span>{tx('已校验', 'Verified')}</span> :
          <Button variant="outline" size="sm" disabled={!!download.current} onClick={() => void install([kind])}>{
            statuses[kind] === 'damaged' ? tx('修复下载', 'Repair download') :
            statuses[kind] === 'unchecked' ? tx('校验文件', 'Verify files') : tx('下载', 'Download')
          }</Button>}
      </li>)}</ul>
      <div className={css.modelActions}>
        {download.current ? <Button variant="outline" onClick={() => download.current?.abort()}>{tx('停止', 'Stop')}</Button> :
          <Button variant="outline" disabled={modelKinds.every(kind => statuses[kind] === 'ready')} onClick={() => void install(modelKinds)}>{tx('一键下载全部模型', 'Download all models')}</Button>}
        <Button variant="outline" disabled={!!download.current} onClick={() => void verify()}>{tx('校验本地模型', 'Verify local models')}</Button>
        {modelKinds.some(kind => statuses[kind] && statuses[kind] !== 'missing') && <Button variant="outline" disabled={!!download.current || busy} onClick={() => {
          unloadCompanionModels()
          void clearCompanionModels().then(() => { setStatuses({}); setProgress('') }).catch(error => setProgress(localizedErrorText(error, 'Could not remove model files.')))
        }}>{tx('移除本地模型', 'Remove local models')}</Button>}
      </div>
      {progress && <p role="status">{progress}</p>}
    </div>
  </Modal>
}
