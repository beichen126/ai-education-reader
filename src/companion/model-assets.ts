export const localModels = {
  emotion: { repo: 'Horizon-Labs/multilingual-emotions-small', revision: 'd0b5185f7829b6b873518fa548f8129376652c84', mb: 303 },
  entities: { repo: 'Xenova/bert-base-chinese-ner', revision: 'be592940bc954f32492c831bdd1d086a04036597', mb: 104 },
  memory: { repo: 'Xenova/multilingual-e5-small', revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78', mb: 136 },
  router: { repo: 'onnx-community/multilingual-MiniLMv2-L6-mnli-xnli-ONNX', revision: 'ca5daf3d11b6c4b3143b1f4602a2edfb64c3ad7e', mb: 125 },
} as const
export type ModelKind = keyof typeof localModels
export const modelKinds = Object.keys(localModels) as ModelKind[]
export const modelCacheName = 'transformers-cache'

const checksums = {
  emotion: {
    'config.json': [3155, 'eefc10c623f645fae334fb2e25d6b7d342cfaa1f6347d12bf432d2ad0edf4e58'],
    'tokenizer.json': [34363286, '4379fe7f4a7af10b1ac15ffc8ae90f446f92082393699e9dd54b8c3b5ec0abad'],
    'tokenizer_config.json': [46440, 'ea349495764b24570b4560fe2e4a557e5c0a47e6bce782c2409b1d6445cf8633'],
    'onnx/model_quantized.onnx': [268449278, '7fed4f82f2e1c4039452876e87ef948f5eedfdcf45f351470010e0ed65f1e9ee'],
    'thresholds.json': [520, 'a223fa19044ebe23d49bf0a123ba4e5ce0c3433ae1f55e694b3ec628a9289761'],
  },
  entities: {
    'config.json': [3892, 'fbcd62e5b97cf06ce28fb6eaf8f39d6e1e6c82ea9519e3df9c5adfb8571bff32'],
    'tokenizer.json': [439125, '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26'],
    'tokenizer_config.json': [367, 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a'],
    'onnx/model_quantized.onnx': [102959365, '7f8e1a4dac9c65d880b41c8ebedda02f074536f5ab249bdae66cfe41ae709dee'],
  },
  memory: {
    'config.json': [658, 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1'],
    'tokenizer.json': [17082730, '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39'],
    'tokenizer_config.json': [443, 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b'],
    'onnx/model_quantized.onnx': [118308185, 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193'],
  },
  router: {
    'config.json': [989, '3ebbbdf3c3803649b49715fd169207c0f42c4250dfea5dd304b1d8b8f745852a'],
    'tokenizer.json': [17082832, 'd0091a328b3441d754e481db5a390d7f3b8dabc6016869fd13ba350d23ddc4cd'],
    'tokenizer_config.json': [1286, '329b7d21f02c6c6c9d358733b03a34a89cd8e4fe36998869a6ab824b98e9bf9d'],
    'onnx/model_quantized.onnx': [107415176, '55614f3c7da74184742eaa0006b978744437aa91de9ba4913db42f94d7844a8f'],
  },
} as const

export type ModelAsset = { url: string; size: number; sha256: string }
export function modelAssets(kind: ModelKind): ModelAsset[] {
  const { repo, revision } = localModels[kind]
  return Object.entries(checksums[kind]).map(([file, [size, sha256]]) => ({
    url: `https://huggingface.co/${repo}/resolve/${revision}/${file}`, size, sha256,
  }))
}

export const weightFiles = (kind: ModelKind) => modelAssets(kind).map(asset => asset.url)
