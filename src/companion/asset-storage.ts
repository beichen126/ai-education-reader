import { localModels, modelCacheName, modelKinds, weightFiles } from './model-assets'

export const weightDirectory = 'ai-reader-companion-models-v1'
const weightNames = new Map(modelKinds.map(kind => {
  const url = weightFiles(kind).find(file => file.endsWith('.onnx'))!
  return [url, kind + '-' + localModels[kind].revision + '.onnx']
}))

async function weightHandle(url: string, create = false): Promise<FileSystemFileHandle | undefined> {
  const name = weightNames.get(url)
  if (!name || !navigator.storage?.getDirectory) return
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(weightDirectory, { create })
    return await dir.getFileHandle(name, { create })
  } catch (error) {
    if (!create && error instanceof DOMException && error.name === 'NotFoundError') return
    throw error
  }
}

export async function cachedAsset(cache: Cache, url: string): Promise<Response | undefined> {
  const weight = await weightHandle(url).then(handle => handle?.getFile()).catch(() => undefined)
  if (weight?.size) return new Response(weight)
  return cache.match(url)
}

export async function saveAsset(cache: Cache, url: string, response: Response, signal?: AbortSignal, progress?: (percent: number) => void) {
  const handle = await weightHandle(url, true).catch(() => undefined)
  const writer = typeof handle?.createWritable === 'function' ? await handle.createWritable() : undefined
  if (!writer || !response.body) {
    await writer?.abort()
    await cache.put(url, response)
    return
  }
  const expected = Number(response.headers.get('content-length'))
  let received = 0
  let lastPercent = -1
  const reader = response.body.getReader()
  try {
    for (;;) {
      signal?.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      await writer.write(chunk.value as Uint8Array<ArrayBuffer>)
      received += chunk.value.byteLength
      if (Number.isFinite(expected) && expected > 0) {
        const percent = Math.min(100, Math.floor(received / expected * 100))
        if (percent !== lastPercent) { lastPercent = percent; progress?.(percent) }
      }
    }
    signal?.throwIfAborted()
    if (received <= 0 || (expected > 0 && !response.headers.get('content-encoding') && received !== expected)) {
      throw new Error('下载的模型文件不完整。')
    }
    await writer.close()
  } catch (error) {
    await writer.abort().catch(() => {})
    await reader.cancel().catch(() => {})
    throw error
  } finally { reader.releaseLock() }
}

export async function removeModelAssets() {
  if (globalThis.caches) {
    const cache = await caches.open(modelCacheName)
    await Promise.all(modelKinds.flatMap(weightFiles).map(url => cache.delete(url)))
  }
  if (navigator.storage?.getDirectory) {
    await (await navigator.storage.getDirectory()).removeEntry(weightDirectory, { recursive: true }).catch(error => {
      if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
    })
  }
}
