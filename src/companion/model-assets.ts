export const localModels = {
  emotion: { repo: 'Horizon-Labs/multilingual-emotions-small', revision: 'd0b5185f7829b6b873518fa548f8129376652c84', mb: 303 },
  entities: { repo: 'Xenova/bert-base-chinese-ner', revision: 'be592940bc954f32492c831bdd1d086a04036597', mb: 104 },
  memory: { repo: 'Xenova/multilingual-e5-small', revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78', mb: 136 },
} as const
export type ModelKind = keyof typeof localModels
export const modelKinds = Object.keys(localModels) as ModelKind[]
export const modelCacheName = 'transformers-cache'

export function weightFiles(kind: ModelKind) {
  const { repo, revision } = localModels[kind]
  return ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx',
    ...(kind === 'emotion' ? ['thresholds.json'] : [])].map(file => `https://huggingface.co/${repo}/resolve/${revision}/${file}`)
}
