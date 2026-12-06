import { PROJECTS_KEY, isReaderProject, readProjectRecords } from '../projects/project-records'
import {validTranscript} from '../youtube/transcript'
import { validOcrPage } from '../api/deepseek-ocr'
import {parseProfiles} from '../engine/api-profiles'
import { idbReplaceAll, idbGetAll } from '../storage/idb'
import { resolveStoredModel } from '../api/model-defaults'
import type { Annotation } from '../annotations/annotation-types'
import { ANNOTATION_VERSION } from '../annotations/annotation-types'
import type { Attachment } from '../engine/types'
import { persistBinary, deleteBinary, type StoredBinary } from '../storage/binary-store'
import { BACKUP_FORMAT, LEGACY_BACKUP_FORMAT, BACKUP_VERSION, type Backup, type BackupV1, type BackupV2, type BackupV3, type BackupV4, type BackupV5, type BackupV6, type BackupV7, type BackupDraft, type BackupBranchDraft, type BackupActiveBranch, type BackupAppearance } from './backup-types'
import { buildEffectiveMessageIds, validateBranchGraph } from '../branches/branch-path'
import { validateArtifact, validateQuizDocument } from '../artifacts/artifact-validation'
import type { ConversationBranch } from '../branches/branch-types'
import type { StudyArtifact } from '../artifacts/artifact-types'
import { materialModesFor, normalizeConversationPdfContexts, normalizeMessagePdfContexts, validateMessageGenerationState } from '../engine/types'
import { sanitizeBookmarkRangePreferences, isBookmarkRangeEndMode } from '../documents/bookmark-range-preferences'
import { getPromptDefinitionIssues, getPromptSnapshotIssues, getPromptTransitionIssues, validatePromptDefinition } from '../prompts/prompt-validation'
import { DEFAULT_PROMPT_PREFERENCES } from '../prompts/prompt-preferences'
import type { PromptDefinition, PromptSnapshot } from '../prompts/prompt-types'
import { getBuiltinPrompt, getBuiltinProtocol } from '../prompts/prompt-registry'
import { resolveProtocolCanonicalRoot } from '../prompts/protocol-lineage'
import { isPdfNavigationMode } from '../engine/pdf-navigation-settings'
import { validateStudyCard } from '../study-cards/study-card-validation'
import { buildStudyCardPageRefs } from '../study-cards/study-card-store'
import { STUDY_CARD_PREFERENCES_KEY } from '../study-cards/learning-ui-store'
import { LAYOUT_PREFERENCES_KEY, normalizeLayoutPreferences } from '../engine/layout-store'
import { parseVocabularyStudy, VOCABULARY_STUDY_KEY } from '../vocabulary/study-data'
import { companionImageIds, parseCompanion, COMPANION_KEY, type Companion } from '../companion/store'
import { isDocumentSortKey, saveSortPreference } from '../documents/document-sort'
import { clearReadingPositions } from '../engine/reading-position'
import { isGenUiGenerationPreset } from '../genui/generation-presets'

export class BackupError extends Error { constructor(message: string) { super(message); this.name = 'BackupError' } }

function isObj(v: unknown): v is Record<string, any> { return typeof v === 'object' && v !== null && !Array.isArray(v) }
function isStr(v: unknown): v is string { return typeof v === 'string' }
function isNum(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v) }
function isNonEmptyStr(v: unknown): v is string { return isStr(v) && v.length > 0 }
function isInt(v: unknown): v is number { return isNum(v) && Number.isInteger(v) }

const VALID_ROLES = new Set(['user', 'assistant'])
const VALID_ANNOT_TYPES = new Set(['text', 'table', 'table-cells', 'math'])
const VALID_MATH_KINDS = new Set(['inline', 'block'])
const VALID_ANCHOR_SCOPES = new Set(['block', 'table-cell'])
const VALID_CHAPTER_SOURCES = new Set(['native', 'ai-toc', 'manual'])
const VALID_IMPORT_KINDS = new Set(['pdf', 'ppt', 'pptx'])
const VALID_DOC_CHAPTER_SOURCES = new Set(['none', 'native', 'ai-toc', 'manual', 'mixed'])
const VALID_APPEARANCE = new Set(['system', 'light', 'dark'])

function validatePdfContext(ctx: unknown): void {
  if (!isObj(ctx) || !isNonEmptyStr(ctx.documentId) || !Array.isArray(ctx.pageNumbers) || ctx.pageNumbers.length === 0 || !ctx.pageNumbers.every((p: unknown) => isInt(p) && p > 0) || !isNum(ctx.createdAt) || ctx.createdAt < 0) {
    throw new BackupError('message.pdfContext 非法')
  }
}

function validatePdfContexts(contexts: unknown): void {
  if (!Array.isArray(contexts)) throw new BackupError('message.pdfContexts 非法')
  for (const ctx of contexts) validatePdfContext(ctx)
}

function isBase64(data: unknown): boolean {
  if (!isStr(data) || data.length === 0 || data.length % 4 !== 0) return false
  try { atob(data); return true } catch { return false }
}

function validateChapterTree(c: unknown, pageCount: number, depth: number, ids: Set<string>): boolean {
  if (!isObj(c)) return false
  if (!isNonEmptyStr(c.id) || !isStr(c.title) || !isInt(c.level) || c.level < 1) return false
  if (ids.has(c.id)) return false
  ids.add(c.id)
  if (!VALID_CHAPTER_SOURCES.has(c.source)) return false
  if (typeof c.selectable !== 'boolean') return false
  const inRange = (p: unknown) => p === null || (isInt(p) && p >= 1 && p <= pageCount)
  if (!inRange(c.startPage) || !inRange(c.endPage)) return false
  if (isInt(c.startPage) && isInt(c.endPage) && c.endPage < c.startPage) return false
  if (depth > 24 || !Array.isArray(c.children)) return false
  return c.children.every((ch: unknown) => validateChapterTree(ch, pageCount, depth + 1, ids))
}

function validateDocuments(input: Record<string, any>): void {
  if (input.version === 1) return
  if (!Array.isArray(input.documents)) throw new BackupError('缺少 documents 数组')
  const ids = new Set<string>()
  for (const d of input.documents) {
    if (!isObj(d) || !isNonEmptyStr(d.id)) throw new BackupError('document 缺少合法的 id')
    if (ids.has(d.id)) throw new BackupError('document id 重复：' + d.id.slice(0, 8))
    ids.add(d.id)
    if (!isObj(d.meta) || d.meta.id !== d.id) throw new BackupError('document.meta.id 必须与 d.id 一致')
    const m = d.meta
    if (m.kind !== 'pdf') throw new BackupError('document.kind 非法')
    if (m.mimeType !== 'application/pdf') throw new BackupError('document.mimeType 非法')
    if (!isNonEmptyStr(m.fileName)) throw new BackupError('document.fileName 非法')
    if (!isInt(m.fileSize) || m.fileSize < 0) throw new BackupError('document.fileSize 必须是 >= 0 的整数')
    if (!isInt(m.pageCount) || m.pageCount < 1) throw new BackupError('document.pageCount 非法')
    const okLastRead = m.lastReadPage === 0 || (isInt(m.lastReadPage) && m.lastReadPage >= 1 && m.lastReadPage <= m.pageCount)
    if (!okLastRead) throw new BackupError('document.lastReadPage 非法（0 或 1..pageCount 的整数）')
    if (m.lastReadAt !== undefined && !isNum(m.lastReadAt)) throw new BackupError('document.lastReadAt 必须是数字')
    if (m.ocrPages !== undefined && (!isObj(m.ocrPages) || Object.entries(m.ocrPages).some(([page, result]) => !/^[1-9]\d*$/.test(page) || Number(page) > m.pageCount || !validOcrPage(result)))) throw new BackupError('document.ocrPages 非法')
    if (m.contentHash !== undefined && !isStr(m.contentHash)) throw new BackupError('document.contentHash 非法')
    if (m.fastFingerprint !== undefined && !isStr(m.fastFingerprint)) throw new BackupError('document.fastFingerprint 非法')
    if (m.lastReadAt !== undefined && m.lastReadAt < 0) throw new BackupError('document.lastReadAt 不能为负')
    if (!isNum(m.createdAt) || !isNum(m.updatedAt)) throw new BackupError('document 时间戳必须是数字')
    if (!VALID_DOC_CHAPTER_SOURCES.has(m.chapterSource)) throw new BackupError('document.chapterSource 非法')
    if (m.importSource !== undefined) {
      const imp = m.importSource
      if (!isObj(imp) || !VALID_IMPORT_KINDS.has(imp.kind) || !isNonEmptyStr(imp.originalFileName) || imp.originalFileName.trim().length === 0) throw new BackupError('document.importSource 非法')
    }
    const chapterIds = new Set<string>()
    if (!Array.isArray(m.chapters) || !m.chapters.every((c: unknown) => validateChapterTree(c, m.pageCount, 0, chapterIds))) throw new BackupError('document.chapters 非法（章节页码/层级/结构/id 不合法）')
    if (m.chapterVersions !== undefined) {
      if (!Array.isArray(m.chapterVersions)) throw new BackupError('document.chapterVersions 非法')
      const versionIds = new Set<string>()
      for (const version of m.chapterVersions) {
        if (!isObj(version) || !isNonEmptyStr(version.id) || versionIds.has(version.id) || !isNum(version.createdAt) || version.createdAt < 0 || !VALID_DOC_CHAPTER_SOURCES.has(version.chapterSource) || !Array.isArray(version.chapters)) throw new BackupError('document.chapterVersions 版本信息非法')
        versionIds.add(version.id)
        const ids = new Set<string>()
        if (!version.chapters.every((c: unknown) => validateChapterTree(c, m.pageCount, 0, ids))) throw new BackupError('document.chapterVersions 目录结构非法')
      }
    }
    if (m.bookmarkRangePreferences !== undefined) {
      if (!isObj(m.bookmarkRangePreferences)) throw new BackupError('document.bookmarkRangePreferences 非法')
      for (const [chapterId, mode] of Object.entries(m.bookmarkRangePreferences)) {
        if (!isNonEmptyStr(chapterId) || !isBookmarkRangeEndMode(mode)) throw new BackupError('document.bookmarkRangePreferences 内容非法')
      }
    }
    if (d.mimeType !== 'application/pdf') throw new BackupError('document 的 mimeType 必须是 application/pdf')
    if (!isBase64(d.data)) throw new BackupError('document.data 不是合法的 base64')
  }
}

function validateDocumentNotes(input: Record<string, any>): void {
  if (input.version < 5) return
  if (!Array.isArray(input.documentNotes)) throw new BackupError('缺少 documentNotes 数组')
  const docById = new Map<string, any>((input.documents as any[]).map(d => [d.id, d.meta]))
  const ids = new Set<string>()
  const pages = new Set<string>()
  for (const note of input.documentNotes) {
    if (!isObj(note) || !isNonEmptyStr(note.id)) throw new BackupError('documentNote 缺少合法的 id')
    if (ids.has(note.id)) throw new BackupError('documentNote id 重复')
    ids.add(note.id)
    if (!isNonEmptyStr(note.documentId) || !docById.has(note.documentId)) throw new BackupError('documentNote.documentId 非法')
    if (!isInt(note.pageNumber) || note.pageNumber < 1 || note.pageNumber > docById.get(note.documentId).pageCount) throw new BackupError('documentNote.pageNumber 非法')
    const pageKey = note.documentId + ':' + note.pageNumber
    if (pages.has(pageKey)) throw new BackupError('同一文档页面只能有一条 documentNote')
    pages.add(pageKey)
    if (!isStr(note.content)) throw new BackupError('documentNote.content 必须是字符串')
    if (!isNum(note.createdAt) || !isNum(note.updatedAt) || note.updatedAt < note.createdAt) throw new BackupError('documentNote 时间戳非法')
  }
}

function throwPromptMetadataIssue(prefix: string, issue: { path: string; message: string }): never {
  throw new BackupError(prefix + (issue.path ? '.' + issue.path : '') + '：' + issue.message)
}

function validateMaterialModes(modes: unknown, ids: string[]) {
  if (modes === undefined) return
  if (!isObj(modes) || Object.entries(modes).some(([id, mode]) => !ids.includes(id) || (mode !== 'image' && mode !== 'ocr'))) {
    throw new BackupError('materialModes 包含无效的资料发送方式')
  }
}

function validateMessagePromptMetadata(message: Record<string, any>): void {
  validateMaterialModes(message.materialModes, message.images)
  if (message.quickFollowUp === undefined) return
  const metadata = message.quickFollowUp
  if (!isObj(metadata)) throw new BackupError('message.quickFollowUp 非法')
  if (metadata.promptId !== undefined && !isNonEmptyStr(metadata.promptId)) throw new BackupError('message.quickFollowUp.promptId 非法')
  if (!isNonEmptyStr(metadata.labelSnapshot)) throw new BackupError('message.quickFollowUp.labelSnapshot 非法')
   if (!isStr(metadata.promptSnapshot) || metadata.promptSnapshot.trim().length === 0) throw new BackupError('message.quickFollowUp.promptSnapshot 不能为空')
}

function validatePersistedMessageGenerationState(message: Record<string, any>, scope: string): void {
  try {
    validateMessageGenerationState({ role: message.role, status: message.status, error: message.error })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'invalid generation state'
    throw new BackupError(scope + ' generation state 非法：' + reason)
  }
}

function validateArtifactPromptBundle(bundle: unknown, artifactKind?: StudyArtifact['kind']): void {
  if (!isObj(bundle) || !isStr(bundle.userPrompt) || !isNum(bundle.resolvedAt) || bundle.resolvedAt < 0) {
    throw new BackupError('artifact.promptBundle 基础结构非法')
  }
  if (bundle.template !== undefined) {
    const issues = getPromptSnapshotIssues(bundle.template)
    if (issues.length > 0) throwPromptMetadataIssue('artifact.promptBundle.template', issues[0])
    if ((bundle.template as any).kind !== 'artifact') throw new BackupError('artifact.promptBundle.template.kind 必须是 artifact')
    if (artifactKind && (bundle.template as any).artifactKind !== artifactKind) throw new BackupError('artifact.promptBundle.template.artifactKind 与 artifact.kind 不一致')
  }
  if (bundle.protocol !== undefined) {
    const issues = getPromptSnapshotIssues(bundle.protocol)
    if (issues.length > 0) throwPromptMetadataIssue('artifact.promptBundle.protocol', issues[0])
    if ((bundle.protocol as any).kind !== 'protocol') throw new BackupError('artifact.promptBundle.protocol.kind 必须是 protocol')
  }
  const template = bundle.template as any
  const protocol = bundle.protocol as any
  if (template?.protocolId && protocol && template.protocolId !== protocol.profileId) throw new BackupError('artifact.promptBundle.template.protocolId 与 protocol.profileId 不一致')
  if (template?.artifactKind === 'quiz' && protocol?.protocolDomain !== 'quiz-output') throw new BackupError('Quiz artifact.promptBundle 必须使用 quiz-output protocol')
  if (template?.artifactKind !== 'quiz' && protocol?.protocolDomain === 'quiz-output') throw new BackupError('quiz-output protocol 只能用于 Quiz artifact')
}

function validateV6PromptData(input: BackupV6): void {
  if (!Array.isArray(input.prompts)) throw new BackupError('缺少 prompts 数组')
  const promptById = new Map<string, PromptDefinition>()
  for (let i = 0; i < input.prompts.length; i++) {
    const prompt = input.prompts[i]
    const issues = getPromptDefinitionIssues(prompt)
    if (issues.length > 0) throwPromptMetadataIssue('prompts[' + i + ']', issues[0])
    const definition = validatePromptDefinition(prompt)
    if (!definition) throw new BackupError('prompts[' + i + '] 定义非法')
    if (definition.source === 'builtin') throw new BackupError('prompts[' + i + '] 不允许写入 builtin 定义')
    if (getBuiltinPrompt(definition.id)) throw new BackupError('prompts[' + i + '] 不能占用 built-in prompt ID')
    if (promptById.has(definition.id)) throw new BackupError('prompt id 重复：' + definition.id.slice(0, 8))
    promptById.set(definition.id, definition)
  }
  for (let i = 0; i < input.prompts.length; i++) {
    const definition = promptById.get(input.prompts[i].id)
    if (!definition || definition.kind !== 'protocol') continue
    if (definition.source !== 'experimental') throw new BackupError('prompts[' + i + '].source：protocol 定义必须是 experimental，不能导入 custom protocol')
    const lineage = resolveProtocolCanonicalRoot(definition, [...promptById.values()])
    if ('message' in lineage) throw new BackupError('prompts[' + i + '].baseProtocolId：' + lineage.code + '：' + lineage.message)
  }

  const preferences = input.promptPreferences
  if (!isObj(preferences) || preferences.version !== 1) throw new BackupError('promptPreferences.version 非法')
  if (!isNonEmptyStr(preferences.defaultConversationModeId)) throw new BackupError('promptPreferences.defaultConversationModeId 非法')
  const defaultPrompt = promptById.get(preferences.defaultConversationModeId) ?? getBuiltinPrompt(preferences.defaultConversationModeId)
  if (!defaultPrompt || defaultPrompt.kind !== 'conversation-mode') throw new BackupError('promptPreferences.defaultConversationModeId 必须指向已存在的 conversation-mode')

  if (!Array.isArray(preferences.hiddenBuiltinPromptIds) || !preferences.hiddenBuiltinPromptIds.every(isNonEmptyStr)) throw new BackupError('promptPreferences.hiddenBuiltinPromptIds 非法')
  if (new Set(preferences.hiddenBuiltinPromptIds).size !== preferences.hiddenBuiltinPromptIds.length) throw new BackupError('promptPreferences.hiddenBuiltinPromptIds 重复')
  for (const id of preferences.hiddenBuiltinPromptIds) if (!getBuiltinPrompt(id)) throw new BackupError('promptPreferences.hiddenBuiltinPromptIds 只能包含 built-in prompt ID')
  if (preferences.sortPreference !== undefined && preferences.sortPreference !== 'updatedAt-desc' && preferences.sortPreference !== 'name-asc') throw new BackupError('promptPreferences.sortPreference 非法')
  if (preferences.genUiGenerationPreset !== undefined && !isGenUiGenerationPreset(preferences.genUiGenerationPreset)) throw new BackupError('promptPreferences.genUiGenerationPreset 非法')
  if (!isObj(preferences.activeProtocolOverrideByDomain)) throw new BackupError('promptPreferences.activeProtocolOverrideByDomain 非法')
  for (const [domain, id] of Object.entries(preferences.activeProtocolOverrideByDomain)) {
    if (!isNonEmptyStr(domain) || !isNonEmptyStr(id)) throw new BackupError('promptPreferences.activeProtocolOverrideByDomain 内容非法')
    const prompt = promptById.get(id)
    if (!prompt || prompt.kind !== 'protocol' || prompt.source !== 'experimental' || !prompt.enabled || prompt.domain !== domain) {
      throw new BackupError('promptPreferences.activeProtocolOverrideByDomain 引用了非法 protocol override')
    }
    const baseProtocol = getBuiltinProtocol(domain)
    const lineage = resolveProtocolCanonicalRoot(prompt, [...promptById.values()])
    if ('message' in lineage) throw new BackupError('promptPreferences.activeProtocolOverrideByDomain.' + domain + ' 的 baseProtocol lineage 非法：' + lineage.code + '：' + lineage.message)
    if (!baseProtocol || lineage.canonicalId !== baseProtocol.id) throw new BackupError('promptPreferences.activeProtocolOverrideByDomain.' + domain + ' 的 baseProtocol lineage 非法：canonical domain 不匹配')
  }
}

/**
 * Strict per-card validation for a V7 package. A card that cannot be validated is named so
 * the user knows exactly which one to remove; duplicate ids or two cards pointing at the
 * same assistant message reject the WHOLE package (the store's unique index would otherwise
 * fail mid-transaction).
 */
function validateV7StudyCards(input: Record<string, any>): void {
  const raw = input.studyCards
  if (!Array.isArray(raw)) throw new BackupError('v7 备份缺少 studyCards 数组')
  const ids = new Set<string>()
  const sourceMessages = new Set<string>()
  raw.forEach((card, index) => {
    let validated
    try {
      validated = validateStudyCard(card)
    } catch (error) {
      const id = isObj(card) && typeof card.id === 'string' ? card.id : '#' + index
      throw new BackupError('学习卡片不合法（' + String(id).slice(0, 8) + '）：' + (error instanceof Error ? error.message : String(error)))
    }
    if (ids.has(validated.id)) throw new BackupError('备份中存在重复的学习卡片 id：' + validated.id.slice(0, 8))
    ids.add(validated.id)
    if (sourceMessages.has(validated.source.assistantMessageId)) throw new BackupError('备份中存在指向同一条 AI 回复的重复学习卡片：' + validated.source.assistantMessageId.slice(0, 8))
    sourceMessages.add(validated.source.assistantMessageId)
  })
  if (input.studyCardPreferences !== undefined && !isObj(input.studyCardPreferences)) throw new BackupError('studyCardPreferences 非法')
}

export function parseAndValidate(input: unknown): Backup {  if (!isObj(input)) throw new BackupError('不是一个有效的备份对象')
  if (input.format !== BACKUP_FORMAT && input.format !== LEGACY_BACKUP_FORMAT) throw new BackupError('格式不匹配：不是本产品的备份文件（支持 ' + BACKUP_FORMAT + ' 与 ' + LEGACY_BACKUP_FORMAT + '）')
  if (input.version !== 1 && input.version !== 2 && input.version !== 3 && input.version !== 4 && input.version !== 5 && input.version !== 6 && input.version !== 7) throw new BackupError('版本不支持：当前仅支持 v1 / v2 / v3 / v4 / v5 / v6 / v7')
  const isV3 = input.version >= 3
  const isV4 = input.version >= 4
  const isV6 = input.version >= 6
  const isV7 = input.version === 7
  if (!Array.isArray(input.conversations)) throw new BackupError('缺少 conversations 数组')
  if (!Array.isArray(input.annotations)) throw new BackupError('缺少 annotations 数组')
  if (!Array.isArray(input.attachments)) throw new BackupError('缺少 attachments 数组')
  // V7 study cards: validated individually, and the whole package is rejected when two
  // cards collide on id or on the unique source message (never a partial import).
  if (isV7) validateV7StudyCards(input)

  const settings = isObj(input.settings) ? input.settings : {}
  if (settings.apiBaseUrl !== undefined && !isStr(settings.apiBaseUrl)) throw new BackupError('settings.apiBaseUrl 必须是字符串')
  if (settings.model !== undefined && !isStr(settings.model)) throw new BackupError('settings.model 必须是字符串')
  // v1.2.0: visionCapability must be one of the known values, else the backup is invalid.
  if ((settings as any).visionCapability !== undefined && (settings as any).visionCapability !== 'auto' && (settings as any).visionCapability !== 'supports-image' && (settings as any).visionCapability !== 'text-only') throw new BackupError('settings.visionCapability 非法')
  if ((settings as any).pdfNavigationMode !== undefined && !isPdfNavigationMode((settings as any).pdfNavigationMode)) throw new BackupError('settings.pdfNavigationMode 非法')
  if ((settings as any).uiLanguage !== undefined && (settings as any).uiLanguage !== 'zh-CN' && (settings as any).uiLanguage !== 'en') throw new BackupError('settings.uiLanguage 非法')
  if ((settings as any).webSearchEnabled !== undefined && typeof (settings as any).webSearchEnabled !== 'boolean') throw new BackupError('settings.webSearchEnabled must be a boolean')
  for (const key of ['firecrawlWebSearchEnabled', 'deepseekWebSearchEnabled'] as const) if (settings[key] !== undefined && typeof settings[key] !== 'boolean') throw new BackupError('invalid '+key)
  for (const key of ['chineseSpeechRate','englishSpeechRate']) {
    const rate = (settings as any)[key]
    if (rate !== undefined && (!isNum(rate) || rate < 0.5 || rate > 2)) throw new BackupError('settings.' + key + ' must be between 0.5 and 2')
  }
  if (settings.userLocation !== undefined && (typeof settings.userLocation !== 'string' || settings.userLocation.length>160)) throw new BackupError('invalid userLocation')
  for (const key of ['userMetadataEnabled', 'autoTitleEnabled', 'readUrlEnabled', 'nativeDeepSeekProxy'] as const) if (settings[key] !== undefined && typeof settings[key] !== 'boolean') throw new BackupError('invalid '+key)
  if (settings.speechVoice !== undefined && !['stella','tide'].includes(settings.speechVoice)) throw new BackupError('invalid speechVoice')
  if (settings.speechApiUrl !== undefined && typeof settings.speechApiUrl !== 'string') throw new BackupError('invalid speechApiUrl')
  if (settings.highlightSpokenSelection !== undefined && typeof settings.highlightSpokenSelection !== 'boolean') throw new BackupError('invalid highlightSpokenSelection')
  if (settings.speechLoop !== undefined && typeof settings.speechLoop !== 'boolean') throw new BackupError('invalid speechLoop')
  if (settings.speechRepeatCount !== undefined && (!isInt(settings.speechRepeatCount) || settings.speechRepeatCount<1 || settings.speechRepeatCount>10)) throw new BackupError('settings.speechRepeatCount must be an integer between 1 and 10')
  if (settings.rememberReadingPosition !== undefined && typeof settings.rememberReadingPosition !== 'boolean') throw new BackupError('settings.rememberReadingPosition must be boolean')
  if ((settings as any).documentSort !== undefined && !isDocumentSortKey((settings as any).documentSort)) throw new BackupError('settings.documentSort 非法')
  if ((settings as any).productGuideSeenVersion !== undefined && !isStr((settings as any).productGuideSeenVersion)) throw new BackupError('settings.productGuideSeenVersion 非法')
  if ((settings as any).lastConversationId !== undefined && !isStr((settings as any).lastConversationId)) throw new BackupError('settings.lastConversationId 非法')
  if ((settings as any).layoutPreferences !== undefined && !isObj((settings as any).layoutPreferences)) throw new BackupError('settings.layoutPreferences 非法')
  if (settings.vocabularyStudy !== undefined) {
    try { parseVocabularyStudy(settings.vocabularyStudy) }
    catch { throw new BackupError('settings.vocabularyStudy 非法') }
  }
  if (settings.companionWorkspace !== undefined) {
    try { parseCompanion(settings.companionWorkspace) }
    catch { throw new BackupError('settings.companionWorkspace 非法') }
  }

  const convIds = new Set<string>()
  const attIds = new Set<string>()
  const messageIds = new Map<string, Set<string>>()

  for (const c of input.conversations) {
    if (!isObj(c) || !isNonEmptyStr(c.id)) throw new BackupError('conversation 缺少合法的 id')
    if (!isStr(c.title)) throw new BackupError('conversation.title 必须是字符串')
    if (!isNum(c.createdAt) || !isNum(c.updatedAt)) throw new BackupError('conversation 时间戳必须是数字')
    for (const field of ['pinnedAt', 'archivedAt'] as const) {
      if (c[field] !== undefined && (!isInt(c[field]) || c[field] < 0)) throw new BackupError('conversation.' + field + ' 时间戳非法')
    }
    if (!Array.isArray(c.messages)) throw new BackupError('conversation 缺少 messages 数组')
    convIds.add(c.id)
    const mids = new Set<string>()
    for (const m of c.messages) {
      if (!isObj(m) || !isNonEmptyStr(m.id)) throw new BackupError('message 缺少合法的 id')
      if (!VALID_ROLES.has(m.role)) throw new BackupError('message.role 必须是 user / assistant')
      if (!isStr(m.content)) throw new BackupError('message.content 必须是字符串')
      if (!Array.isArray(m.images) || !m.images.every(isStr)) throw new BackupError('message.images 必须是字符串数组')
      if (!isNum(m.createdAt) || !isNum(m.updatedAt)) throw new BackupError('message 时间戳必须是数字')
      validatePersistedMessageGenerationState(m, 'root message')
      validateMessagePromptMetadata(m)
      if (m.pdfContexts !== undefined) validatePdfContexts(m.pdfContexts)
      if (m.pdfContext !== undefined) validatePdfContext(m.pdfContext)
      mids.add(m.id)
    }
    messageIds.set(c.id, mids)
  }

  for (const at of input.attachments) {
    if (!isObj(at) || !isNonEmptyStr(at.id)) throw new BackupError('attachment 缺少合法的 id')
    if (!isObj(at.meta) || at.meta.id !== at.id) throw new BackupError('attachment.meta.id 必须与 at.id 一致')
    if (at.meta.transcript !== undefined && !validTranscript(at.meta.transcript)) throw new BackupError('attachment.transcript 非法')
    if (at.meta.ocr !== undefined && (!validOcrPage(at.meta.ocr) || at.meta.source?.type !== 'pdf-page')) throw new BackupError('attachment.ocr 非法')
    if (at.meta.materialOcr !== undefined && !validOcrPage(at.meta.materialOcr)) throw new BackupError('attachment.materialOcr 非法')
    if (!isStr(at.mimeType) || !/^image\//.test(at.mimeType)) throw new BackupError('attachment.mimeType 非法')
    if (!isBase64(at.data)) throw new BackupError('attachment.data 不是合法的 base64')
    attIds.add(at.id)
  }

  for (const a of input.annotations) {
    if (!isObj(a) || !isNonEmptyStr(a.id)) throw new BackupError('annotation 缺少合法的 id')
    if (a.version !== ANNOTATION_VERSION) throw new BackupError('annotation.version 非法')
    if (!isNonEmptyStr(a.conversationId)) throw new BackupError('annotation.conversationId 非法')
    if (!isNonEmptyStr(a.messageId)) throw new BackupError('annotation.messageId 非法')
    if (!convIds.has(a.conversationId)) throw new BackupError('annotation 引用了不存在的会话')
    const mids = messageIds.get(a.conversationId) ?? new Set<string>()
    if (!mids.has(a.messageId)) throw new BackupError('annotation 引用了不存在的消息')
    if (!isObj(a.target)) throw new BackupError('annotation.target 非法')
    const t = a.target
    if (!VALID_ANNOT_TYPES.has(t.type)) throw new BackupError('annotation.target.type 不在支持集合')
    if (t.type === 'text') {
      if (!isObj(t.anchor) || !VALID_ANCHOR_SCOPES.has(t.anchor.scope)) throw new BackupError('text 标注 anchor 非法')
      if (t.anchor.scope === 'block' && !isNonEmptyStr(t.anchor.blockId)) throw new BackupError('block anchor 缺少 blockId')
      if (t.anchor.scope === 'table-cell') {
        if (!isNonEmptyStr(t.anchor.tableId) || !isNum(t.anchor.row) || !isNum(t.anchor.column)) throw new BackupError('table-cell anchor 非法')
      }
      if (!isNum(t.start) || !isNum(t.end) || t.start < 0 || t.end < t.start) throw new BackupError('text 标注 start/end 非法')
      if (!isObj(t.quote) || !isStr(t.quote.exact)) throw new BackupError('text 标注 quote 非法')
    } else if (t.type === 'table') {
      if (!isNonEmptyStr(t.tableId)) throw new BackupError('table 标注缺少 tableId')
    } else if (t.type === 'table-cells') {
      if (!isNonEmptyStr(t.tableId)) throw new BackupError('table-cells 标注缺少 tableId')
      if (!isObj(t.bounds)) throw new BackupError('table-cells 标注缺少 bounds')
      const b = t.bounds
      if (!isNum(b.rowStart) || !isNum(b.rowEnd) || !isNum(b.columnStart) || !isNum(b.columnEnd)) throw new BackupError('table-cells bounds 非法')
      if (b.rowStart < 0 || b.columnStart < 0 || b.rowEnd < b.rowStart || b.columnEnd < b.columnStart) throw new BackupError('table-cells bounds 越界')
    } else if (t.type === 'math') {
      if (!isNonEmptyStr(t.mathId) || !VALID_MATH_KINDS.has(t.mathKind)) throw new BackupError('math 标注非法')
    }
  }

  for (const c of input.conversations) {
    for (const m of c.messages) {
      for (const img of m.images) {
        if (!attIds.has(img)) throw new BackupError('message 引用了不存在的附件：' + String(img).slice(0, 8))
      }
    }
  }
  for (const id of companionImageIds(settings.companionWorkspace as Companion | undefined)) {
    if (!attIds.has(id)) throw new BackupError('陪伴会话引用了不存在的照片：' + id.slice(0, 8))
  }
  const rawProjects = (input as { projects?: unknown }).projects
  const projectIds = new Set<string>()
  if (rawProjects !== undefined) {
    if (!Array.isArray(rawProjects)) throw new BackupError('projects 必须是数组')
    for (const project of rawProjects) {
      if (!isReaderProject(project) || projectIds.has(project.id) || project.attachmentIds.some(id => !attIds.has(id))) throw new BackupError('项目资料索引非法')
      projectIds.add(project.id)
    }
  }
  for (const chat of input.conversations) {
    if (chat.projectId !== undefined && !projectIds.has(chat.projectId)) throw new BackupError('会话引用了不存在的项目')
  }
  // V3/V4: validate persisted Draft user data + appearance (referenced attachments must exist).
  if (isV3 || isV4) {
    const app = (input as BackupV3).appearance
    if (!VALID_APPEARANCE.has(app)) throw new BackupError('appearance 必须是 system / light / dark')
    const drafts = (input as BackupV3).drafts
    if (!Array.isArray(drafts)) throw new BackupError('缺少 drafts 数组')
    const draftIds = new Set<string>()
    for (const d of drafts) {
      if (!isObj(d)) throw new BackupError('draft 对象非法')
      if (!isNonEmptyStr(d.conversationId)) throw new BackupError('draft.conversationId 非法')
      if (draftIds.has(d.conversationId)) throw new BackupError('draft conversationId 重复：' + d.conversationId.slice(0, 8))
      draftIds.add(d.conversationId)
      if (!convIds.has(d.conversationId)) throw new BackupError('draft 引用了不存在的会话：' + d.conversationId.slice(0, 8))
      if (!isStr(d.text)) throw new BackupError('draft.text 必须是字符串')
      if (!Array.isArray(d.imageIds) || !d.imageIds.every(isStr)) throw new BackupError('draft.imageIds 必须是字符串数组')
      validateMaterialModes(d.materialModes, d.imageIds)
      for (const img of d.imageIds) {
        if (!attIds.has(img)) throw new BackupError('draft 引用了不存在的附件：' + String(img).slice(0, 8))
      }
    }
  }

  if (isV6) {
    for (const c of input.conversations) {
      if (!Array.isArray(c.promptTransitions)) throw new BackupError('v6 conversation.promptTransitions 必须是数组')
      const issues = getPromptTransitionIssues(c.promptTransitions, c.messages.map((m: any) => m.id))
      if (issues.length > 0) throwPromptMetadataIssue('conversation ' + c.id + '.promptTransitions', issues[0])
      for (const [index, transition] of c.promptTransitions.entries()) {
        if (transition?.snapshot?.kind !== 'conversation-mode') throw new BackupError('conversation ' + c.id + '.promptTransitions[' + index + '].snapshot.kind 必须是 conversation-mode')
      }
    }
  } else {
    for (const c of input.conversations) {
      if (c.promptTransitions !== undefined) {
        const issues = getPromptTransitionIssues(c.promptTransitions, c.messages.map((m: any) => m.id))
        if (issues.length > 0) throwPromptMetadataIssue('conversation ' + c.id + '.promptTransitions', issues[0])
        for (const [index, transition] of c.promptTransitions.entries()) {
          if (transition?.snapshot?.kind !== 'conversation-mode') throw new BackupError('conversation ' + c.id + '.promptTransitions[' + index + '].snapshot.kind 必须是 conversation-mode')
        }
      }
    }
  }
  if (isV4) validateV4BranchesAndArtifacts(input as BackupV4, input.conversations, input.attachments, isV6)
  if (isV6) validateV6PromptData(input as BackupV6)
  validateDocuments(input)
  validateDocumentNotes(input)
  return input as Backup
}


function validateV4BranchesAndArtifacts(input: BackupV4, conversations: any[], attachments: any[], requireV2Metadata = false): void {
  if (!Array.isArray(input.branches)) throw new BackupError('缺少 branches 数组')
  if (!Array.isArray(input.branchDrafts)) throw new BackupError('缺少 branchDrafts 数组')
  if (!Array.isArray(input.artifacts)) throw new BackupError('缺少 artifacts 数组')
  if (!Array.isArray(input.activeBranches)) throw new BackupError('缺少 activeBranches 数组')
  const attIds = new Set<string>(); for (const at of attachments) attIds.add(at.id)
  const convById = new Map<string, any>(); for (const c of conversations) convById.set(c.id, c)

  const branchIds = new Set<string>()
  const branchesByConv = new Map<string, ConversationBranch[]>()
  for (const b of input.branches) {
    if (!isObj(b) || !isNonEmptyStr(b.id)) throw new BackupError('branch 缺少合法的 id')
    if (branchIds.has(b.id)) throw new BackupError('branch id 重复：' + String(b.id).slice(0, 8))
    branchIds.add(b.id)
    if (!isNonEmptyStr(b.conversationId)) throw new BackupError('branch.conversationId 非法')
    if (!convById.has(b.conversationId)) throw new BackupError('branch 引用了不存在的会话：' + String(b.conversationId).slice(0, 8))
    if (!isStr(b.title)) throw new BackupError('branch.title 非法')
    if (!isNum(b.createdAt) || !isNum(b.updatedAt)) throw new BackupError('branch 时间戳非法')
    if (!isNonEmptyStr(b.forkMessageId)) throw new BackupError('branch.forkMessageId 非法')
    if (b.parentBranchId !== undefined && !isNonEmptyStr(b.parentBranchId)) throw new BackupError('branch.parentBranchId 非法')
    if (!Array.isArray(b.messages)) throw new BackupError('branch.messages 必须是数组')
    const locals = new Set<string>()
    for (const m of b.messages) {
      if (!isObj(m) || !isNonEmptyStr(m.id)) throw new BackupError('branch message 缺少合法的 id')
      if (!VALID_ROLES.has(m.role)) throw new BackupError('branch message.role 非法')
      if (!isStr(m.content)) throw new BackupError('branch message.content 非法')
      if (!Array.isArray(m.images) || !m.images.every(isStr)) throw new BackupError('branch message.images 非法')
      if (!isNum(m.createdAt) || !isNum(m.updatedAt)) throw new BackupError('branch message 时间戳非法')
      validatePersistedMessageGenerationState(m, 'branch message')
      validateMessagePromptMetadata(m)
      if (m.pdfContexts !== undefined) validatePdfContexts(m.pdfContexts)
      if (m.pdfContext !== undefined) validatePdfContext(m.pdfContext)
      if (locals.has(m.id)) throw new BackupError('branch message.id 重复')
      locals.add(m.id)
      for (const img of m.images) if (!attIds.has(img)) throw new BackupError('branch message 引用了不存在的附件：' + String(img).slice(0, 8))
    }
    const arr = branchesByConv.get(b.conversationId) ?? []
    arr.push(b as ConversationBranch)
    branchesByConv.set(b.conversationId, arr)
  }

  // Never restore a corrupt branch graph: validate integrity per conversation.
  for (const [convId, convBranches] of branchesByConv) {
    const conv = convById.get(convId)
    const diags = validateBranchGraph(conv, convBranches)
    if (diags.length > 0) throw new BackupError('分支图不完整：' + diags[0].code + '（分支 ' + String(convBranches[0]?.id ?? '').slice(0, 8) + '）')
    for (const branch of convBranches) {
      if (requireV2Metadata && !Array.isArray(branch.promptTransitions)) throw new BackupError('v6 branch.promptTransitions 必须是数组')
      if (branch.promptTransitions !== undefined) {
        const effectiveIds = buildEffectiveMessageIds(conv, convBranches, branch.id)
        if (!effectiveIds) throw new BackupError('分支 promptTransitions 无法解析有效消息路径')
        const issues = getPromptTransitionIssues(branch.promptTransitions, effectiveIds)
        if (issues.length > 0) throwPromptMetadataIssue('branch ' + branch.id + '.promptTransitions', issues[0])
        for (const [index, transition] of branch.promptTransitions.entries()) {
          if (transition?.snapshot?.kind !== 'conversation-mode') throw new BackupError('branch ' + branch.id + '.promptTransitions[' + index + '].snapshot.kind 必须是 conversation-mode')
        }
      }
    }
  }

  const draftBranchIds = new Set<string>()
  for (const d of input.branchDrafts) {
    if (!isObj(d) || !isNonEmptyStr(d.branchId)) throw new BackupError('branchDraft.branchId 非法')
    if (!branchIds.has(d.branchId)) throw new BackupError('branchDraft 引用了不存在的分支')
    if (draftBranchIds.has(d.branchId)) throw new BackupError('branchDraft branchId 重复')
    draftBranchIds.add(d.branchId)
    if (!isStr(d.text)) throw new BackupError('branchDraft.text 必须是字符串')
    if (!Array.isArray(d.imageIds) || !d.imageIds.every(isStr)) throw new BackupError('branchDraft.imageIds 非法')
    validateMaterialModes(d.materialModes, d.imageIds)
    for (const img of d.imageIds) if (!attIds.has(img)) throw new BackupError('branchDraft 引用了不存在的附件：' + String(img).slice(0, 8))
  }

  // Artifacts are self-contained via their frozen snapshot; they may reference a deleted source.
  const artifactIds = new Set<string>()
  for (const a of input.artifacts) {
    if (!isObj(a) || !isNonEmptyStr(a.id)) throw new BackupError('artifact 缺少合法的 id')
    if (artifactIds.has(a.id)) throw new BackupError('artifact id 重复')
    artifactIds.add(a.id)
    const va = validateArtifact(a)
    if (!va) throw new BackupError('artifact 形状不合法')
    // Only a PRESENT quiz payload must be structurally valid. A non-ready quiz (draft /
    // generating / error) may carry no quiz yet — validateArtifact already rejects a ready
    // quiz missing its payload, so guard against undefined here to avoid a hard import crash.
    if (va.kind === 'quiz' && va.quiz !== undefined) { try { validateQuizDocument(va.quiz) } catch { throw new BackupError('artifact quiz 结构不合法') } }
    if (a.promptBundle !== undefined) validateArtifactPromptBundle(a.promptBundle, va.kind)
  }

  for (const ab of input.activeBranches) {
    if (!isObj(ab) || !isNonEmptyStr(ab.conversationId) || !isNonEmptyStr(ab.branchId)) throw new BackupError('activeBranch 非法')
    const convBranches = branchesByConv.get(ab.conversationId)
    if (!convBranches || !convBranches.some((b) => b.id === ab.branchId)) throw new BackupError('activeBranch 引用了不存在的分支')
  }
}

function base64ToBlob(data: string, mime: string): Blob {
  const bin = atob(data)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime || 'application/octet-stream' })
}

// After an import there is NO live generation ownership. A backup taken mid-generation would
// otherwise resurrect as a permanent "正在生成……" spinner with nothing driving it. Map any
// generating artifact to a recoverable error, preserving any existing content / quiz / raw output.
function restoreArtifacts(artifacts: StudyArtifact[]): StudyArtifact[] {
  return artifacts.map((a) => {
    if (a.status !== 'generating') return a
    return {
      ...a,
      status: 'error',
      error: '备份时该学习成果仍在生成，恢复后需要重新生成。',
      ...(a.generatedContent !== undefined ? { generatedContent: a.generatedContent } : {}),
    }
  })
}

// Staged restore (Stage 9.4D): decodes + stages new binary objects, commits metadata in ONE
// idbReplaceAll transaction, then cleans up old OPFS refs best-effort. A failure at ANY step
// leaves the existing data intact (staged OPFS files deleted, old IDB untouched).
export async function restoreBackup(backup: Backup, binaries?: {
  attachments: Map<string, Uint8Array | StoredBinary>
  documents: Map<string, Uint8Array | StoredBinary>
}): Promise<void> {
  // Validate all metadata, including prompt namespace/preferences, before any
  // binary is staged or the existing durable database can be replaced.
  try { backup = parseAndValidate(backup) }
  catch (error) {
    // Streaming callers transfer ownership of every staged ref to restoreBackup.
    // Even an unexpected second-pass validation failure must not orphan them.
    for (const source of [...(binaries?.attachments.values() ?? []), ...(binaries?.documents.values() ?? [])]) {
      if (!(source instanceof Uint8Array) && source.storage === 'opfs') { try { await deleteBinary(source) } catch { /* orphan */ } }
    }
    throw error
  }
  const v2 = 'documents' in backup ? (backup as BackupV2) : null;
  const v6 = backup.version >= 6 ? (backup as BackupV6) : null;
  const v7 = backup.version === 7 ? (backup as BackupV7) : null;
  // V1-V6 packages simply have no cards (studyCards = []), and the old local card set is
  // replaced exactly like every other store.
  const studyCards = (v7?.studyCards ?? []).map(card => validateStudyCard(card));
  const studyCardPageRefs = buildStudyCardPageRefs(studyCards);
  const staged: { ref: StoredBinary; path: string | null }[] = [];
  const oldRefs: StoredBinary[] = [];
  try {
    // A. Decode + stage each attachment binary to a UNIQUE new path (never overwrite).
    const attachRows: any[] = [];
    for (const at of backup.attachments) {
      const source = binaries?.attachments.get(at.id)
      const ref = source && !(source instanceof Uint8Array)
        ? source
        : await persistBinary('attachments', at.id, source
          ? new Blob([source as unknown as BlobPart], { type: at.mimeType || at.meta.mimeType || 'application/octet-stream' })
          : base64ToBlob(at.data, at.mimeType || at.meta.mimeType), { mimeType: at.mimeType || at.meta.mimeType });
      binaries?.attachments.delete(at.id)
      if (ref.storage === 'opfs') staged.push({ ref, path: ref.path });
      attachRows.push({ id: at.id, meta: at.meta as Attachment, binary: ref, recordVersion: 2 });
    }
    // B. Stage each document binary (metadata preserved; sourceBlob dropped from meta).
    const documentsArray = v2 ? v2.documents : [];
    const documentRows: any[] = [];
    for (const d of documentsArray) {
      const source = binaries?.documents.get(d.id)
      const ref = source && !(source instanceof Uint8Array)
        ? source
        : await persistBinary('documents', d.id, source
          ? new Blob([source as unknown as BlobPart], { type: d.mimeType || 'application/pdf' })
          : base64ToBlob(d.data, d.mimeType), { mimeType: d.mimeType });
      binaries?.documents.delete(d.id)
      if (ref.storage === 'opfs') staged.push({ ref, path: ref.path });
      // recordVersion 3 + lastReadAt backfill (old backups lack the field).
      const lastReadAt = (typeof d.meta.lastReadAt === 'number') ? d.meta.lastReadAt : (typeof d.meta.updatedAt === 'number' ? d.meta.updatedAt : (typeof d.meta.createdAt === 'number' ? d.meta.createdAt : 0));
      const bookmarkRangePreferences = sanitizeBookmarkRangePreferences(d.meta.chapters, d.meta.bookmarkRangePreferences)
      documentRows.push({ ...d.meta, ...(bookmarkRangePreferences ? { bookmarkRangePreferences } : {}), lastReadAt, source: ref, recordVersion: 3 });
    }
    // C. Build replacement metadata records pointing at the NEW binary refs.
    const settings = [
      { key: 'apiBaseUrl', value: backup.settings?.apiBaseUrl || 'https://api.deepseek.com' },
      { key: 'model', value: resolveStoredModel(backup.settings?.model, backup.settings?.apiBaseUrl) },
      { key: 'customSystemPrompt', value: backup.settings?.customSystemPrompt || '' },
      { key: 'customSystemPromptEnabled', value: backup.settings?.customSystemPromptEnabled ? 'true' : 'false' },
      { key: 'apiKey', value: '' },
      { key: 'speechApiKey', value: '' },
      { key: 'speechApiUrl', value: backup.settings?.speechApiUrl || '' },
      {key:'apiProfiles',value:JSON.stringify(parseProfiles(backup.settings?.apiProfiles).map(p=>({...p,config:{...p.config,apiKey:'',speechApiKey:''}})))},
      {key:'activeApiProfileId',value:typeof backup.settings?.activeApiProfileId==='string'?backup.settings.activeApiProfileId:''},
      {key:'userLocation',value:backup.settings?.userLocation || ''},
      {key:'userMetadataEnabled',value:String(backup.settings?.userMetadataEnabled!==false)},
      {key:'autoTitleEnabled',value:String(backup.settings?.autoTitleEnabled!==false)},
      {key:'readUrlEnabled',value:String(backup.settings?.readUrlEnabled!==false)},
      {key:'nativeDeepSeekProxy',value:String(backup.settings?.nativeDeepSeekProxy===true)},
      { key: 'speechVoice', value: backup.settings?.speechVoice || 'stella' },
      // v1.1.3: restore saved reusable custom actions (settings KV). Missing field in an old
      // backup -> empty (no custom actions), never an error.
      { key: 'customArtifactActions', value: (backup.settings as { customArtifactActions?: unknown } | undefined)?.customArtifactActions || [] },
      // v1.2.0: restore the vision capability (old backups lack it -> default 'auto').
      { key: 'visionCapability', value: (backup.settings as { visionCapability?: unknown } | undefined)?.visionCapability || 'auto' },
      { key: 'pdfNavigationMode', value: isPdfNavigationMode((backup.settings as { pdfNavigationMode?: unknown } | undefined)?.pdfNavigationMode) ? (backup.settings as { pdfNavigationMode: string }).pdfNavigationMode : 'paged' },
      { key: 'uiLanguage', value: (backup.settings as { uiLanguage?: unknown } | undefined)?.uiLanguage === 'en' ? 'en' : 'zh-CN' },
      { key: 'webSearchEnabled', value: backup.settings?.webSearchEnabled === true ? 'true' : 'false' },
      { key: 'firecrawlWebSearchEnabled', value: backup.settings?.firecrawlWebSearchEnabled === false ? 'false' : 'true' },
      { key: 'deepseekWebSearchEnabled', value: backup.settings?.deepseekWebSearchEnabled === false ? 'false' : 'true' },
      { key: 'chineseSpeechRate', value: String(backup.settings?.chineseSpeechRate ?? 1) },
      { key: 'englishSpeechRate', value: String(backup.settings?.englishSpeechRate ?? 0.9) },
      { key: 'highlightSpokenSelection', value: String(backup.settings?.highlightSpokenSelection === true) },
      { key: 'speechLoop', value: String(backup.settings?.speechLoop === true) },
      { key: 'speechRepeatCount', value: String(backup.settings?.speechRepeatCount ?? 3) },
      { key: 'rememberReadingPosition', value: backup.settings?.rememberReadingPosition === false ? 'false' : 'true' },
      { key: LAYOUT_PREFERENCES_KEY, value: normalizeLayoutPreferences((backup.settings as { layoutPreferences?: unknown } | undefined)?.layoutPreferences) },
      ...(backup.settings?.vocabularyStudy ? [{ key: VOCABULARY_STUDY_KEY, value: parseVocabularyStudy(backup.settings.vocabularyStudy) }] : []),
      ...(backup.settings?.companionWorkspace ? [{ key: COMPANION_KEY, value: parseCompanion(backup.settings.companionWorkspace) }] : []),
      { key: 'productGuideSeenVersion', value: typeof (backup.settings as { productGuideSeenVersion?: unknown } | undefined)?.productGuideSeenVersion === 'string' ? (backup.settings as { productGuideSeenVersion: string }).productGuideSeenVersion : '' },
      { key: 'lastConversationId', value: typeof (backup.settings as { lastConversationId?: unknown } | undefined)?.lastConversationId === 'string' && backup.conversations.some(conversation => conversation.id === (backup.settings as { lastConversationId: string }).lastConversationId) ? (backup.settings as { lastConversationId: string }).lastConversationId : '' },
      // V3: restore the appearance + every persisted Draft row (unsent user data). The API
      // Key is NEVER restored (always empty). Draft rows re-create the unsent composer state.
      { key: PROJECTS_KEY, value: readProjectRecords((backup as BackupV7).projects) },
      { key: 'appearance', value: (backup as BackupV3).appearance || 'system' },
      // V6: prompt preferences are one durable snapshot. Legacy backups reset to the
      // current defaults rather than inheriting preferences from the old local database.
      { key: 'promptPreferences', value: v6?.promptPreferences ?? DEFAULT_PROMPT_PREFERENCES },
      // V7: the card list preference is a rebuildable UI preference; an older package
      // resets it instead of inheriting the previous local choice.
      { key: STUDY_CARD_PREFERENCES_KEY, value: v7?.studyCardPreferences ?? {} },
      ...((backup as BackupV3).drafts || []).map((d: BackupDraft) => ({ key: 'draft:' + d.conversationId, value: { version: 1, text: d.text, imageIds: d.imageIds, ...materialModesFor(d.imageIds, d.materialModes) } })),
      ...((backup as BackupV4).branchDrafts || []).map((d: BackupBranchDraft) => ({ key: 'draft-branch:' + d.branchId, value: { version: 1, text: d.text, imageIds: d.imageIds, ...materialModesFor(d.imageIds, d.materialModes) } })),
      ...((backup as BackupV4).activeBranches || []).map((ab: BackupActiveBranch) => ({ key: 'activeBranch:' + ab.conversationId, value: ab.branchId })),
    ];
    // D. Snapshot OLD opfs refs for post-success cleanup.
    const oldDocs = await oldDocumentRefs();
    const oldAtts = await oldAttachmentRefs();
    oldRefs.push(...oldDocs, ...oldAtts);
    // E. One atomic IDB replacement.
    const conversations = backup.conversations.map(normalizeConversationPdfContexts)
    const branches = ((backup as BackupV4).branches || []).map(branch => ({ ...branch, messages: branch.messages.map(normalizeMessagePdfContexts) }))
    await idbReplaceAll({ settings, conversations, attachments: attachRows, annotations: backup.annotations as Annotation[], documents: documentRows, documentNotes: (backup as BackupV5).documentNotes || [], conversationBranches: branches, artifacts: restoreArtifacts((backup as BackupV4).artifacts || []), prompts: v6?.prompts || [], studyCards, studyCardPageRefs });
  } catch (e) {
    // Rollback: delete every staged OPFS file. Old IDB is untouched.
    for (const s of staged) { if (s.path) { try { await deleteBinary(s.ref) } catch { /* orphan */ } } }
    // A streaming ZIP parser may already have staged entries that this loop had not
    // reached yet. They are still owned by the failed restore and must not leak in OPFS.
    for (const source of [...(binaries?.attachments.values() ?? []), ...(binaries?.documents.values() ?? [])]) {
      if (!(source instanceof Uint8Array) && source.storage === 'opfs') { try { await deleteBinary(source) } catch { /* orphan */ } }
    }
    throw e;
  }
  clearReadingPositions()
  // F. Post-success cleanup of old OPFS refs (best-effort; only orphans, never new data).
  for (const old of oldRefs) { if (old.storage === 'opfs') { try { await deleteBinary(old) } catch { /* orphan */ } } }
  if (isDocumentSortKey((backup.settings as { documentSort?: unknown } | undefined)?.documentSort)) saveSortPreference((backup.settings as { documentSort: any }).documentSort)
}

async function oldDocumentRefs(): Promise<StoredBinary[]> {
  const rows = await idbGetAll('documents');
  return (rows as any[]).filter((r: any) => r?.source?.storage === 'opfs').map((r: any) => r.source);
}
async function oldAttachmentRefs(): Promise<StoredBinary[]> {
  const rows = await idbGetAll('attachments');
  return (rows as any[]).filter((r: any) => r?.binary?.storage === 'opfs').map((r: any) => r.binary);
}
