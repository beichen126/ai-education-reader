import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Button, IconCheckOutline16, IconChevronLeftOutline14, IconChevronRightOutline14, Modal } from '../dsh/primitives'
import { tx } from '../engine/locale'
import { newStableId } from '../engine/types'
import { readAloud, stopReadAloud, useReadAloud } from '../speech/read-aloud'
import { useBackTarget } from '../engine/back-navigation'
import { useStudyPosition } from './use-study-position'
import { loadVocabularyStudy, newRound, normalizeWord, subscribeVocabularyStudy, updateVocabularyStudy, type StudyBatch, type StudyRound, type VocabularyStudy } from './study-data'
import { VocabularyExplanation } from './VocabularyExplanation'
import { listExplainedWords } from './explanation-store'
import { generateExplanations, openExplanation, retryExplanation, useExplanationStates } from './explanation-queue'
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
  const audioLabel = playing ? tx('停止朗读', 'Stop reading') : tx('朗读', 'Read aloud')
  return <>
    <div className={css.wordHeading}>
      <div>
        <strong lang="en">{word}</strong>
        {current?.entry?.[0] && <div className={css.phonetic}>/{current.entry[0]}/</div>}
      </div>
      <Button className={css.audio} aria-label={audioLabel} title={audioLabel} aria-pressed={playing}
        aria-busy={playing && speech.status === 'loading'} onClick={() => playing ? stopReadAloud(owner) : readAloud(word, owner, { repeats: 1, loop: false, inline: true })}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M11 4 5 9H2v6h3l6 5V4Z" />{playing ? <path d="M16 8v8m4-8v8"/> : <path d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>}
        </svg>
      </Button>
    </div>
    <div className={css.meaning} data-study-loading={current ? undefined : true}>{current?.entry?.[1] || (current?.error
      ? tx('词典读取失败。', 'Dictionary could not be loaded.')
      : current ? tx('离线词典未收录释义。', 'No offline definition.') : tx('正在查词…', 'Looking up…'))}</div>
    {speech.owner === owner && speech.error && <div role="status">{speech.error}</div>}
  </>
}

const PAGE_SIZE = 20
const roundAccents = ['#4f83dc', '#31a089', '#9a72ce', '#ba854e', '#c47598', '#54a1b5']

function learnedStyle(rounds: number[]): CSSProperties | undefined {
  if (!rounds.length) return undefined
  return {
    '--word-accent': roundAccents[(rounds.at(-1)! - 1) % roundAccents.length],
    '--word-tint': Math.min(13, 7 + rounds.length * 2) + '%',
  } as CSSProperties
}

export function VocabularyStudyPanel({ leading }: { leading: ReactNode }) {
  const [study, setStudy] = useState<VocabularyStudy>()
  const [catalog, setCatalog] = useState<Catalog>({})
  const [include, setInclude] = useState<keyof Catalog | 'custom'>('postgrad')
  const [excluded, setExcluded] = useState<Array<keyof Catalog>>([])
  const [custom, setCustom] = useState('')
  const [setup, setSetup] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const [pendingDelete, setPendingDelete] = useState<StudyBatch>()
  const batchMenu = useRef<HTMLDetailsElement>(null)
  const [batchMenuOpen, setBatchMenuOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [explanationWord, setExplanationWord] = useState<string>()
  const [explainedWords, setExplainedWords] = useState<Set<string>>()
  const batch = study?.batches.find(item => item.id === study.activeBatchId)
  function closeBatchMenu(restoreFocus = false) {
    const menu = batchMenu.current
    if (!menu) return
    menu.open = false
    if (restoreFocus) menu.querySelector('summary')?.focus()
  }
  useBackTarget(batchMenuOpen, () => closeBatchMenu(true), 20)
  useBackTarget(setup && !!batch, () => setSetup(false), 10)
  useEffect(() => {
    if (!batchMenuOpen) return
    const outside = (event: PointerEvent) => {
      if (!batchMenu.current?.contains(event.target as Node)) closeBatchMenu()
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [batchMenuOpen])
  const keys = Object.keys(catalog) as (keyof Catalog)[]
  const label = (key: keyof Catalog) => tx(catalogLabels[key][0], catalogLabels[key][1])
  useEffect(() => {
    let cancelled = false
    const unsubscribe = subscribeVocabularyStudy(setStudy)
    void loadVocabularyStudy().then(value => { if (!cancelled) setStudy(current => current ?? value) },
      () => { if (!cancelled) setStatus(tx('背词进度读取失败。', 'Could not load study progress.')) })
    void listExplainedWords().then(words => {
      if (!cancelled) setExplainedWords(new Set(words))
    }, () => { if (!cancelled) setExplainedWords(new Set()) })
    void loadAsset<Catalog>('lists').then(value => { if (!cancelled) setCatalog(value) },
      () => { if (!cancelled) setInclude('custom') })
    return () => { cancelled = true; unsubscribe() }
  }, [])
  const words = useMemo(() => {
    const removed = new Set(excluded.flatMap(key => catalog[key] ?? []))
    const input = include === 'custom' ? custom.split(/[\n,，;；]+/) : catalog[include] ?? []
    return [...new Set(input.map(normalizeWord).filter(word => word && word.length <= 160 && !removed.has(word)))]
  }, [catalog, include, excluded, custom])

  async function commit(change: (current: VocabularyStudy) => VocabularyStudy) {
    if (busy) return false
    setBusy(true); setStatus('')
    try { await updateVocabularyStudy(change); return true }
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
  async function deleteBatch(batchId: string) {
    if (await commit(current => {
      const batches = current.batches.filter(item => item.id !== batchId)
      return { batches, activeBatchId: current.activeBatchId === batchId ? batches[0]?.id ?? null : current.activeBatchId }
    })) {
      setPendingDelete(undefined)
      setSetup(false)
    }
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
  useStudyPosition(panel, setup ? undefined : batch?.id,
    [batch?.created, batch?.rounds.length, view, view === 'screen' ? screenIndex : page].join('/'))
  const learnedRounds = (wordIndex: number) => batch?.rounds.flatMap((stage, i) => stage.learned[wordIndex] ? [i + 1] : []) ?? []
  const screenRounds = view === 'screen' ? learnedRounds(screenIndex) : []
  const visibleRows = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const visibleWords = view === 'screen' ? (batch ? [batch.words[screenIndex].word] : []) : visibleRows.map(row => row.word)
  const explanationStates = useExplanationStates(visibleWords)
  const fresh = explainedWords ? visibleWords.filter(word => explanationStates.get(word) === '-' && !explainedWords.has(word)) : []
  const failures = visibleWords.filter(word => explanationStates.get(word) === 'e')
  const running = visibleWords.filter(word => explanationStates.get(word) === 'r').length
  const queued = visibleWords.filter(word => explanationStates.get(word) === 'q').length
  function showExplanation(word: string) {
    if (explanationStates.get(word) === 'e') retryExplanation(word)
    else openExplanation(word)
    setExplanationWord(word)
  }
  function explanationButton(word: string) {
    const state = explanationStates.get(word)
    const ready = state === 'd' || explainedWords?.has(word)
    return <Button className={css.explain} disabled={!explainedWords} onClick={() => showExplanation(word)}>
      {state === 'q' ? tx('等待讲解', 'Explanation queued') : state === 'r' ? tx('讲解生成中', 'Generating explanation')
        : state === 'e' ? tx('重试讲解', 'Retry explanation')
        : ready ? tx('查看讲解', 'View explanation') : tx('生成讲解', 'Generate explanation')}
    </Button>
  }
  function decide(decision: 'know' | 'learn') {
    editRound((stage, owner) => {
      if (stage.started || Math.max(0, stage.screenIndex ?? owner.words.findIndex((_, i) => !stage.screened[i])) !== screenIndex) return
      stage.screened[screenIndex] = decision
      const next = owner.words.findIndex((_, i) => i > screenIndex && !stage.screened[i])
      const first = owner.words.findIndex((_, i) => !stage.screened[i])
      stage.screenIndex = next >= 0 ? next : first >= 0 ? first : screenIndex
    })
  }

  return <main className={css.study} aria-label={tx('背词', 'Vocabulary')} data-testid="vocabulary-study">
    <header className={css.header}>
      <div className={css.toolbar}>
        {leading}
        {batch && !setup && <label>{tx('模式', 'Mode')} <select className={css.modePicker} value={view} disabled={busy} onChange={event => {
          const mode = event.target.value as StudyRound['view']
          editRound(stage => { stage.view = mode })
        }}>
          <option value="screen">{tx('筛选', 'Screen')}</option>
          <option value="learn">{tx('背诵', 'Study')}</option>
          <option value="all">{tx('整批词表', 'All words')}</option>
        </select></label>}
        {batch && <details ref={batchMenu} className={css.batchMenu} onToggle={event => setBatchMenuOpen(event.currentTarget.open)}
          onKeyDown={event => {
            if (event.key === 'Escape' && event.currentTarget.open) { event.preventDefault(); closeBatchMenu(true) }
          }}>
          <summary title={batch.name}>{tx('批次', 'Batch')}</summary>
          <div className={css.batchOptions}>
            {study?.batches.map(item => <button key={item.id} type="button" disabled={busy} aria-current={!setup && item.id === batch?.id ? 'true' : undefined}
              onClick={() => {
                closeBatchMenu(true)
                void commit(current => ({ ...current, activeBatchId: item.id })).then(ok => { if (ok) setSetup(false) })
              }}>{item.name}</button>)}
            {!setup && <button type="button" disabled={!study || busy} onClick={() => { closeBatchMenu(true); setSetup(true) }}>{tx('新建批次', 'New batch')}</button>}
            {batch && !setup && <button type="button" className={css.deleteBatch} disabled={busy} onClick={() => {
              closeBatchMenu(true)
              setPendingDelete(batch)
            }}>{tx('删除当前批次…', 'Delete current batch…')}</button>}
          </div>
        </details>}
        {setup && batch && <Button className={css.cancelSetup} disabled={busy} onClick={() => setSetup(false)}>{tx('取消', 'Cancel')}</Button>}
      </div>
      {!setup && batch && <p className={css.progress} aria-live="polite">
        <span>{tx(`第 ${batch.rounds.length} 轮`, `Round ${batch.rounds.length}`)}</span>
        <span>{tx(`已筛选 ${screened}/${total}`, `Screened ${screened}/${total}`)}</span>
        {selected > 0 && <span>{tx(`已背 ${learned}/${selected}`, `Learned ${learned}/${selected}`)}</span>}
      </p>}
    </header>
    <div className={css.panel} ref={panel} data-testid="study-list">
    {status && <p className={css.group} role="alert">{status}</p>}
    {study && (setup || !batch) && <section className={css.group + ' ' + css.setup}>
      <h2>{tx('新建批次', 'New batch')}</h2>
      <label>{tx('主词表', 'Main word list')} <select value={include} onChange={event => setInclude(event.target.value as typeof include)}>
        {keys.map(key => <option key={key} value={key}>{label(key)}</option>)}<option value="custom">{tx('自定义', 'Custom')}</option>
      </select></label>
      {include === 'custom' && <textarea aria-label={tx('自定义单词', 'Custom words')} placeholder={tx('每行一个单词或短语', 'One word or phrase per line')} value={custom} onChange={event => setCustom(event.target.value)} />}
      {keys.length > 0 && <details><summary>{tx('扣除词表', 'Exclude lists')}{excluded.length > 0 && ' · ' + excluded.length}</summary>
        <div className={css.actions}>{keys.map(key => <label key={key}><input type="checkbox" checked={excluded.includes(key)} onChange={event => setExcluded(current => event.target.checked ? [...current, key] : current.filter(item => item !== key))} /> {label(key)}</label>)}</div>
      </details>}
      <Button variant="primary" disabled={busy || !words.length} onClick={() => void createBatch()}>
        {tx('打乱顺序并开始筛选', 'Shuffle and start screening')}<span> · {tx(`${words.length} 词`, `${words.length} words`)}</span>
      </Button>
    </section>}
    {!setup && batch && round && <section className={css.group} data-study-loading={view !== 'screen' && !explainedWords ? true : undefined}>
      {view !== 'screen' && !!(fresh.length || failures.length || queued || running) && <div className={css.actions} data-testid="page-explanations">
        {!!fresh.length && <Button variant="outline" title={tx('生成本页尚无讲解的词', 'Generate explanations for new words on this page')}
          onClick={() => generateExplanations(fresh)}>{tx('一键讲解', 'Explain this page')}<span className={css.count}>{tx(`本页新增 ${fresh.length} 词`, `${fresh.length} new`)}</span></Button>}
        {!!failures.length && <Button variant="outline" onClick={() => failures.forEach(retryExplanation)}>
          {tx(`重试失败项（${failures.length}）`, `Retry failed (${failures.length})`)}
        </Button>}
        {!!(queued || running) && <span role="status">{tx(`生成中 ${running}`, `Generating ${running}`)}{queued > 0 && tx(` · 等待 ${queued}`, ` · Queued ${queued}`)}</span>}
      </div>}
      {view === 'learn' && !round.started && screened < total && <p>{tx('完成筛选后即可开始本轮背诵。', 'Finish screening to start this round.')}</p>}
      {view === 'screen' ? <article className={css.word + ' ' + css.screenWord} data-word-index={screenIndex} data-learned={screenRounds.length > 0 || undefined} style={learnedStyle(screenRounds)}>
        <WordDetails word={batch.words[screenIndex].word} />
        <div className={css.wordActions}>
          {explanationButton(batch.words[screenIndex].word)}
          <LearnedRounds rounds={screenRounds} />
        </div>
      </article> : <>
        {visibleRows.map(({word, i}) => {
          const rounds = learnedRounds(i)
          return <article className={css.word} key={i} data-word-index={i} data-learned={rounds.length > 0 || undefined} style={learnedStyle(rounds)}>
            <WordDetails word={word} />
            <div className={css.wordActions}>
              {explanationButton(word)}
              {view === 'learn' && round.started && !round.complete
                ? <Button className={css.mark} variant="outline" disabled={busy} aria-pressed={!!round.learned[i]}
                    title={rounds.length ? tx('背过轮次', 'Learned in rounds') + ' · ' + rounds.join(', ') : undefined}
                    onClick={() => editRound(stage => {
                      if (stage.complete || stage.screened[i] !== 'learn') return
                      if (stage.learned[i]) delete stage.learned[i]
                      else stage.learned[i] = true
                    })}>{round.learned[i] ? <><IconCheckOutline16 />{tx('已背 · 撤销', 'Learned · Undo')}</> : tx('标为已背', 'Mark learned')}</Button>
                : <LearnedRounds rounds={rounds} />}
            </div>
          </article>
        })}
        {rows.length === 0 && (round.started || screened === total) && <p>{tx('本轮没有选背的词。', 'No words selected this round.')}</p>}
      </>}
      <div className={css.actions}>
        {!round.started && screened === total && <Button variant="primary" disabled={busy} onClick={() => editRound(stage => { stage.started = true; stage.view = 'learn' })}>{tx('开始本轮背诵', 'Start this round')}</Button>}
        {round.started && !round.complete && learned === selected && <Button variant="primary" disabled={busy} onClick={() => editRound(stage => { stage.complete = true; stage.view = 'all' })}>{tx('完成本轮', 'Finish round')}</Button>}
        {round.complete && <Button variant="primary" disabled={busy} onClick={() => editRound((stage, item) => { if (stage.complete) item.rounds.push(newRound()) })}>{tx('开始下一轮筛选', 'Start next round')}</Button>}
      </div>
    </section>}
    </div>
    {!setup && batch && round && (view === 'screen' || pages > 1) && <footer className={css.navigation}>
      {view === 'screen' && !round.started && <div className={css.decisions}>
        <Button variant="outline" disabled={busy} aria-pressed={round.screened[screenIndex] === 'know'} onClick={() => decide('know')}>{tx('认识', 'Known')}</Button>
        <Button variant="primary" disabled={busy} aria-pressed={round.screened[screenIndex] === 'learn'} onClick={() => decide('learn')}>{tx('加入背诵', 'Add to study')}</Button>
      </div>}
      <div className={css.pager}>
        <Button disabled={busy || (view === 'screen' ? screenIndex === 0 : page === 0)} onClick={() => editRound(stage => {
          if (view === 'screen') stage.screenIndex = screenIndex - 1
          else stage.pages[view] = page - 1
        })}><IconChevronLeftOutline14 />{view === 'screen' ? tx('上一词', 'Previous word') : tx('上一页', 'Previous page')}</Button>
        <span aria-live="polite">{view === 'screen' ? screenIndex + 1 : page + 1} / {view === 'screen' ? total : pages}</span>
        <Button disabled={busy || (view === 'screen' ? screenIndex + 1 >= total : page + 1 >= pages)} onClick={() => editRound(stage => {
          if (view === 'screen') stage.screenIndex = screenIndex + 1
          else stage.pages[view] = page + 1
        })}>{view === 'screen' ? tx('下一词', 'Next word') : tx('下一页', 'Next page')}<IconChevronRightOutline14 /></Button>
      </div>
    </footer>}
    {pendingDelete && <Modal open title={tx('删除批次', 'Delete batch')} closeLabel={tx('关闭', 'Close')} onClose={() => { if (!busy) setPendingDelete(undefined) }} footer={<>
      <Button variant="outline" disabled={busy} onClick={() => setPendingDelete(undefined)}>{tx('取消', 'Cancel')}</Button>
      <Button disabled={busy} onClick={() => void deleteBatch(pendingDelete.id)}>{tx('确认删除', 'Confirm deletion')}</Button>
    </>}>
      {tx(`删除「${pendingDelete.name}」及该批次的全部轮次和背词进度？`, `Delete “${pendingDelete.name}” and all of its rounds and progress?`)}
      {status && <p role="alert">{status}</p>}
    </Modal>}
    <VocabularyExplanation word={explanationWord} onClose={() => setExplanationWord(undefined)} />
  </main>
}

function LearnedRounds({ rounds }: { rounds: number[] }) {
  return rounds.length ? <div className={css.learnedRounds}>{tx('背过轮次', 'Learned in rounds')} · {rounds.join(', ')}</div> : null
}
