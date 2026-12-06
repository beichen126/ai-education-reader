import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'
import { localModels, modelAssets, modelCacheName, modelKinds, weightFiles, type ModelAsset } from './model-assets'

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
  if (weight?.size) return new Response(weight, { headers: {
    'content-length': String(weight.size), 'x-reader-modified': String(weight.lastModified),
  } })
  return cache.match(url)
}

const verificationKey = (asset: ModelAsset) => asset.url + '?reader-sha256=' + asset.sha256
const assetRevision = (response: Response) => response.headers.get('x-reader-modified') || 'cache'
type AssetStatus = 'missing' | 'unchecked' | 'verified' | 'invalid'

export async function inspectAsset(cache: Cache, asset: ModelAsset): Promise<AssetStatus> {
  const response = await cachedAsset(cache, asset.url)
  if (!response) return 'missing'
  const size = Number(response.headers.get('content-length'))
  const revision = await (await cache.match(verificationKey(asset)))?.text()
  await response.body?.cancel()
  if (!response.headers.get('content-encoding') && size > 0 && size !== asset.size) return 'invalid'
  if (revision === 'invalid') return 'invalid'
  return revision === assetRevision(response) ? 'verified' : 'unchecked'
}

async function verifyStream(response: Response, asset: ModelAsset, signal?: AbortSignal,
  progress?: (percent: number) => void, write?: (chunk: Uint8Array<ArrayBuffer>) => Promise<void>) {
  if (!response.body) throw new Error('模型文件为空。')
  const hash = sha256.create()
  let received = 0
  let lastPercent = -1
  const reader = response.body.getReader()
  try {
    for (;;) {
      signal?.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      received += chunk.value.byteLength
      if (received > asset.size) throw new Error('模型文件大小校验失败。')
      hash.update(chunk.value)
      await write?.(chunk.value as Uint8Array<ArrayBuffer>)
      const percent = Math.floor(received / asset.size * 100)
      if (percent !== lastPercent) { lastPercent = percent; progress?.(percent) }
    }
    signal?.throwIfAborted()
    if (received !== asset.size) throw new Error('模型文件不完整，长度校验失败。')
    if (bytesToHex(hash.digest()) !== asset.sha256) throw new Error('模型文件 SHA-256 校验失败。')
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally { reader.releaseLock() }
}

export async function verifyStoredAsset(cache: Cache, asset: ModelAsset, signal?: AbortSignal, progress?: (percent: number) => void): Promise<AssetStatus> {
  const response = await cachedAsset(cache, asset.url)
  if (!response) return 'missing'
  try { await verifyStream(response, asset, signal, progress) }
  catch (error) {
    if (signal?.aborted) throw error
    await cache.put(verificationKey(asset), new Response('invalid'))
    return 'invalid'
  }
  await cache.put(verificationKey(asset), new Response(assetRevision(response)))
  return 'verified'
}

export async function saveAsset(cache: Cache, asset: ModelAsset, response: Response, signal: AbortSignal, progress?: (percent: number) => void) {
  const handle = await weightHandle(asset.url, true).catch(() => undefined)
  const writer = typeof handle?.createWritable === 'function' ? await handle.createWritable() : undefined
  if (writer) {
    try {
      await verifyStream(response, asset, signal, progress, chunk => writer.write(chunk))
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
    const weight = await handle.getFile()
    await cache.put(verificationKey(asset), new Response(String(weight.lastModified)))
  } else {
    const chunks: Uint8Array<ArrayBuffer>[] = []
    await verifyStream(response, asset, signal, progress, async chunk => { chunks.push(chunk) })
    await cache.put(asset.url, new Response(new Blob(chunks), { headers: {
      'content-type': response.headers.get('content-type') || 'application/octet-stream', 'content-length': String(asset.size),
    } }))
    await cache.put(verificationKey(asset), new Response('cache'))
  }
}

export async function removeModelAssets() {
  if (globalThis.caches) {
    const cache = await caches.open(modelCacheName)
    await Promise.all(modelKinds.flatMap(modelAssets).flatMap(asset => [asset.url, verificationKey(asset)]).map(url => cache.delete(url)))
  }
  if (navigator.storage?.getDirectory) {
    await (await navigator.storage.getDirectory()).removeEntry(weightDirectory, { recursive: true }).catch(error => {
      if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
    })
  }
}
