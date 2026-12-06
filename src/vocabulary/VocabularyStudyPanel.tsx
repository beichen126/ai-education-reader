import { useEffect, useMemo, useState } from 'react'
import { Button } from '../dsh/primitives/Button'
import { tx } from '../engine/locale'
import { newStableId } from '../engine/types'
import { downloadJson } from '../export/download'
import { readAloud, stopReadAloud, useReadAloud } from '../speech/read-aloud'
import { loadVocabularyStudy, makeStudyExport, newRound, normalizeWord, readStudyExport, updateVocabularyStudy, type StudyBatch, type StudyRound, type VocabularyStudy } from './study-data'
import css from './vocabulary-study.module.css'
import '../genui/vocabulary.module.css'

const catalogLabels = {
  gaokao: ['高考英语', 'Gaokao'], cet4: ['四级', 'CET-4'], cet6: ['六级', 'CET-6'],
  postgrad: ['考研英语', 'Postgraduate English'], ielts: ['雅思', 'IELTS'], gre: ['GRE', 'GRE'], toefl: ['托福', 'TOEFL'],
} as const
type Catalog = Partial<Record<keyof typeof catalogLabels, string[]>>
type Entry = [phonetic: string, meaning: string]
const dictionary = new Map<string, Promise<Record<string, Entry>>>()
async function loadAsset<T>(name: string): Promise<T> {
  const response = await fetch(import.meta.env.BASE_URL + 'vocabulary/' + name + '.json')
  if (!response.ok) throw new Error('Vocabulary data unavailable')
  return response.json()
}
function readEntry(term: string): Promise<Entry | undefined> {
  const initial = term[0]
  if (!initial || !/^[a-z]$/.test(initial)) return Promise.resolve(undefined)
  let entries = dictionary.get(initial)
  if (!entries) {
    entries = loadAsset<Record<string, Entry>>(initial).catch(error => { dictionary.delete(initial); throw error })
    dictionary.set(initial, entries)
  }
  return entries.then(rows => Object.hasOwn(rows, term) ? rows[term] : undefined)
}

function WordDetails({ word }: { word: string }) {
  const [detail, setDetail] = useState<{ word: string; entry?: Entry; error?: boolean }>()
  const speech = useReadAloud()
  const owner = 'vocabulary-study:' + word
  const playing = speech.owner === owner && (speech.status === 'loading' || speech.status === 'speaking')
  useEffect(() => {
    let cancelled = false
    void readEntry(normalizeWord(word)).then(entry => {
      if (!cancelled) setDetail({ word, entry })
    }, () => { if (!cancelled) setDetail({ word, error: true }) })
    return () => { cancelled = true; stopReadAloud(owner) }
  }, [word, owner])
  const current = detail?.word === word ? detail : undefined
  return <>
    <div className={css.wordHeading}><strong lang="en">{word}</strong>
      <Button size="sm" variant="outline" onClick={() => playing ? stopReadAloud(owner) : readAloud(word, owner, { repeats: 1, loop: false, inline: true })}>
        {playing ? tx('停止朗读', 'Stop reading') : tx('朗读', 'Read aloud')}
      </Button>
    </div>
    {current?.entry?.[0] && <div className={css.phonetic}>/{current.entry[0]}/</div>}
    <div className={css.meaning}>{current?.entry?.[1] || (current?.error
      ? tx('词典读取失败。', 'Dictionary could not be loaded.')
      : current ? tx('离线词典未收录释义。', 'No offline definition.') : tx('正在查词…', 'Looking up…'))}</div>
    {speech.owner === owner && <small role="status">{speech.error || (speech.status === 'loading' ? tx('正在准备音频…', 'Preparing audio…') : speech.status === 'speaking' ? tx('朗读中', 'Playing') : '')}</small>}
  </>
}

const PAGE_SIZE = 20

export function VocabularyStudyPanel() {
  const [study, setStudy] = useState<VocabularyStudy>()
  const [catalog, setCatalog] = useState<Catalog>({})
  const [include, setInclude] = useState<keyof Catalog | 'custom'>('postgrad')
  const [excluded, setExcluded] = useState<Array<keyof Catalog>>([])
  const [custom, setCustom] = useState('')
  const [setup, setSetup] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const batch = study?.batches.find(item => item.id === study.activeBatchId)
  const keys = Object.keys(catalog) as (keyof Catalog)[]
  const label = (key: keyof Catalog) => tx(catalogLabels[key][0], catalogLabels[key][1])
  useEffect(() => {
    let cancelled = false
    void loadVocabularyStudy().then(value => { if (!cancelled) setStudy(value) },
      () => { if (!cancelled) setStatus(tx('背词进度读取失败。', 'Could not load study progress.')) })
    void loadAsset<Catalog>('lists').then(value => { if (!cancelled) setCatalog(value) },
      () => { if (!cancelled) setInclude('custom') })
    return () => { cancelled = true }
  }, [])
  const words = useMemo(() => {
    const removed = new Set(excluded.flatMap(key => catalog[key] ?? []))
    const input = include === 'custom' ? custom.split(/[\n,，;；]+/) : catalog[include] ?? []
    return [...new Set(input.map(normalizeWord).filter(word => word && word.length <= 160 && !removed.has(word)))]
  }, [catalog, include, excluded, custom])

  async function commit(change: (current: VocabularyStudy) => VocabularyStudy) {
    if (busy) return false
    setBusy(true); setStatus('')
    try { setStudy(await updateVocabularyStudy(change)); return true }
    catch (error) { setStatus(error instanceof Error ? error.message : tx('保存失败。', 'Could not save changes.')); return false }
    finally { setBusy(false) }
  }
  function editRound(change: (round: StudyRound, batch: StudyBatch) => void) {
    if (!batch) return
    const roundCount = batch.rounds.length
    void commit(current => ({
      ...current, batches: current.batches.map(item => {
        if (item.id !== batch.id || item.rounds.length !== roundCount) return item
        change(item.rounds.at(-1)!, item)
        return item
      }),
    }))
  }
  async function createBatch() {
    if (!words.length) return
    const shuffled = words.slice()
    for (let index = shuffled.length - 1; index > 0; index--) {
      const other = Math.floor(Math.random() * (index + 1))
      ;[shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]]
    }
    const name = include === 'custom' ? tx('自定义词表', 'Custom word list') : label(include)
    const newBatch: StudyBatch = { schema: 1, id: newStableId(), name, created: Date.now(), words: shuffled.map(word => ({word})), rounds: [newRound()] }
    if (await commit(current => ({ activeBatchId: newBatch.id, batches: [newBatch, ...current.batches] }))) setSetup(false)
  }
  async function importData(file: File) {
    try {
      if (file.size > 32 * 1024 * 1024) throw new Error(tx('背词文件超过 32 MB。', 'Study file exceeds 32 MB.'))
      const incoming = readStudyExport(JSON.parse(await file.text()))
      let count = 0
      if (await commit(current => {
        const oldIds = new Set(current.batches.map(item => item.id))
        const added = incoming.batches.filter(item => !oldIds.has(item.id))
        count = added.length
        return { activeBatchId: added.find(item => item.id === incoming.activeBatchId)?.id ?? added[0]?.id ?? current.activeBatchId, batches: [...added, ...current.batches] }
      })) {
        setSetup(false)
        setStatus(tx(`已导入 ${count} 个批次。已有批次保留本地进度。`, `Imported ${count} batches. Existing progress was kept.`))
      }
    } catch (error) { setStatus(error instanceof Error ? error.message : tx('导入失败。', 'Import failed.')) }
  }

  const round = batch?.rounds.at(-1)
  const screened = Object.keys(round?.screened ?? {}).length
  const selected = Object.values(round?.screened ?? {}).filter(value => value === 'learn').length
  const learned = Object.keys(round?.learned ?? {}).length
  const total = batch?.words.length ?? 0
  const index = round?.screenIndex ?? batch?.words.findIndex((_, i) => !round?.screened[i]) ?? 0
  const screenIndex = Math.max(0, Math.min(total - 1, index))
  const view = round?.view ?? 'screen'
  const rows = view === 'screen' ? [] : (batch?.words ?? []).map(({word}, i) => ({word, i})).filter(({i}) => view === 'all' || round?.screened[i] === 'learn')
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const page = view === 'screen' ? 0 : Math.min(pages - 1, round?.pages[view] ?? 0)
  function decide(decision: 'know' | 'learn') {
    editRound((stage, owner) => {
      if (stage.started || Math.max(0, stage.screenIndex ?? owner.words.findIndex((_, i) => !stage.screened[i])) !== screenIndex) return
      stage.screened[screenIndex] = decision
      const next = owner.words.findIndex((_, i) => i > screenIndex && !stage.screened[i])
      const first = owner.words.findIndex((_, i) => !stage.screened[i])
      stage.screenIndex = next >= 0 ? next : first >= 0 ? first : screenIndex
    })
  }

  return <main className={css.panel} aria-label={tx('背词', 'Vocabulary')} data-testid="vocabulary-study">
    <header className={css.group}>
      <h1>{tx('背词', 'Vocabulary')}</h1>
      <div className={css.actions}>
        <Button variant="primary" onClick={() => setSetup(!setup)} disabled={!study || busy}>{tx('新建批次', 'New batch')}</Button>
        <label className={css.importLabel}>{tx('导入背词数据', 'Import study data')}
          <input type="file" accept=".json,application/json" aria-label={tx('导入背词数据', 'Import study data')} disabled={!study || busy} onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void importData(file)
          }} />
        </label>
        <Button variant="outline" disabled={!study || busy} onClick={() => study && downloadJson('vocab-study.json', makeStudyExport(study))}>{tx('导出背词数据', 'Export study data')}</Button>
      </div>
      {status && <p role="status">{status}</p>}
      {batch && <div className={css.actions}><label>{tx('继续批次', 'Resume batch')} <select value={batch.id} disabled={busy} onChange={event => {
        const id = event.target.value
        void commit(current => ({ ...current, activeBatchId: id })).then(ok => { if (ok) setSetup(false) })
      }}>{study?.batches.map(item => <option key={item.id} value={item.id}>{item.name} · {item.words.length}</option>)}</select></label>
        <Button variant="outline" disabled={busy} onClick={() => {
          if (!window.confirm(tx('删除这个批次及其全部轮次？', 'Delete this batch and all of its rounds?'))) return
          void commit(current => {
            const batches = current.batches.filter(item => item.id !== batch.id)
            return { batches, activeBatchId: batches[0]?.id ?? null }
          })
        }}>{tx('删除批次', 'Delete batch')}</Button>
      </div>}
    </header>
    {study && (setup || !batch) && <section className={css.group}>
      <h2>{tx('划定词汇范围', 'Choose words')}</h2>
      <label>{tx('主词表', 'Main word list')} <select value={include} onChange={event => setInclude(event.target.value as typeof include)}>
        {keys.map(key => <option key={key} value={key}>{label(key)}</option>)}<option value="custom">{tx('自定义', 'Custom')}</option>
      </select></label>
      {include === 'custom' && <textarea aria-label={tx('自定义单词', 'Custom words')} placeholder={tx('每行一个单词或短语', 'One word or phrase per line')} value={custom} onChange={event => setCustom(event.target.value)} />}
      {keys.length > 0 && <details><summary>{tx('扣除词表', 'Exclude lists')} · {excluded.length}</summary>
        <div className={css.actions}>{keys.map(key => <label key={key}><input type="checkbox" checked={excluded.includes(key)} onChange={event => setExcluded(current => event.target.checked ? [...current, key] : current.filter(item => item !== key))} /> {label(key)}</label>)}</div>
      </details>}
      <div className={css.actions}><Button variant="primary" disabled={busy || !words.length} onClick={() => void createBatch()}>{tx('打乱顺序并开始筛选', 'Shuffle and start screening')}</Button> <span>{tx(`${words.length} 个词`, `${words.length} words`)}</span></div>
    </section>}
    {!setup && batch && round && <section className={css.group}>
      <h2>{batch.name}</h2>
      <p aria-live="polite">{tx(`第 ${batch.rounds.length} 轮 · 已筛 ${screened}/${total} · 选背 ${selected} · 已背 ${learned}/${selected}`, `Round ${batch.rounds.length} · Screened ${screened}/${total} · Selected ${selected} · Learned ${learned}/${selected}`)}</p>
      <div className={css.actions}>{(['screen', 'learn', 'all'] as const).map((item, i) =>
        <Button key={item} variant="outline" disabled={busy || (item === 'learn' && !round.started)} aria-pressed={view === item} onClick={() => editRound(stage => { stage.view = item })}>
          {[tx('筛选', 'Screen'), tx('背诵', 'Study'), tx('整批词表', 'All words')][i]}
        </Button>)}</div>
      {view === 'screen' ? <article className={css.word}>
        <p>{screenIndex + 1} / {total}</p>
        <WordDetails word={batch.words[screenIndex].word} />
        <div className={css.actions}>
          <Button variant="outline" disabled={busy || screenIndex === 0} onClick={() => editRound(stage => { stage.screenIndex = screenIndex - 1 })}>{tx('上一词', 'Previous word')}</Button>
          <Button variant="outline" disabled={busy || round.started} aria-pressed={round.screened[screenIndex] === 'know'} onClick={() => decide('know')}>{tx('认识', 'Known')}</Button>
          <Button variant="primary" disabled={busy || round.started} aria-pressed={round.screened[screenIndex] === 'learn'} onClick={() => decide('learn')}>{tx('加入背诵', 'Add to study')}</Button>
          <Button variant="outline" disabled={busy || screenIndex + 1 >= total} onClick={() => editRound(stage => { stage.screenIndex = screenIndex + 1 })}>{tx('下一词', 'Next word')}</Button>
        </div>
      </article> : <>
        {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(({word, i}) => <article className={css.word} key={i}>
          <WordDetails word={word} />
          {batch.rounds.some(stage => stage.learned[i]) && <div>{tx('背过轮次', 'Learned in rounds')} · {batch.rounds.flatMap((stage, j) => stage.learned[i] ? [j + 1] : []).join(', ')}</div>}
          {view === 'learn' && !round.complete && <Button size="sm" variant="outline" disabled={busy} aria-pressed={!!round.learned[i]} onClick={() => editRound(stage => {
            if (stage.complete || stage.screened[i] !== 'learn') return
            if (stage.learned[i]) delete stage.learned[i]
            else stage.learned[i] = true
          })}>{round.learned[i] ? tx('已背 · 撤销', 'Learned · Undo') : tx('标为已背', 'Mark learned')}</Button>}
        </article>)}
        {rows.length === 0 && <p>{tx('本轮没有选背的词。', 'No words selected this round.')}</p>}
        {pages > 1 && <div className={css.actions}>
          <Button variant="outline" disabled={busy || page === 0} onClick={() => editRound(stage => { stage.pages[view] = page - 1 })}>{tx('上一页', 'Previous page')}</Button>
          <span>{page + 1} / {pages}</span>
          <Button variant="outline" disabled={busy || page + 1 === pages} onClick={() => editRound(stage => { stage.pages[view] = page + 1 })}>{tx('下一页', 'Next page')}</Button>
        </div>}
      </>}
      <div className={css.actions}>
        {!round.started && screened === total && <Button variant="primary" disabled={busy} onClick={() => editRound(stage => { stage.started = true; stage.view = 'learn' })}>{tx('开始本轮背诵', 'Start this round')}</Button>}
        {round.started && !round.complete && learned === selected && <Button variant="primary" disabled={busy} onClick={() => editRound(stage => { stage.complete = true; stage.view = 'all' })}>{tx('完成本轮', 'Finish round')}</Button>}
        {round.complete && <Button variant="primary" disabled={busy} onClick={() => editRound((stage, item) => { if (stage.complete) item.rounds.push(newRound()) })}>{tx('开始下一轮筛选', 'Start next round')}</Button>}
      </div>
    </section>}
  </main>
}
