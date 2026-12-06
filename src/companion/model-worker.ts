import { env, pipeline } from '@huggingface/transformers'
import runtimeModule from '../../node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.mjs?url'
import runtimeWasm from '../../node_modules/@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.wasm?url'
import { localModels, modelAssets, modelCacheName, type ModelKind } from './model-assets'
import { cachedAsset, inspectAsset } from './asset-storage'

type Job = { id: number; kind: ModelKind; texts: string[] }
const tasks = { emotion: 'text-classification', entities: 'token-classification', memory: 'feature-extraction', router: 'zero-shot-classification' } as const
type Runner = { (...args: any[]): Promise<any>; dispose(): Promise<void> }
const createPipeline = pipeline as (task: string, repo: string, options: object) => Promise<Runner>
let current: { kind: ModelKind; runner: Runner } | undefined
let queue = Promise.resolve()
const passages = new Map<string, number[]>()

env.allowRemoteModels = false
env.allowLocalModels = true
env.localModelPath = new URL('../models/', self.location.href).href
env.useBrowserCache = false
env.useCustomCache = true
env.customCache = {
  match: async (url: string) => cachedAsset(await caches.open(modelCacheName), url),
  put: async () => {},
}
const wasm = env.backends.onnx.wasm
if (wasm) {
  wasm.numThreads = 1
  wasm.proxy = false
  wasm.wasmPaths = { mjs: new URL(runtimeModule, self.location.href).href, wasm: new URL(runtimeWasm, self.location.href).href }
}

const categories: Record<string, string> = {
  joy: 'joy', excitement: 'joy', amusement: 'joy', gratitude: 'joy', optimism: 'joy',
  sadness: 'sadness', grief: 'sadness', disappointment: 'sadness', remorse: 'sadness',
  anger: 'anger', annoyance: 'anger', disapproval: 'anger', fear: 'fear', nervousness: 'fear',
  surprise: 'surprise', realization: 'surprise', disgust: 'disgust', neutral: 'neutral',
}

async function run({ kind, texts }: Job) {
  if (current?.kind !== kind) {
    const cache = await caches.open(modelCacheName)
    if (!(await Promise.all(modelAssets(kind).map(asset => inspectAsset(cache, asset)))).every(status => status === 'verified')) throw new Error('Required model file is not verified')
    await current?.runner.dispose()
    current = undefined
    const { repo, revision } = localModels[kind]
    current = { kind, runner: await createPipeline(tasks[kind], repo, { revision, device: 'wasm', dtype: 'q8' }) }
  }
  const runner = current.runner
  if (kind === 'router') {
    const message = texts[0].slice(-600)
    const chinese = /\p{Script=Han}/u.test(message)
    const labels = chinese
      ? ['回忆用户过去的经历、偏好或此前的聊天', '问候、闲聊或可以直接回答的问题']
      : ['recalling the user’s past, preferences or earlier conversations', 'a greeting, casual chat or a self-contained question']
    const result = await runner(message, labels, { hypothesis_template: chinese ? '这条消息的主题是{}。' : 'This message is about {}.' })
    return { intent: result.labels[0] === labels[0] ? 'recall' : 'standalone', score: result.scores[0] }
  }
  if (kind === 'emotion') {
    const { repo, revision } = localModels.emotion
    const thresholdFile = await (await caches.open(modelCacheName)).match(`https://huggingface.co/${repo}/resolve/${revision}/thresholds.json`)
    const thresholds = await thresholdFile?.json()
    const scores = await runner(texts[0].slice(0, 500), { top_k: 28, function_to_apply: 'sigmoid' }) as { label: string; score: number }[]
    const score = scores.find(item => item.label !== 'neutral' && categories[item.label] &&
      item.score >= (typeof thresholds?.[item.label] === 'number' ? thresholds[item.label] : 0.5))
    return score ? { tone: categories[score.label], strength: score.score } : { tone: 'neutral', strength: 0 }
  }
  if (kind === 'entities') {
    const source = texts[0].slice(0, 600)
    const tokens = await runner(source) as { entity: string; score: number; word: string; index: number }[]
    const entities: string[] = []
    let lastIndex = -2
    let lastTag = ''
    for (const token of tokens) {
      if (token.score < 0.6 || !/^[BIES]-/.test(token.entity)) continue
      const tag = token.entity.slice(2)
      const value = token.word.replace(/^##/, '')
      if (/^[IE]-/.test(token.entity) && token.index === lastIndex + 1 && lastTag === tag) entities[entities.length - 1] += value
      else entities.push(value)
      lastIndex = token.index
      lastTag = /^[ES]-/.test(token.entity) ? '' : tag
    }
    return [...new Set(entities.filter(item => item.length <= 60 && source.includes(item)))].slice(0, 12)
  }
  const options = { pooling: 'mean', normalize: true }
  const [query] = (await runner(['query: ' + texts[0].slice(0, 350)], options)).tolist() as number[][]
  const keys = texts.slice(1).map(value => 'passage: ' + value.slice(0, 500))
  const missing = [...new Set(keys.filter(key => !passages.has(key)))]
  for (let index = 0; index < missing.length; index += 8) {
    const batch = missing.slice(index, index + 8)
    const vectors = (await runner(batch, options)).tolist() as number[][]
    batch.forEach((key, i) => passages.set(key, vectors[i]))
  }
  const scores = keys.map(key => passages.get(key)!.reduce((sum, value, index) => sum + value * query[index], 0))
  while (passages.size > 400) passages.delete(passages.keys().next().value!)
  return scores
}

self.onmessage = ({ data }: MessageEvent<Job>) => {
  queue = queue.then(async () => {
    try { self.postMessage({ id: data.id, value: await run(data) }) }
    catch (error) { console.warn('Companion model unavailable', data.kind, error); self.postMessage({ id: data.id }) }
  })
}
