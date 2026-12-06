import { idbUpdateOrInsert } from '../storage/idb'
import { getSetting } from '../storage/storage'

export const COMPANION_KEY = 'companionWorkspace'
export const tones = ['neutral', 'joy', 'sadness', 'anger', 'fear', 'surprise', 'disgust'] as const
export type Tone = typeof tones[number]
export type Mood = { tone: Tone; strength: number; at: number }
export type Memory = { id: string; key?: string; text: string; evidence: string; entities: string[]; at: number }
export type Line = { id: string; role: 'user' | 'assistant'; text: string }
export type Thread = { id: string; lines: Line[] }
export type Character = { id: string; name: string; persona: string; memories: Memory[]; mood?: Mood; threads: Thread[]; activeThread: string }
export type Companion = { activeId: string; replyProfile: string; analysisProfile: string; characters: Character[] }
const empty: Companion = { activeId: '', replyProfile: '', analysisProfile: '', characters: [] }

export async function loadCompanion(): Promise<Companion> {
  const saved = await getSetting(COMPANION_KEY)
  return saved === undefined ? empty : parseCompanion(saved)
}

export async function updateCompanion(change: (workspace: Companion) => Companion): Promise<Companion> {
  const row = await idbUpdateOrInsert('settings', COMPANION_KEY, { key: COMPANION_KEY, value: empty },
    current => ({ key: COMPANION_KEY, value: change(current.value) }))
  return row.value
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function str(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
}
function unique<T>(items: T[], id: (item: T) => unknown): boolean {
  return new Set(items.map(id)).size === items.length
}

export function parseCompanion(value: unknown): Companion {
  const invalid = () => { throw new Error('陪伴数据格式无效。') }
  if (!record(value) || !str(value.activeId, 200) || !str(value.replyProfile, 200) || !str(value.analysisProfile, 200) ||
      !Array.isArray(value.characters) || value.characters.length > 100) return invalid()
  for (const character of value.characters) {
    if (!record(character) || !str(character.id, 200) || !str(character.name, 80) || !str(character.persona, 6000) ||
        !str(character.activeThread, 200) || !Array.isArray(character.memories) || character.memories.length > 200 ||
        !Array.isArray(character.threads) || character.threads.length > 100) return invalid()
    if (character.mood !== undefined && (!record(character.mood) || !tones.includes(character.mood.tone as Tone) ||
        typeof character.mood.strength !== 'number' || !Number.isFinite(character.mood.strength) || character.mood.strength < 0 || character.mood.strength > 1 ||
        !Number.isFinite(character.mood.at))) return invalid()
    for (const memory of character.memories) {
      if (!record(memory) || !str(memory.id, 200) || !str(memory.text, 500) || !str(memory.evidence, 500) ||
          (memory.key !== undefined && !str(memory.key, 80)) || !Number.isFinite(memory.at) || !Array.isArray(memory.entities) || memory.entities.length > 12 ||
          !memory.entities.every(entity => str(entity, 60))) return invalid()
    }
    for (const thread of character.threads) {
      if (!record(thread) || !str(thread.id, 200) || !Array.isArray(thread.lines) || thread.lines.length > 4000) return invalid()
      if (!thread.lines.every(line => record(line) && str(line.id, 200) && str(line.text, 40000) &&
          (line.role === 'user' || line.role === 'assistant')) || !unique(thread.lines, line => line.id)) return invalid()
    }
    if (!unique(character.memories, memory => memory.id) || !unique(character.threads, thread => thread.id) ||
        !character.threads.some(thread => thread.id === character.activeThread)) return invalid()
  }
  if (!unique(value.characters, character => character.id) || (value.characters.length && !value.characters.some(character => character.id === value.activeId))) return invalid()
  return value as Companion
}
