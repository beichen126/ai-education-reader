import { useState } from 'react'
import { Button, Modal } from '../dsh/primitives'
import { tx } from '../engine/locale'
import { localDate, memoryInScope } from './memory'
import { memoryCategories, memoryDefaults, memoryRanges, validMemoryDate, type Character, type Memory, type MemoryCategory, type MemoryPolicy, type Thread } from './store'
import css from './companion.module.css'

const labels: Record<MemoryCategory, [string, string]> = {
  relationship: ['关系', 'Relationship'], preference: ['偏好', 'Preference'], profile: ['资料', 'Profile'],
  habit: ['习惯', 'Habit'], encounter: ['遇见', 'Encounter'], boundary: ['界限', 'Boundary'],
  event: ['事件', 'Event'], plan: ['计划', 'Plan'], instruction: ['指令', 'Instruction'],
}
const states = { active: ['活跃', 'Active'], cold: ['冷藏', 'Cold'], replaced: ['被取代', 'Superseded'] } as const
const tabs = { library: ['记忆条目', 'Entries'], relationship: ['关系状态', 'Relationship'], timeline: ['时间线 / 事件', 'Timeline / events'], settings: ['策略', 'Policy'] } as const
const related = new Set<MemoryCategory>(['relationship', 'boundary', 'preference', 'habit', 'instruction'])
const chronological = new Set<MemoryCategory>(['event', 'encounter', 'plan'])
const categoryOf = (memory: Memory) => memory.category ?? 'profile'
const stateOf = (memory: Memory) => memory.supersededBy ? 'replaced' : memory.cold ? 'cold' : 'active'
const dateOf = (memory: Memory) => memory.date ?? localDate(memory.at)

export function MemoryLibrary({ character, thread, onClose, edit, busy, organizing, organize, stop, status, outstanding }: {
  character: Character; thread: Thread; onClose: () => void; edit: (change: (current: Character) => Character) => Promise<boolean>
  busy: boolean; organizing: boolean; organize: () => void; stop: () => void; status: string; outstanding: number
}) {
  const [tab, setTab] = useState<keyof typeof tabs>('library')
  const [state, setState] = useState<'all' | keyof typeof states>('active')
  const [category, setCategory] = useState<'all' | MemoryCategory>('all')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<Memory>()
  const [deleting, setDeleting] = useState<Memory>()
  const policy = character.memoryPolicy ?? memoryDefaults
  const scoped = character.memories.filter(item => memoryInScope(item, character, thread.id))
  const list = scoped.filter(item => {
    const kind = categoryOf(item)
    if (tab === 'relationship') return !item.supersededBy && !item.cold && related.has(kind)
    if (tab === 'timeline') return !item.supersededBy && chronological.has(kind)
    return (state === 'all' || stateOf(item) === state) && (category === 'all' || category === kind) &&
      (item.text + ' ' + item.evidence + ' ' + item.entities.join(' ')).toLowerCase().includes(query.trim().toLowerCase())
  }).sort((a, b) => tab === 'timeline' ? dateOf(b).localeCompare(dateOf(a)) || b.at - a.at :
    Number(!!b.pinned) - Number(!!a.pinned) || b.at - a.at)

  const update = (id: string, transform: (memory: Memory) => Memory) => edit(current => ({
    ...current, memories: current.memories.map(item => item.id === id ? transform(item) : item),
  }))

  async function forget(memory: Memory) {
    if (await edit(current => ({
      ...current, memories: current.memories.filter(item => item.id !== memory.id),
      threads: current.threads.map(chat => ({ ...chat, summary: undefined, lines: chat.lines.map(line =>
        line.recalled ? { ...line, recalled: line.recalled.map(item => item.id === memory.id ? { ...item, text: '' } : item) } : line) })),
    }))) setDeleting(undefined)
  }

  return <Modal open title={tx('记忆库', 'Memory library')} closeLabel={tx('关闭', 'Close')} onClose={onClose}
    className={css.dialog} contentClassName={css.dialogContent} rootClassName={css.dialogLayer}>
    <div className={css.library}>
      <nav className={css.modelActions} aria-label={tx('记忆库视图', 'Memory library views')}>
        {Object.entries(tabs).map(([key, label]) => <Button key={key} size="sm" aria-pressed={tab === key}
          variant={tab === key ? 'primary' : 'outline'} onClick={() => { setEditing(undefined); setDeleting(undefined); setTab(key as keyof typeof tabs) }}>{tx(label[0], label[1])}</Button>)}
      </nav>
      {tab === 'settings' ? <PolicyForm disabled={busy} value={policy} save={next => edit(current => ({
        ...current, memoryPolicy: next, memories: next.shared ? current.memories : current.memories.map(item =>
          item.threadId ? item : { ...item, threadId: thread.id }),
      }))} /> : <>
        {tab === 'library' && <>
          <div className={css.filters}>
            <label>{tx('状态', 'Status')} <select value={state} onChange={e => setState(e.target.value as typeof state)}>
              <option value="all">{tx('全部状态', 'All statuses')}</option>
              {Object.entries(states).map(([key, label]) => <option key={key} value={key}>{tx(label[0], label[1])} · {scoped.filter(item => stateOf(item) === key).length}</option>)}
            </select></label>
            <label>{tx('分类', 'Category')} <select value={category} onChange={e => setCategory(e.target.value as typeof category)}>
              <option value="all">{tx('全部分类', 'All categories')}</option>
              {memoryCategories.map(kind => <option value={kind} key={kind}>{tx(...labels[kind])}</option>)}
            </select></label>
            <input type="search" aria-label={tx('搜索记忆', 'Search memories')} placeholder={tx('搜索记忆', 'Search memories')} value={query} onChange={e => setQuery(e.target.value)} />
          </div>
          {(organizing || outstanding > 0) && <div className={css.libraryAction}>
            {organizing ? <Button size="sm" variant="outline" onClick={stop}>{tx('停止整理', 'Stop organizing')}</Button> :
              <Button size="sm" variant="outline" disabled={busy || !outstanding} onClick={organize}>{tx('整理当前对话', 'Organize this chat')}</Button>}
            <small>{tx(`${outstanding} 条消息待整理`, `${outstanding} messages pending`)}</small>
          </div>}
          {status && <span role="status">{status}</span>}
        </>}
        {!list.length && <p>{tx('没有符合条件的记忆。', 'No matching memories.')}</p>}
        <ul className={css.memories}>{list.map(memory => <li key={memory.id}>
          {editing?.id === memory.id ? <form className={css.form} onSubmit={async event => {
            event.preventDefault()
            if (!editing.text.trim() || editing.date && !validMemoryDate(editing.date)) return
            if (await update(memory.id, item => ({ ...item, text: editing.text.trim(), category: categoryOf(editing), date: editing.date || undefined,
              key: categoryOf(editing) === categoryOf(item) ? item.key : undefined }))) setEditing(undefined)
          }}>
            <label>{tx('记忆内容', 'Memory text')} <textarea rows={3} maxLength={500} required value={editing.text} onChange={e => setEditing({ ...editing, text: e.target.value })} /></label>
            <label>{tx('分类', 'Category')} <select value={categoryOf(editing)} onChange={e => setEditing({ ...editing, category: e.target.value as MemoryCategory })}>
              {memoryCategories.map(kind => <option value={kind} key={kind}>{tx(...labels[kind])}</option>)}
            </select></label>
            <label>{tx('日期', 'Date')} <input type="date" value={editing.date ?? ''} onChange={e => setEditing({ ...editing, date: e.target.value })} /></label>
            <div className={css.modelActions}><Button size="sm" disabled={busy} type="submit">{tx('保存', 'Save')}</Button>
              <Button size="sm" variant="outline" onClick={() => setEditing(undefined)}>{tx('取消', 'Cancel')}</Button></div>
          </form> : <>
            <strong>{memory.text}</strong>
            <small>{[tx(...labels[categoryOf(memory)]), (tab !== 'library' || state === 'all') && stateOf(memory) !== 'active' && tx(states[stateOf(memory)][0], states[stateOf(memory)][1]),
              memory.pinned && tx('已置顶', 'Pinned'), memory.locked && tx('已锁定', 'Locked'),
              tab === 'timeline' && (memory.date || tx('提及于 ', 'Mentioned ') + dateOf(memory))].filter(Boolean).join(' · ')}</small>
            <details>
              <summary>{tx('查看原文与管理', 'Source and actions')}</summary>
              <p>{memory.evidence}</p>
              {!!memory.entities.length && <small>{memory.entities.join(' · ')}</small>}
              {tab !== 'timeline' && <p>{memory.date || tx('提及于 ', 'Mentioned ') + dateOf(memory)}</p>}
              <p>{tx('重要度', 'Importance')} {Math.round((memory.importance ?? 0.7) * 100)}% · {tx(`召回 ${memory.accesses ?? 0} 次`, `Recalled ${memory.accesses ?? 0} times`)}</p>
              {deleting?.id === memory.id ? <div className={css.modelActions}>
                <span>{tx('删除这条记忆？会清除历史引用中的内容和已有的对话摘要。', 'Delete this memory? Text in its historical references and existing chat summaries will be cleared.')}</span>
                <Button size="sm" disabled={busy} onClick={() => void forget(memory)}>{tx('确认删除', 'Confirm deletion')}</Button>
                <Button size="sm" variant="outline" onClick={() => setDeleting(undefined)}>{tx('取消', 'Cancel')}</Button>
              </div> : <div className={css.modelActions}>
                {!memory.supersededBy && <>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void update(memory.id, item =>
                    ({ ...item, pinned: !item.pinned, cold: false }))}>{memory.pinned ? tx('取消置顶', 'Unpin') : tx('置顶', 'Pin')}</Button>
                  <Button size="sm" variant="outline" disabled={busy || !!memory.pinned} onClick={() => void update(memory.id, item =>
                    ({ ...item, cold: !item.cold, importance: item.cold ? 0.7 : item.importance }))}>{memory.cold ? tx('恢复活跃', 'Restore to active') : tx('冷藏', 'Move to cold')}</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void update(memory.id, item =>
                    ({ ...item, locked: !item.locked }))}>{memory.locked ? tx('解锁', 'Unlock') : tx('锁定', 'Lock')}</Button>
                </>}
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(memory)}>{tx('编辑', 'Edit')}</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setDeleting(memory)}>{tx('删除', 'Delete')}</Button>
              </div>}
            </details>
          </>}
        </li>)}</ul>
      </>}
      {thread.summary && tab === 'library' && <details className={css.librarySummary}>
        <summary>{tx('查看当前对话摘要', 'View current chat summary')}</summary>
        <p>{thread.summary}</p>
      </details>}
    </div>
  </Modal>
}

const numberLabels: Record<keyof typeof memoryRanges, [string, string]> = {
  interval: ['整理间隔（消息数）', 'Organization interval (messages)'], similarity: ['向量相似度门槛', 'Vector similarity threshold'],
  limit: ['每轮召回上限', 'Retrieval limit'], capacity: ['记忆库容量', 'Library capacity'],
  hotBudget: ['活跃记忆预算（估算 token）', 'Active memory budget (estimated tokens)'],
  decay: ['每次整理衰减值', 'Decay per organization'], coldThreshold: ['自动转冷藏门槛', 'Cold storage threshold'],
}

function PolicyForm({ disabled, value, save }: { disabled: boolean; value: MemoryPolicy; save: (value: MemoryPolicy) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value)
  const [status, setStatus] = useState('')
  return <form className={css.form} onChange={() => setStatus('')} onSubmit={async event => {
    event.preventDefault()
    setStatus(await save(draft) ? tx('记忆策略已保存。', 'Memory policy saved.') : tx('保存失败。', 'Could not save.'))
  }}>
    <label>{tx('整理方式', 'Organization mode')} <select value={draft.mode} onChange={e => setDraft({ ...draft, mode: e.target.value as MemoryPolicy['mode'] })}>
      <option value="auto">{tx('回复后自动整理', 'Automatic after reply')}</option>
      <option value="ask">{tx('达到间隔后询问', 'Ask when interval is reached')}</option>
      <option value="manual">{tx('手动整理', 'Manual')}</option>
    </select></label>
    <label>{tx('记忆范围', 'Memory scope')} <select value={String(draft.shared)} onChange={e => setDraft({ ...draft, shared: e.target.value === 'true' })}>
      <option value="true">{tx('此角色的对话共享', 'Shared across this character’s chats')}</option>
      <option value="false">{tx('仅当前对话', 'Only the current chat')}</option>
    </select></label>
    <label>{tx('召回方式', 'Retrieval strategy')} <select value={draft.retrieval} onChange={e => setDraft({ ...draft, retrieval: e.target.value as MemoryPolicy['retrieval'] })}>
      <option value="smart">{tx('智能检索', 'Smart retrieval')}</option>
      <option value="cosine">{tx('向量检索', 'Vector retrieval')}</option>
    </select></label>
    {draft.retrieval === 'cosine' && <small>{tx('向量检索需要下载陪伴配置中的 Embedding 模型。模型不可用时仍可召回置顶和日期匹配的记忆。', 'Vector retrieval needs the Embedding model in Companion settings. Pinned and date-matched memories can still be retrieved without it.')}</small>}
    <details className={css.librarySummary}>
      <summary>{tx('置顶、锁定和冷藏有什么区别？', 'Pinning, locking and cold storage')}</summary>
      <p>{tx('置顶会优先召回，免于自动冷藏和清理。锁定可防止自动替换。冷藏会降低召回优先级。', 'Pinned entries are prioritized and exempt from automatic cooling and eviction. Locking prevents automatic replacement. Cold entries are deprioritized.')}</p>
    </details>
    <div className={css.policyFields}>
      {Object.entries(memoryRanges).map(([key, [min, max]]) => <label key={key}>{tx(numberLabels[key][0], numberLabels[key][1])}
        <input type="number" required min={min} max={max} step={max === 1 ? 0.01 : 1}
          value={Number.isFinite(draft[key]) ? draft[key] : ''} onChange={e => setDraft({ ...draft, [key]: e.target.valueAsNumber })} />
      </label>)}
    </div>
    <Button variant="primary" type="submit" disabled={disabled}>{tx('保存记忆策略', 'Save memory policy')}</Button>
    {status && <span role="status">{status}</span>}
  </form>
}
