const STORAGE_KEY = 'ai-reader:workspace-resume:v1'

export const featureOptions = [
  { id: 'chat', zh: '对话', en: 'Chat' },
  { id: 'reading', zh: '阅读', en: 'Reading' },
  { id: 'vocabulary', zh: '背词', en: 'Vocabulary' },
  { id: 'companion', zh: '陪伴', en: 'Companion' },
] as const

type FeatureId = (typeof featureOptions)[number]['id']
type GalleryPage = { attachmentId: string; index: number }
export type StudyPosition = { batchId: string; pageKey: string; index: number; offset: number; top: number }
type WorkspaceResume = { feature: FeatureId; galleryPages: Record<string, GalleryPage>; studyPositions: StudyPosition[] }
let studyRevision = 0

function readResume(): WorkspaceResume {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    const feature = featureOptions.find(option => option.id === saved?.feature)?.id ?? 'chat'
    const galleryPages = saved?.galleryPages
    const studyPositions = Array.isArray(saved?.studyPositions) ? saved.studyPositions.filter((item: StudyPosition) =>
      typeof item?.batchId === 'string' && typeof item.pageKey === 'string' && Number.isSafeInteger(item.index)
      && Number.isFinite(item.offset) && Number.isFinite(item.top) && item.top > 0) : []
    return {
      feature, studyPositions,
      galleryPages: galleryPages && typeof galleryPages === 'object' && !Array.isArray(galleryPages) ? galleryPages : {},
    }
  } catch { return { feature: 'chat', galleryPages: {}, studyPositions: [] } }
}

function saveResume(resume: WorkspaceResume) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(resume)) } catch { /* Navigation also works without storage. */ }
}

export function loadFeature(): FeatureId { return readResume().feature }
export function saveFeature(feature: FeatureId) { saveResume({ ...readResume(), feature }) }

export function loadGalleryPage(scope: string): GalleryPage | undefined {
  const page = readResume().galleryPages[scope]
  return page && typeof page.attachmentId === 'string' && Number.isSafeInteger(page.index) && page.index >= 0 ? page : undefined
}

export function saveGalleryPage(scope: string, page: GalleryPage) {
  const resume = readResume()
  const previous = Object.entries(resume.galleryPages).filter(([key]) => key !== scope).slice(0, 199)
  saveResume({ ...resume, galleryPages: Object.fromEntries([[scope, page], ...previous]) })
}

// Keep navigation separate from the potentially large study data. Never store word text.
export function studyPage(batchId: string, pageKey: string) {
  const revision = studyRevision
  const matches = (item: StudyPosition) => item.batchId === batchId && item.pageKey === pageKey
  return {
    saved: readResume().studyPositions.find(matches),
    save(position: Pick<StudyPosition, 'index' | 'offset' | 'top'>) {
      if (revision !== studyRevision) return
      const resume = readResume()
      const previous = resume.studyPositions.filter(item => !matches(item))
      if (position.top > 0) previous.unshift({ batchId, pageKey, ...position })
      saveResume({ ...resume, studyPositions: previous.slice(0, 200) })
    },
  }
}

export function forgetStudyBatch(batchId: string) {
  studyRevision++
  const resume = readResume()
  saveResume({ ...resume, studyPositions: resume.studyPositions.filter(item => item.batchId !== batchId) })
}

export function clearWorkspaceResume() {
  studyRevision++
  try { localStorage.removeItem(STORAGE_KEY) } catch { /* Storage may be unavailable. */ }
}
