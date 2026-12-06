import { useEffect, useRef } from 'react'
import { isStableBranchPoint, type Message } from '../engine/types'
import css from './branch.module.css'
import { tx } from '../engine/locale'
import { useCopyFeedback } from '../dsh/primitives/use-copy-feedback'
export type MessageActionMenuProps = {
  message: Message
  isStreaming: boolean
  onCreateBranch(): void
  onClose(): void
}
export function MessageActionMenu(props: MessageActionMenuProps) {
  const { message, isStreaming, onCreateBranch, onClose } = props
  const ref = useRef<HTMLDivElement | null>(null)
  const canBranch = isStableBranchPoint(message, { streaming: isStreaming })
  const reasoning = typeof message.reasoning === 'string' ? message.reasoning : ''
  const copy = useCopyFeedback(reasoning)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    const onDown = (event: MouseEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) onClose() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('mousedown', onDown) }
  }, [onClose])

  const moveFocus = (delta: number) => {
    if (!ref.current) return
    const items = Array.from(ref.current.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'))
    if (items.length === 0) return
    const index = items.indexOf(document.activeElement as HTMLElement)
    const next = index < 0 ? (delta > 0 ? 0 : items.length - 1) : (index + delta + items.length) % items.length
    items[next]?.focus({ preventScroll: true })
  }

  const onMenuKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); moveFocus(1) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); moveFocus(-1) }
  }

  return (
    <div ref={ref} className={css.menu} role="menu" aria-label={tx('消息操作', 'Message actions')} data-testid="message-action-menu" style={{ position: 'absolute', top: '100%', left: 0, right: 'auto', zIndex: 30 }} onKeyDown={onMenuKeyDown}>
      {!isStreaming && reasoning.trim() && <button type="button" className={css.menuItem} role="menuitem" data-testid="message-action-copy-reasoning" onClick={copy.onCopy}>
        {copy.copied ? tx('已复制思维链', 'Reasoning copied') : copy.failed ? tx('复制失败，重试', 'Copy failed, retry') : tx('复制思维链', 'Copy reasoning')}
      </button>}
      {canBranch && <button type="button" className={css.menuItem} role="menuitem" data-testid="message-action-branch" onClick={() => { onCreateBranch(); onClose() }}>{tx('从这里分支', 'Branch from here')}</button>}
    </div>
  )
}
