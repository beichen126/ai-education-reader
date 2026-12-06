import { idbGetAllKeys, idbPut } from '../storage/idb'
import { getSetting } from '../storage/storage'

export type ExplanationLine = { id: string; role: 'user' | 'assistant'; content: string }
const prefix = 'vocabulary-explanation:'

export async function listExplainedWords(): Promise<string[]> {
  const keys: IDBValidKey[] = await idbGetAllKeys('settings', IDBKeyRange.bound(prefix, 'vocabulary-explanation;', false, true))
  return keys.flatMap(key => typeof key === 'string' ? [key.slice(prefix.length)] : [])
}

export async function loadExplanation(word: string): Promise<ExplanationLine[]> {
  const value = await getSetting(prefix + word)
  if (!Array.isArray(value)) return []
  const lines = value.filter((line): line is ExplanationLine => line && typeof line.id === 'string' &&
    (line.role === 'user' || line.role === 'assistant') && typeof line.content === 'string')
  return lines.some(line => line.role === 'assistant') ? lines : []
}

export function saveExplanation(word: string, lines: ExplanationLine[]) {
  return idbPut('settings', { key: prefix + word, value: lines })
}
