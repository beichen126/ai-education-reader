import { modelCacheName, modelKinds, weightFiles, type ModelKind } from './model-assets'
import { cachedAsset, removeModelAssets, saveAsset } from './asset-storage'

export async function readyModels(): Promise<ModelKind[]> {
  if (!globalThis.caches) return []
  const cache = await caches.open(modelCacheName)
  const results = await Promise.all(modelKinds.map(async kind =>
    (await Promise.all(weightFiles(kind).map(url => cachedAsset(cache, url)))).every(Boolean)))
  return modelKinds.filter((_, index) => results[index])
}

export async function downloadModels(kinds: ModelKind[], signal: AbortSignal, onFile: (done: number, count: number, percent?: number) => void) {
  if (!globalThis.caches) throw new Error('当前环境无法存储本地模型。')
  const cache = await caches.open(modelCacheName)
  const files = kinds.flatMap(weightFiles)
  for (const [index, url] of files.entries()) {
    signal.throwIfAborted()
    onFile(index, files.length)
    if (await cachedAsset(cache, url)) continue
    const weights = url.endsWith('.onnx')
    const response = await fetch(weights ? url + '?download=true' : url, { signal })
    if (response.status !== 200 || (response.headers.get('content-type') || '').includes('text/html')) throw new Error('模型文件下载失败（HTTP ' + response.status + '）。')
    await saveAsset(cache, url, response, signal, percent => onFile(index, files.length, percent))
  }
}

export const clearCompanionModels = removeModelAssets

export type LocalResults = {
  emotion: { tone: string; strength: number } | undefined
  entities: string[]
  memory: number[] | undefined
}
let worker: Worker | undefined
let nextId = 0
const pending = new Map<number, (output: unknown) => void>()

export function unloadCompanionModels() {
  worker?.terminate()
  worker = undefined
  for (const done of pending.values()) done(undefined)
  pending.clear()
}

export async function runLocal<K extends ModelKind>(kind: K, texts: string[]): Promise<LocalResults[K] | undefined> {
  if (!(await readyModels().catch(() => [])).includes(kind)) return undefined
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
