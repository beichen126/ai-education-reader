import type { ReactNode } from 'react'
import css from './FeatureIntro.module.css'

type Props = {
  feature: 'chat' | 'reading' | 'companion'
  title: string
  children: ReactNode
  footer?: ReactNode
}

export function FeatureIntro({ feature, title, children, footer }: Props) {
  return <div className={css.intro}>
    <svg aria-hidden="true" viewBox="0 0 48 44" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
      {feature === 'chat' && <>
        <path d="M24 13C20 9 11 8 4 9v25c8-1 15 0 20 4 5-4 12-5 20-4V9c-7-1-16 0-20 4v25"/>
        <path d="M10 17q4 0 8 1.5M10 23q4 0 8 1.5M30 18.5q4-1.5 8-1.5M30 24.5q4-1.5 8-1.5"/>
      </>}
      {feature === 'reading' && <>
        <rect x="5" y="6" width="38" height="32" rx="5"/><circle cx="16" cy="16" r="3"/>
        <path d="m5 32 10-8 6 5 11-12 11 12"/>
      </>}
      {feature === 'companion' && <>
        <path d="M24 5C12 5 4 12 4 21q0 6 6 11l-2 8 10-4q3 1 6 1c12 0 20-7 20-16S36 5 24 5Z"/>
        <path d="M15 18v2m18-2v2m-14 5q5 5 10 0"/>
      </>}
    </svg>
    <h2>{title}</h2>
    <div className={css.actions}>{children}</div>
    {footer && <div className={css.footer}>{footer}</div>}
  </div>
}
