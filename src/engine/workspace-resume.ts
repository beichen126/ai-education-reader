const STORAGE_KEY = 'ai-reader:workspace-resume:v1'

export const featureOptions = [
  { id: 'chat', zh: '对话', en: 'Chat' },
  { id: 'reading', zh: '阅读', en: 'Reading' },
  { id: 'vocabulary', zh: '背词', en: 'Vocabulary' },
  { id: 'companion', zh: '陪伴', en: 'Companion' },
] as const

type FeatureId = (typeof featureOptions)[number]['id']
type GalleryPage = { attachmentId: string; index: number }
type WorkspaceResume = { feature: FeatureId; galleryPages: Record<string, GalleryPage> }

function readResume(): WorkspaceResume {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    const feature = featureOptions.find(option => option.id === saved?.feature)?.id ?? 'chat'
    const galleryPages = saved?.galleryPages
    return { feature, galleryPages: galleryPages && typeof galleryPages === 'object' && !Array.isArray(galleryPages) ? galleryPages : {} }
  } catch { return { feature: 'chat', galleryPages: {} } }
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

export function clearWorkspaceResume() {
  try { localStorage.removeItem(STORAGE_KEY) } catch { /* Storage may be unavailable. */ }
}
