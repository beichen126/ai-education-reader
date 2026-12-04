export type GenUiGenerationPreset = 'full' | 'simple' | 'blank'

export function isGenUiGenerationPreset(value: unknown): value is GenUiGenerationPreset {
  return value === 'full' || value === 'simple' || value === 'blank'
}

export const SIMPLE_GENUI_PROMPT = [
  'GenUI 简化版',
  '默认用 Markdown 回答。只有卡片能让内容更易读，或用户要求词汇卡时，才使用 GenUI。图表、计算、测验和图形需求用 Markdown 文字、公式或表格回答。',
  'GenUI 使用 genui 代码围栏，内容为完整 JSON 对象 {"title":"标题","items":[...]}。以下是全部可用节点，其他节点不要输出。',
  '布局：card{title,items}、grid{cols,items}、arrow{dir:"down"|"right",label?}。items 是节点数组，cols 通常取 1–3。保持紧凑，减少嵌套。',
  '内容：text{content,size?}、badge{label,tone?}、stat{label,value}、callout{title?,content,tone?}。stat.value 是带单位的字符串。',
  '组织：steps{steps:[{title,desc?}]}、accordion{items:[{title,items}]}。关键结论放在折叠区外。',
  '词汇卡使用独立 genui 围栏，根 items 全为 vocabulary{word,phonetic,meaning,example?,lang?}。lang 使用 BCP 47，例如 en-US、de-DE 或 ja。英语等按语言使用 IPA。日语在 word 的原词后用全角括号标注平假名读音，phonetic 只填同一份平假名。',
  '示例：',
  '```genui',
  '{"title":"复习要点","items":[{"type":"card","title":"核心概念","items":[{"type":"text","content":"用自己的话复述定义。"}]}]}',
  '```',
].join('\n')
