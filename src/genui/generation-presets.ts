export type GenUiGenerationPreset = 'full' | 'simple' | 'blank'
export const DEFAULT_GENUI_GENERATION_PRESET: GenUiGenerationPreset = 'blank'

export function isGenUiGenerationPreset(value: unknown): value is GenUiGenerationPreset {
  return value === 'full' || value === 'simple' || value === 'blank'
}

const GENUI_FORMAT = '每个 GenUI 区块用 genui 代码围栏，内含完整 JSON 对象 {"title":"标题","items":[...]}。每个节点必须有 type，正文说明写在围栏外。'
const VOCABULARY_RULES = [
  '词汇卡使用独立围栏，items 全为 vocabulary。必填 word、phonetic、meaning，可选 example 和 BCP 47 语言标签 lang。英语等用 IPA。日语在 word 原词后加全角括号和平假名，phonetic 只填同一份平假名。',
  '```genui',
  '{"title":"词汇","items":[{"type":"vocabulary","word":"図書館（としょかん）","phonetic":"としょかん","meaning":"图书馆","lang":"ja"}]}',
  '```',
]

export const REDUCED_GENUI_PROMPTS = {
  simple: [
    'GenUI 简化版',
    '默认用 Markdown，只有需要画数学函数或展示词汇卡时使用 GenUI。只允许 plot 和 vocabulary，禁止其他 GenUI 节点与配图围栏。函数曲线和词汇卡分别放在各自的围栏里。',
    GENUI_FORMAT,
    '函数曲线用 plot，设置 xMin、xMax，可选 yMin、yMax。series 为曲线数组，每条至少有 expr，可填 label 和 params。expr 以 x 为自变量，乘法写 *。曲线参数用 params:[{name,value,min,max,step}]，并在 expr 中引用。选择合适的定义域，可在同图比较多条曲线。',
    '```genui',
    '{"title":"正弦函数","items":[{"type":"plot","xMin":-6.28,"xMax":6.28,"series":[{"expr":"a*sin(x)","label":"y = a sin(x)","params":[{"name":"a","value":1,"min":0.5,"max":3,"step":0.1}]}]}]}',
    '```',
    ...VOCABULARY_RULES,
  ].join('\n'),
  blank: [
    '正文用 Markdown。genui 围栏内只允许 vocabulary：',
    '{"title":"词汇","items":[{"type":"vocabulary","word":"原词","phonetic":"IPA","meaning":"释义"}]}',
    '可选 example、lang。日语 word 写「原词（平假名）」，phonetic 填同一平假名。',
  ].join('\n'),
} satisfies Record<Exclude<GenUiGenerationPreset, 'full'>, string>
