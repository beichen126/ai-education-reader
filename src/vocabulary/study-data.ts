import { idbUpdateOrInsert } from '../storage/idb'
import { getSetting } from '../storage/storage'
import { forgetStudyBatch } from '../engine/workspace-resume'

export type StudyWord = { word: string }
export type StudyRound = {
  screened: Record<number, 'know' | 'learn'>
  learned: Record<number, true>
  view: 'screen' | 'learn' | 'all'
  pages: Partial<Record<'learn' | 'all', number>>
  screenIndex?: number
  started?: boolean
  complete: boolean
}
export type StudyBatch = { schema: 1; id: string; name: string; created: number; words: StudyWord[]; rounds: StudyRound[] }
export type VocabularyStudy = { activeBatchId: string | null; batches: StudyBatch[] }

export const VOCABULARY_STUDY_KEY = 'vocabularyStudy'
const EXPORT_FORMAT = 'vocab-article-reader.personal-study'
const emptyStudy: VocabularyStudy = { activeBatchId: null, batches: [] }
const listeners = new Set<(study: VocabularyStudy) => void>()
export const newRound = (): StudyRound => ({ screened: {}, learned: {}, view: 'screen', pages: {}, complete: false })
export const normalizeWord = (word: string) => word.normalize('NFKC').trim().toLowerCase().replaceAll('’', "'")

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRound(value: unknown, wordCount: number): StudyRound {
  if (!object(value) || !object(value.screened) || !object(value.learned)) throw new Error('背词轮次格式无效。')
  const result = newRound()
  const validIndex = (index: string) => /^\d+$/.test(index) && String(Number(index)) === index && Number(index) < wordCount
  for (const [index, decision] of Object.entries(value.screened)) {
    if (!validIndex(index) || (decision !== 'know' && decision !== 'known' && decision !== 'learn')) throw new Error('选背记录无效。')
    result.screened[Number(index)] = decision === 'learn' ? 'learn' : 'know'
  }
  for (const [index, mark] of Object.entries(value.learned)) {
    if (!validIndex(index) || result.screened[Number(index)] !== 'learn' || mark !== true) throw new Error('已背记录无效。')
    result.learned[Number(index)] = true
  }
  result.complete = value.complete === true
  result.started = value.started === true || result.complete || Object.keys(result.learned).length > 0
  result.view = value.view === 'all' || value.view === 'learn' ? value.view : 'screen'
  if (typeof value.screenIndex === 'number' && validIndex(String(value.screenIndex))) result.screenIndex = value.screenIndex
  if (object(value.pages)) for (const key of ['learn', 'all'] as const) {
    const page = value.pages[key]
    if (typeof page === 'number' && Number.isSafeInteger(page) && page >= 0) result.pages[key] = page
  }
  if (result.screenIndex === undefined && object(value.pages) && typeof value.pages.screen === 'number' && Number.isSafeInteger(value.pages.screen) && value.pages.screen > 0) {
    const start = Math.min(value.pages.screen * 20, wordCount - 1)
    for (let index = start; index < wordCount; index++) {
      if (!result.screened[index]) { result.screenIndex = index; break }
    }
  }
  return result
}

export function parseVocabularyStudy(value: unknown): VocabularyStudy {
  if (!object(value) || !Array.isArray(value.batches) || value.batches.length > 1000) throw new Error('背词数据格式无效。')
  const ids = new Set<string>()
  const batches: StudyBatch[] = value.batches.map(batch => {
    if (!object(batch) || batch.schema !== 1 || typeof batch.id !== 'string' || !batch.id || batch.id.length > 200 || ids.has(batch.id) ||
        typeof batch.name !== 'string' || !batch.name.trim() || batch.name.length > 300 ||
        typeof batch.created !== 'number' || !Number.isFinite(batch.created) ||
        !Array.isArray(batch.words) || !batch.words.length || batch.words.length > 100000 ||
        !Array.isArray(batch.rounds) || !batch.rounds.length || batch.rounds.length > 1000) throw new Error('背词批次格式无效。')
    ids.add(batch.id)
    const words = batch.words.map(entry => {
      if (!object(entry) || typeof entry.word !== 'string' || !entry.word.trim() || entry.word.length > 160) throw new Error('词条格式无效。')
      return { word: entry.word }
    })
    return { schema: 1, id: batch.id, name: batch.name, created: batch.created, words, rounds: batch.rounds.map(round => parseRound(round, words.length)) }
  })
  const activeBatchId = typeof value.activeBatchId === 'string' && ids.has(value.activeBatchId) ? value.activeBatchId : batches[0]?.id ?? null
  return { activeBatchId, batches }
}

export function readStudyExport(value: unknown): VocabularyStudy {
  if (!object(value) || value.format !== EXPORT_FORMAT || value.version !== 1) throw new Error('请选择背词数据导出的 JSON 文件。')
  return parseVocabularyStudy(value)
}

export function makeStudyExport(study: VocabularyStudy) {
  return {
    format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), activeBatchId: study.activeBatchId,
    batches: study.batches.map(batch => {
      const selected = new Set<number>()
      const learned = new Set<number>()
      const rounds = batch.rounds.map(round => {
        const chosen = Object.keys(round.screened).map(Number).filter(index => round.screened[index] === 'learn')
        const completed = chosen.filter(index => round.learned[index])
        chosen.forEach(index => selected.add(index))
        completed.forEach(index => learned.add(index))
        return { ...round, selectedCount: chosen.length, learnedCount: completed.length }
      })
      return { ...batch, rounds, summary: { wordCount: batch.words.length, selectedCount: selected.size, learnedCount: learned.size } }
    }),
  }
}

export async function loadVocabularyStudy(): Promise<VocabularyStudy> {
  return await getSetting(VOCABULARY_STUDY_KEY) ?? emptyStudy
}

export async function updateVocabularyStudy(change: (study: VocabularyStudy) => VocabularyStudy): Promise<VocabularyStudy> {
  let previousId: string | null = null
  const row = await idbUpdateOrInsert('settings', VOCABULARY_STUDY_KEY, { key: VOCABULARY_STUDY_KEY, value: emptyStudy },
    current => {
      previousId = current.value.activeBatchId
      return { key: VOCABULARY_STUDY_KEY, value: change(current.value) }
    })
  // Invalidate a deleted page's pending scroll write before mounting the next batch.
  if (previousId && previousId !== row.value.activeBatchId && !row.value.batches.some(batch => batch.id === previousId)) {
    forgetStudyBatch(previousId)
  }
  listeners.forEach(listener => listener(row.value))
  return row.value
}

export function subscribeVocabularyStudy(listener: (study: VocabularyStudy) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export async function importVocabularyStudy(incoming: VocabularyStudy): Promise<number> {
  let count = 0
  await updateVocabularyStudy(current => {
    const oldIds = new Set(current.batches.map(item => item.id))
    const added = incoming.batches.filter(item => !oldIds.has(item.id))
    count = added.length
    return {
      activeBatchId: added.find(item => item.id === incoming.activeBatchId)?.id ?? added[0]?.id ?? current.activeBatchId,
      batches: [...added, ...current.batches],
    }
  })
  return count
}
