import { useLayoutEffect, type RefObject } from 'react'
import { studyPage, type StudyPosition } from '../engine/workspace-resume'

/** A word's top edge survives wrapping and late dictionary lookups better than scrollTop alone. */
export function useStudyPosition(panel: RefObject<HTMLDivElement | null>, batchId: string | undefined, pageKey: string) {
  useLayoutEffect(() => {
    const list = panel.current
    if (!list) return
    if (!batchId) { list.scrollTop = 0; return }
    const { saved, save } = studyPage(batchId, pageKey)
    const cards = Array.from(list.querySelectorAll<HTMLElement>('[data-word-index]'))
    const anchor = cards.find(card => Number(card.dataset.wordIndex) === saved?.index)
    let observer: MutationObserver | undefined
    let lastTop = 0
    const restore = () => {
      const offset = anchor && saved
        ? anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset
        : undefined
      list.scrollTop = offset === undefined ? saved?.top ?? 0 : list.scrollTop + offset
      lastTop = list.scrollTop
      if (!list.querySelector('[data-study-loading]')) observer?.disconnect()
    }
    // The toolbar and each definition can arrive separately. Stop as soon as the
    // last one settles or the user takes over, so later study actions never jump.
    if (saved && list.querySelector('[data-study-loading]')) {
      observer = new MutationObserver(restore)
      observer.observe(list, { subtree: true, attributeFilter: ['data-study-loading'] })
    }
    restore()

    let pending: Pick<StudyPosition, 'index' | 'offset' | 'top'> | undefined
    let timer: number | undefined
    const flush = () => {
      window.clearTimeout(timer)
      if (pending) save(pending)
      pending = undefined
    }
    const capture = () => {
      const top = Math.max(0, list.scrollTop)
      if (top === lastTop || !list.clientHeight) return
      observer?.disconnect()
      lastTop = top
      const edge = list.getBoundingClientRect().top
      const card = cards.find(item => item.getBoundingClientRect().bottom > edge)
      if (!card) return
      pending = { index: Number(card.dataset.wordIndex), offset: card.getBoundingClientRect().top - edge, top }
      window.clearTimeout(timer)
      timer = window.setTimeout(flush, 160)
    }
    const hide = () => { capture(); flush() }
    const onVisibility = () => { if (document.hidden) hide() }
    list.addEventListener('scroll', capture, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', hide)
    return () => {
      observer?.disconnect()
      list.removeEventListener('scroll', capture)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', hide)
      // React may already have replaced the cards with those of the next page.
      flush()
    }
  }, [panel, batchId, pageKey])
}
