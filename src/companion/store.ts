import { idbUpdateOrInsert } from '../storage/idb'
import { getSetting } from '../storage/storage'

export const COMPANION_KEY = 'companionWorkspace'
export const tones = ['neutral', 'joy', 'sadness', 'anger', 'fear', 'surprise', 'disgust'] as const
export type Tone = typeof tones[number]
export type Mood = { tone: Tone; strength: number; at: number }
export const memoryCategories = ['relationship', 'preference', 'profile', 'habit', 'encounter', 'boundary', 'event', 'plan', 'instruction'] as const
export type MemoryCategory = typeof memoryCategories[number]
export type MemoryReference = { id: string; text: string }
export type Memory = MemoryReference & {
  key?: string; evidence: string; entities: string[]; at: number; category?: MemoryCategory; date?: string
  threadId?: string; sourceId?: string; supersededBy?: string; pinned?: boolean; cold?: boolean; locked?: boolean
  importance?: number; accesses?: number; lastAccess?: number
}
export type Line = { id: string; role: 'user' | 'assistant'; text: string; at?: number; images?: string[]; recalled?: MemoryReference[]; summaryUsed?: boolean }
export type Thread = { id: string; lines: Line[]; summary?: string; memoryCursor?: number }
export const memoryModes = ['auto', 'ask', 'manual'] as const
export type MemoryPolicy = {
  mode: typeof memoryModes[number]; interval: number; shared: boolean; retrieval: 'smart' | 'cosine'
  similarity: number; limit: number; capacity: number; hotBudget: number; decay: number; coldThreshold: number
}
export const memoryDefaults: MemoryPolicy = {
  mode: 'auto', interval: 20, shared: true, retrieval: 'smart', similarity: 0.86, limit: 4,
  capacity: 200, hotBudget: 2000, decay: 0.08, coldThreshold: 0.3,
}
export const memoryRanges = {
  interval: [2, 100], similarity: [0, 1], limit: [1, 12], capacity: [10, 200],
  hotBudget: [100, 20000], decay: [0, 1], coldThreshold: [0, 1],
} as const
export type Character = { id: string; name: string; persona: string; memories: Memory[]; mood?: Mood; threads: Thread[]; activeThread: string; memoryPolicy?: MemoryPolicy }
export type Companion = { activeId: string; replyProfile: string; analysisProfile: string; characters: Character[] }
const empty: Companion = { activeId: '', replyProfile: '', analysisProfile: '', characters: [] }

export async function loadCompanion(): Promise<Companion> {
  const saved = await getSetting(COMPANION_KEY)
  return saved === undefined ? empty : parseCompanion(saved)
}

export function companionImageIds(workspace: Companion | undefined): string[] {
  return workspace?.characters.flatMap(character => character.threads.flatMap(thread => thread.lines.flatMap(line => line.images ?? []))) ?? []
}

export function validMemoryDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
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
      if (memory.category !== undefined && !memoryCategories.includes(memory.category as MemoryCategory) ||
          memory.date !== undefined && !validMemoryDate(memory.date) ||
          ['threadId', 'sourceId', 'supersededBy'].some(key => memory[key] !== undefined && !str(memory[key], 200)) ||
          ['pinned', 'cold', 'locked'].some(key => memory[key] !== undefined && typeof memory[key] !== 'boolean') ||
          memory.importance !== undefined && !inRange(memory.importance, 0, 1) ||
          memory.accesses !== undefined && !inRange(memory.accesses, 0, Number.MAX_SAFE_INTEGER, true) ||
          memory.lastAccess !== undefined && !Number.isFinite(memory.lastAccess)) return invalid()
    }
    const policy = character.memoryPolicy
    if (policy !== undefined && (!record(policy) || !memoryModes.includes(policy.mode as MemoryPolicy['mode']) ||
        typeof policy.shared !== 'boolean' || (policy.retrieval !== 'smart' && policy.retrieval !== 'cosine') ||
        Object.entries(memoryRanges).some(([key, [min, max]]) => !inRange(policy[key], min, max, max > 1)))) return invalid()
    for (const thread of character.threads) {
      if (!record(thread) || !str(thread.id, 200) || !Array.isArray(thread.lines) || thread.lines.length > 4000) return invalid()
      if (thread.summary !== undefined && !str(thread.summary, 2000) ||
          thread.memoryCursor !== undefined && !inRange(thread.memoryCursor, 0, thread.lines.length, true)) return invalid()
      if (!thread.lines.every(line => record(line) && str(line.id, 200) && str(line.text, 40000) &&
          (line.role === 'user' || line.role === 'assistant') &&
          (line.at === undefined || Number.isFinite(line.at)) &&
          (line.images === undefined || line.role === 'user' && Array.isArray(line.images) && line.images.length <= 4 && line.images.every(id => str(id, 200))) &&
          (line.recalled === undefined || line.role === 'assistant' && Array.isArray(line.recalled) && line.recalled.length <= 12 &&
            line.recalled.every(ref => record(ref) && str(ref.id, 200) && str(ref.text, 500))) &&
          (line.summaryUsed === undefined || typeof line.summaryUsed === 'boolean')) || !unique(thread.lines, line => line.id)) return invalid()
    }
    if (!unique(character.memories, memory => memory.id) || !unique(character.threads, thread => thread.id) ||
        !character.threads.some(thread => thread.id === character.activeThread)) return invalid()
  }
  if (!unique(value.characters, character => character.id) || (value.characters.length && !value.characters.some(character => character.id === value.activeId))) return invalid()
  return value as Companion
}

function inRange(value: unknown, min: number, max: number, integer = false): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value))
}
