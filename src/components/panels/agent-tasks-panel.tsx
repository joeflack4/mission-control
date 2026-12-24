'use client'

/**
 * Agent Tasks: for each project, what it needs from you, its issues in two sets, and what
 * agents are doing. It shows the last refresh and never refreshes by itself, because a
 * refresh reads every agent and asks Claude about them.
 */

import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import { clip, inOrder, type ReportNeed, type ReportProject, type ReportWork, type TasksAnswer } from '@/lib/project-needs/types'
import { useMissionControl } from '@/store'
import { AgentTasksDetail } from './agent-tasks-detail'
import { Inside, Issues, Outside, useWhen } from './agent-tasks-parts'

const INFO_MS = 10_000
const CLOSED_KEY = 'mc-agent-tasks-closed'

/** Which projects are closed, kept in this browser. */
function useClosed() {
  const [closed, setClosed] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(CLOSED_KEY) ?? '[]')
      return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []
    } catch {
      return []
    }
  })
  const change = (next: string[]) => {
    setClosed(next)
    try { window.localStorage.setItem(CLOSED_KEY, JSON.stringify(next)) } catch { /* Private browsing: only until the page is left. */ }
  }
  return [closed, change] as const
}

function Notice({ tone, children, onClose }: { tone: 'info' | 'warn'; children: React.ReactNode; onClose: () => void }) {
  const t = useTranslations('projectNeeds')
  return (
    <div role="status" className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border p-3 text-sm text-foreground ${tone === 'warn' ? 'border-amber-500/40 bg-amber-500/10' : 'border-primary/30 bg-primary/10'}`}>
      <div className="min-w-0 flex-1">{children}</div>
      <Button type="button" size="xs" variant="ghost" aria-label={t('close')} title={t('close')} onClick={onClose}>✕</Button>
    </div>
  )
}

function Need({ need }: { need: ReportNeed }) {
  const t = useTranslations('projectNeeds')
  const [all, setAll] = useState(false)
  const short = need.detail ? clip(need.detail) : ''
  const cut = short !== need.detail
  return (
    <li className="[overflow-wrap:anywhere]">
      <Inside to={`need=${need.id}`}>{need.title}</Inside>{' '}
      {need.detail && (cut ? (
        <button type="button" aria-expanded={all} title={t(all ? 'showLess' : 'showAll')} onClick={() => setAll(!all)}
          className="inline text-left text-muted-foreground hover:text-foreground">
          {all ? need.detail : short}
        </button>
      ) : <span className="text-muted-foreground">{need.detail}</span>)}
    </li>
  )
}

/** Closed until opened. */
function Working({ agents }: { agents: ReportWork[] }) {
  const t = useTranslations('projectNeeds')
  if (agents.length === 0) return null
  return (
    <details>
      <summary className="cursor-pointer text-sm text-foreground">{t('workingNow', { count: agents.length })}</summary>
      <ul className="mt-2 space-y-2 text-sm">
        {agents.map(agent => (
          <li key={agent.id} className="[overflow-wrap:anywhere]">
            <span aria-hidden="true" className="text-green-400">● </span>
            <Inside to={`work=${agent.id}`}>{agent.title}</Inside> <span className="text-xs text-muted-foreground">{agent.machine}</span>
            <p className="text-muted-foreground">{agent.summary ?? t('noSummary')}</p>
          </li>
        ))}
      </ul>
    </details>
  )
}

function ProjectCard({ project, open, onToggle }: { project: ReportProject; open: boolean; onToggle: () => void }) {
  const t = useTranslations('projectNeeds')
  const body = `project-${project.id}`
  return (
    <li className="rounded-lg border border-border bg-card">
      <div className="flex items-center gap-3 px-4 py-2">
        <h3 className="min-w-0 flex-1">
          <button type="button" aria-expanded={open} aria-controls={body} onClick={onToggle}
            className="flex w-full items-center gap-2 py-1 text-left text-base font-semibold text-foreground">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
              className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${open ? '' : '-rotate-90'}`}>
              <polyline points="4,6 8,10 12,6" />
            </svg>
            <span className="min-w-0 [overflow-wrap:anywhere]">{project.name}</span>
            <span className="text-xs font-normal text-muted-foreground">{t('counts', { needs: project.needs.length, running: project.working.length })}</span>
          </button>
        </h3>
        {project.link && <span className="shrink-0 text-xs"><Outside href={project.link}>{t('board')}</Outside></span>}
      </div>
      {open && (
        <div id={body} className="space-y-4 px-4 pb-4">
          <div>
            <h4 className="text-xs font-semibold text-muted-foreground">{t('needsYou')}</h4>
            {project.needs.length === 0
              ? <p className="mt-1 text-sm text-muted-foreground">{t('nothingWaiting')}</p>
              : <ul className="mt-1 space-y-2 text-sm">{project.needs.map(need => <Need key={need.id} need={need} />)}</ul>}
          </div>
          {project.issuesForYou.length + project.issuesForAgents.length > 0 && (
            <div className="grid gap-4 md:grid-cols-2">
              <Issues kind="issuesForYou" issues={project.issuesForYou} />
              <Issues kind="issuesForAgents" issues={project.issuesForAgents} />
            </div>
          )}
          <Working agents={project.working} />
        </div>
      )}
    </li>
  )
}

/** Put the projects in order, with the buttons or by dragging. */
function Order({ projects, onChange }: { projects: ReportProject[]; onChange: (order: string[]) => void }) {
  const t = useTranslations('projectNeeds')
  const [dragged, setDragged] = useState<number | null>(null)
  const move = (from: number, to: number) => {
    if (to < 0 || to >= projects.length || from === to) return
    const ids = projects.map(p => p.id)
    ids.splice(to, 0, ...ids.splice(from, 1))
    onChange(ids)
  }
  return (
    <section aria-labelledby="agent-tasks-order" className="space-y-2 rounded-lg border border-border bg-card p-4">
      <h3 id="agent-tasks-order" className="text-sm font-semibold text-foreground">{t('order')}</h3>
      <p className="text-xs text-muted-foreground">{t('orderHint')}</p>
      <ol className="space-y-1">
        {projects.map((project, i) => (
          <li key={project.id} draggable onDragStart={() => setDragged(i)} onDragEnd={() => setDragged(null)}
            onDragOver={event => event.preventDefault()}
            onDrop={event => { event.preventDefault(); if (dragged !== null) move(dragged, i); setDragged(null) }}
            className={`flex cursor-grab items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground ${dragged === i ? 'opacity-50' : ''}`}>
            <span aria-hidden="true" className="text-muted-foreground">⠿</span>
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
            <Button type="button" size="icon-xs" variant="ghost" disabled={i === 0} aria-label={t('moveUp', { project: project.name })} onClick={() => move(i, i - 1)}>↑</Button>
            <Button type="button" size="icon-xs" variant="ghost" disabled={i === projects.length - 1} aria-label={t('moveDown', { project: project.name })} onClick={() => move(i, i + 1)}>↓</Button>
          </li>
        ))}
      </ol>
    </section>
  )
}

function TaskList() {
  const t = useTranslations('projectNeeds')
  const when = useWhen()
  const role = useMissionControl(state => state.currentUser?.role)
  const mayChange = role === 'admin' || role === 'operator'
  const [data, setData] = useState<TasksAnswer | null>(null)
  const [loadError, setLoadError] = useState<'loadFailed' | 'forbidden' | null>(null)
  const [changeFailed, setChangeFailed] = useState(false)
  const [fresh, setFresh] = useState(0)
  const [showInfo, setShowInfo] = useState(false)
  const [showNew, setShowNew] = useState(true)
  const [ordering, setOrdering] = useState(false)
  const [closed, setClosed] = useClosed()
  const refreshing = data?.refreshing ?? null
  const refreshedAt = data?.refreshedAt ?? null

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<TasksAnswer>('/api/claude/projects'))
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof ApiError && err.code === 'FORBIDDEN' ? 'forbidden' : 'loadFailed')
    }
  }, [])

  // Once, when the page opens: the last refresh, and how much is new since then.
  useEffect(() => {
    load()
    apiFetch<{ count: number }>('/api/claude/projects/new').then(({ count }) => setFresh(count), () => {})
  }, [load])

  // Only while a refresh runs, to see it finish.
  useEffect(() => {
    if (!refreshing) return
    const timer = setInterval(load, 2_000)
    return () => clearInterval(timer)
  }, [refreshing, load])

  // The totals show for ten seconds after the page opens and after each refresh.
  useEffect(() => {
    if (refreshedAt === null) return
    setShowInfo(true)
    const timer = setTimeout(() => setShowInfo(false), INFO_MS)
    return () => clearTimeout(timer)
  }, [refreshedAt])

  const refresh = async () => {
    setChangeFailed(false)
    setFresh(0)
    try {
      setData(await apiFetch<TasksAnswer>('/api/claude/projects', { method: 'POST' }))
    } catch {
      setChangeFailed(true)
    }
  }

  const saveOrder = async (order: string[]) => {
    if (!data) return
    const before = data.order
    setChangeFailed(false)
    setData({ ...data, order })
    try {
      await apiFetch('/api/claude/projects/order', { method: 'PUT', body: JSON.stringify({ order }) })
    } catch {
      setChangeFailed(true)
      setData(current => current && { ...current, order: before })
    }
  }

  const report = data?.report ?? null
  const projects = report ? inOrder(report.projects, data!.order) : []
  // Projects off the main list only show up when something is going on in them.
  const shown = projects.filter(p => p.main || p.needs.length > 0 || p.working.length > 0)
  const totals = {
    needs: shown.reduce((sum, p) => sum + p.needs.length, 0),
    running: shown.reduce((sum, p) => sum + p.working.length, report?.working.length ?? 0),
  }
  const refreshButton = (
    <Button type="button" size="sm" variant="outline" onClick={refresh} disabled={refreshing !== null}>
      {refreshing && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />}
      {t(refreshing ? `steps.${refreshing}` : 'refresh')}
    </Button>
  )

  return (
    <div className="max-w-5xl space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72">
          <h2 className="text-lg font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {data?.installed && (
          <div className="flex flex-wrap gap-2">
            {shown.length > 0 && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setClosed(closed.length > 0 ? [] : shown.map(p => p.id))}>
                {t(closed.length > 0 ? 'expandAll' : 'collapseAll')}
              </Button>
            )}
            {mayChange && report && (
              <Button type="button" size="sm" variant="ghost" aria-expanded={ordering} onClick={() => setOrdering(!ordering)}>⚙ {t(ordering ? 'done' : 'order')}</Button>
            )}
            {mayChange && refreshButton}
          </div>
        )}
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
          <span>{t(loadError)}</span>
          {loadError === 'loadFailed' && <Button type="button" size="xs" variant="outline" onClick={load}>{t('retry')}</Button>}
        </div>
      )}
      {(changeFailed || (data?.error && !refreshing)) && (
        <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
          {t(changeFailed ? 'changeFailed' : `errors.${data!.error!}`)}
        </p>
      )}
      {!data && !loadError && <Loader variant="panel" label={t('loading')} />}
      {data && !data.installed && <p className="rounded-lg border border-border bg-card p-4 text-sm text-foreground">{t('notInstalled')}</p>}
      {data?.installed && !report && !refreshing && <p className="rounded-lg border border-border bg-card p-4 text-sm text-foreground">{t('never')}</p>}

      {fresh > 0 && showNew && !refreshing && (
        <Notice tone="warn" onClose={() => setShowNew(false)}>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">{t('newSince', { count: fresh })}{mayChange && refreshButton}</span>
        </Notice>
      )}
      {report && showInfo && !refreshing && (
        <Notice tone="info" onClose={() => setShowInfo(false)}>
          <p className="font-medium">{t('summary', totals)}</p>
          <p className="text-xs text-muted-foreground">{t('lastRead')} {report.machines.map(m => `${m.name} ${when(m.at)}`).join(' · ')}</p>
        </Notice>
      )}

      {report && ordering && <Order projects={projects} onChange={saveOrder} />}
      {report && (
        <ul className="space-y-3">
          {shown.map(project => {
            const open = !closed.includes(project.id)
            return <ProjectCard key={project.id} project={project} open={open}
              onToggle={() => setClosed(open ? [...closed, project.id] : closed.filter(id => id !== project.id))} />
          })}
          {report.working.length > 0 && (
            <li className="space-y-3 rounded-lg border border-border bg-card p-4">
              <h3 className="text-base font-semibold text-foreground">{t('noProject')}</h3>
              <Working agents={report.working} />
            </li>
          )}
        </ul>
      )}
    </div>
  )
}

export function AgentTasksPanel() {
  const query = useSearchParams()
  const need = query.get('need')
  const work = query.get('work')
  if (need !== null) return <AgentTasksDetail key={`need-${need}`} kind="need" id={need} />
  if (work !== null) return <AgentTasksDetail key={`work-${work}`} kind="work" id={work} />
  return <TaskList />
}
