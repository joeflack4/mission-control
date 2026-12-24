'use client'

/** Pieces shared by the Agent Tasks page and its detail pages. Text from sessions is only ever rendered as text. */

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import type { ReportIssue } from '@/lib/project-needs/types'

export const LINK = 'text-primary underline underline-offset-2 hover:opacity-80'
export const PAGE = '/project-needs'

/** A link to another website, or just the text. */
export function Outside({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href ? <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{children}</a> : <>{children}</>
}

/** A link to a page of one item. */
export const Inside = ({ to, children }: { to: `need=${number}` | `work=${number}`; children: React.ReactNode }) =>
  <Link href={`${PAGE}?${to}`} prefetch={false} className={LINK}>{children}</Link>

/** Text with its web addresses as links. */
export function Linked({ text }: { text: string }) {
  return text.split(/(https:\/\/[^\s<>"')\]]+)/).map((part, i) => (i % 2 ? <Outside key={i} href={part}>{part}</Outside> : part))
}

export function useWhen() {
  const locale = useLocale()
  return (at: number) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

export function Issues({ kind, issues, withText = false }: { kind: 'issuesForYou' | 'issuesForAgents'; issues: ReportIssue[]; withText?: boolean }) {
  const t = useTranslations('projectNeeds')
  return (
    <div className="min-w-0">
      <h4 className="text-xs font-semibold text-muted-foreground">{t(kind)}</h4>
      {issues.length === 0 ? <p className="mt-1 text-sm text-muted-foreground">{t('noIssues')}</p> : (
        <ul className={`mt-1 text-sm text-foreground ${withText ? 'space-y-3' : 'space-y-1'}`}>
          {issues.map((issue, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              <Outside href={issue.link}>{issue.ref}</Outside> {issue.title}
              {issue.priority && <span className="text-xs text-muted-foreground"> {issue.priority}</span>}
              {withText && issue.body && <p className="text-xs text-muted-foreground">{issue.body}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
