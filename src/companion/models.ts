import { modelAssets, modelCacheName, modelKinds, type ModelKind } from './model-assets'
import { inspectAsset, removeModelAssets, saveAsset, verifyStoredAsset } from './asset-storage'

export type ModelStatus = 'missing' | 'unchecked' | 'damaged' | 'ready'
async function readModelStatus(cache: Cache, kind: ModelKind): Promise<ModelStatus> {
  const files = await Promise.all(modelAssets(kind).map(asset => inspectAsset(cache, asset)))
  if (files.includes('invalid')) return 'damaged'
  if (files.includes('missing')) return 'missing'
  return files.includes('unchecked') ? 'unchecked' : 'ready'
}

export async function modelStatuses(): Promise<Partial<Record<ModelKind, ModelStatus>>> {
  if (!globalThis.caches) return {}
  const cache = await caches.open(modelCacheName)
  return Object.fromEntries(await Promise.all(modelKinds.map(async kind => [kind, await readModelStatus(cache, kind)])))
}

export async function downloadModels(kinds: ModelKind[], signal: AbortSignal, onFile: (done: number, count: number, percent?: number) => void) {
  if (!globalThis.caches) throw new Error('当前环境无法存储本地模型。')
  const cache = await caches.open(modelCacheName)
  const files = kinds.flatMap(modelAssets)
  for (const [index, asset] of files.entries()) {
    signal.throwIfAborted()
    onFile(index, files.length)
    const status = await inspectAsset(cache, asset)
    if (status === 'verified' || (status === 'unchecked' && await verifyStoredAsset(cache, asset, signal) === 'verified')) continue
    const weights = asset.url.endsWith('.onnx')
    const response = await fetch(weights ? asset.url + '?download=true' : asset.url, { signal })
    if (response.status !== 200 || (response.headers.get('content-type') || '').includes('text/html')) throw new Error('模型文件下载失败（HTTP ' + response.status + '）。')
    await saveAsset(cache, asset, response, signal, percent => onFile(index, files.length, percent))
  }
}

export async function verifyModels(signal: AbortSignal, onModel: (kind: ModelKind) => void) {
  const cache = await caches.open(modelCacheName)
  for (const kind of modelKinds) {
    signal.throwIfAborted()
    onModel(kind)
    for (const asset of modelAssets(kind)) await verifyStoredAsset(cache, asset, signal)
  }
}

export const clearCompanionModels = removeModelAssets

export type LocalResults = {
  emotion: { tone: string; strength: number } | undefined
  entities: string[]
  memory: number[] | undefined
  router: { intent: 'recall' | 'standalone'; score: number }
}
let worker: Worker | undefined
let nextId = 0
const pending = new Map<number, (output: unknown) => void>()
const validations = new Map<ModelKind, Promise<boolean>>()

export function unloadCompanionModels() {
  worker?.terminate()
  worker = undefined
  for (const done of pending.values()) done(undefined)
  pending.clear()
}

export async function runLocal<K extends ModelKind>(kind: K, texts: string[]): Promise<LocalResults[K] | undefined> {
  if (!globalThis.caches) return undefined
  const cache = await caches.open(modelCacheName).catch(() => undefined)
  if (!cache) return undefined
  const status = await readModelStatus(cache, kind).catch(() => 'missing')
  if (status === 'unchecked') {
    let pending = validations.get(kind)
    if (!pending) {
      pending = (async () => {
        for (const asset of modelAssets(kind)) {
          if (await inspectAsset(cache, asset) !== 'verified' && await verifyStoredAsset(cache, asset) !== 'verified') return false
        }
        return true
      })().catch(() => false).finally(() => validations.delete(kind))
      validations.set(kind, pending)
    }
    if (!await pending) return undefined
  } else if (status !== 'ready') return undefined
  if (!worker) {
    worker = new Worker(new URL('./model-worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => { pending.get(data.id)?.(data.value); pending.delete(data.id) }
    worker.onerror = unloadCompanionModels
  }
  return new Promise(resolve => {
    const id = ++nextId
    const timer = setTimeout(unloadCompanionModels, 45000)
    pending.set(id, value => { clearTimeout(timer); resolve(value as LocalResults[K] | undefined) })
    worker!.postMessage({ id, kind, texts })
  })
}
