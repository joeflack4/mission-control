'use client'

/**
 * Projects: what each one needs from you, its issues in two sets, and the agents working
 * on it now. Titles come from sessions and issues, so they are only ever rendered as text.
 */

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import { issueNumber, type ProjectNeeds } from '@/lib/sync/schema'
import { useMissionControl } from '@/store'

type Answer = { installed: false } | { installed: true; report: ProjectNeeds }
type Project = ProjectNeeds['projects'][number]
type Issue = Project['issuesForYou'][number]

const LINK = 'text-primary underline underline-offset-2 hover:opacity-80'

function MaybeLink({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href ? <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{children}</a> : <>{children}</>
}

function Issues({ title, empty, issues }: { title: string; empty: string; issues: Issue[] }) {
  return (
    <div className="min-w-0">
      <h4 className="text-xs font-semibold text-muted-foreground">{title}</h4>
      {issues.length === 0 ? <p className="mt-1 text-sm text-muted-foreground">{empty}</p> : (
        <ul className="mt-1 space-y-1 text-sm text-foreground">
          {issues.map(issue => (
            <li key={issue.ref} className="[overflow-wrap:anywhere]">
              <MaybeLink href={issue.link}>{issue.ref}</MaybeLink> {issue.title}
              {issue.priority && <span className="text-xs text-muted-foreground"> {issue.priority}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Working({ agents }: { agents: Project['working'] }) {
  const t = useTranslations('projectNeeds')
  if (agents.length === 0) return null
  return (
    <details>
      <summary className="cursor-pointer text-sm text-foreground">{t('workingNow', { count: agents.length })}</summary>
      <ul className="mt-1 space-y-1 text-sm text-foreground">
        {agents.map((agent, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            <span aria-hidden="true" className="text-green-400">● </span>{agent.title}{' '}
            <span className="text-xs text-muted-foreground">{agent.machine}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

function ProjectCard({ project }: { project: Project }) {
  const t = useTranslations('projectNeeds')
  const hasIssues = project.issuesForYou.length + project.issuesForAgents.length > 0
  return (
    <li className="space-y-3 rounded-lg border border-border bg-card p-4">
      <h3 className="text-base font-semibold text-foreground"><MaybeLink href={project.link}>{project.name}</MaybeLink></h3>
      {project.needs.length === 0 ? <p className="text-sm text-muted-foreground">{t('nothingWaiting')}</p> : (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
          <h4 className="text-xs font-semibold text-amber-400">{t('needsYou')}</h4>
          <ul className="mt-1 space-y-2 text-sm text-foreground">
            {project.needs.map((need, i) => (
              <li key={i} className="[overflow-wrap:anywhere]">
                <p className="font-medium">
                  {need.title}{need.link && <> <MaybeLink href={need.link}>{issueNumber(need.link) ?? t('open')}</MaybeLink></>}
                </p>
                {need.detail && <p className="text-foreground">{need.detail}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {hasIssues && (
        <div className="grid gap-4 md:grid-cols-2">
          <Issues title={t('issuesForYou')} empty={t('noIssues')} issues={project.issuesForYou} />
          <Issues title={t('issuesForAgents')} empty={t('noIssues')} issues={project.issuesForAgents} />
        </div>
      )}
      <Working agents={project.working} />
    </li>
  )
}

function Report({ report }: { report: ProjectNeeds }) {
  const t = useTranslations('projectNeeds')
  const locale = useLocale()
  // Projects off the main list only show up when something is going on in them.
  const shown = report.projects.filter(p => p.main || p.needs.length > 0 || p.working.length > 0)
  const needs = shown.reduce((sum, p) => sum + p.needs.length, 0)
  const running = shown.reduce((sum, p) => sum + p.working.length, report.working.length)
  const when = (at: number) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <>
      <div className="space-y-1 text-sm">
        <p className="font-medium text-foreground">{t('summary', { needs, running })}</p>
        <p className="text-xs text-muted-foreground">
          {t('lastRead')} {report.machines.map(m => `${m.name} ${m.at === null ? '' : when(m.at)}`.trim()).join(' · ')}
        </p>
      </div>
      {report.toReview > 0 && (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-foreground">{t('toReview', { count: report.toReview })}</p>
      )}
      <ul className="space-y-3">
        {shown.map((project, i) => <ProjectCard key={`${project.name}-${i}`} project={project} />)}
        {report.working.length > 0 && (
          <li className="space-y-3 rounded-lg border border-border bg-card p-4">
            <h3 className="text-base font-semibold text-foreground">{t('noProject')}</h3>
            <Working agents={report.working} />
          </li>
        )}
      </ul>
    </>
  )
}

export function ProjectNeedsPanel() {
  const t = useTranslations('projectNeeds')
  const role = useMissionControl(state => state.currentUser?.role)
  const [data, setData] = useState<Answer | null>(null)
  const [error, setError] = useState<'loadFailed' | 'forbidden' | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async (method: 'GET' | 'POST' = 'GET') => {
    try {
      setData(await apiFetch<Answer>('/api/claude/projects', { method }))
      setError(null)
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'FORBIDDEN' ? 'forbidden' : 'loadFailed')
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(() => { if (!document.hidden) load() }, 30_000)
    return () => clearInterval(timer)
  }, [load])

  const refresh = async () => {
    setRefreshing(true)
    await load('POST')
    setRefreshing(false)
  }

  return (
    <div className="max-w-5xl space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {data?.installed && (role === 'admin' || role === 'operator') && (
          <Button type="button" size="sm" variant="outline" onClick={refresh} disabled={refreshing}>
            {t(refreshing ? 'refreshing' : 'refresh')}
          </Button>
        )}
      </div>
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
          <span>{t(error)}</span>
          {error === 'loadFailed' && <Button type="button" size="xs" variant="outline" onClick={() => load()}>{t('retry')}</Button>}
        </div>
      )}
      {!data && !error && <Loader variant="panel" label={t('loading')} />}
      {data?.installed === false && <p className="rounded-lg border border-border bg-card p-4 text-sm text-foreground">{t('notInstalled')}</p>}
      {data?.installed && <Report report={data.report} />}
    </div>
  )
}
