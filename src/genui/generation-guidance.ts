import { resolveCurrentProtocol } from '../prompts/prompt-resolution'
import { REDUCED_GENUI_PROMPTS, type GenUiGenerationPreset } from './generation-presets'

export async function resolveGenUiGuidance(preset: GenUiGenerationPreset): Promise<string | undefined> {
  return preset === 'full' ? (await resolveCurrentProtocol('genui'))?.content : REDUCED_GENUI_PROMPTS[preset]
}
