'use client'

/** One thing a project needs, or one agent's work, on a page of its own. */

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import type { NeedAnswer, WorkAnswer, WorkEntry } from '@/lib/project-needs/types'
import { issueNumber } from '@/lib/sync/schema'
import { Issues, LINK, Linked, Outside, PAGE, useWhen } from './agent-tasks-parts'

const CARD = 'space-y-3 rounded-lg border border-border bg-card p-4'
const BADGE = 'inline-block rounded border px-2 py-0.5 text-xs font-medium'

const Badge = ({ on, children }: { on: boolean; children: React.ReactNode }) => (
  <span className={`${BADGE} ${on ? 'border-green-500/40 bg-green-500/10 text-green-400' : 'border-border bg-secondary text-foreground'}`}>
    {on ? '●' : '○'} {children}
  </span>
)

function Seen({ first, last }: { first: number; last: number }) {
  const t = useTranslations('projectNeeds')
  const when = useWhen()
  return <p className="text-xs text-muted-foreground">{t('seen', { first: when(first), last: when(last) })}</p>
}

function Need({ data }: { data: NeedAnswer }) {
  const t = useTranslations('projectNeeds')
  const { need, project } = data
  return (
    <>
      <section className={CARD}>
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <Badge on={data.open}>{t(data.open ? 'needOpen' : 'needGone')}</Badge>
          <Outside href={project.link}>{project.name}</Outside>
        </div>
        <h2 className="text-lg font-semibold text-foreground [overflow-wrap:anywhere]">{need.title}</h2>
        {need.detail && <p className="text-sm text-foreground [overflow-wrap:anywhere]"><Linked text={need.detail} /></p>}
        {need.link && <p className="text-sm [overflow-wrap:anywhere]"><Outside href={need.link}>{issueNumber(need.link) ?? need.link}</Outside></p>}
        {need.agents.length > 0 && (
          <div>
            <h3 className="text-xs font-semibold text-muted-foreground">{t('askedBy')}</h3>
            <ul className="mt-1 space-y-1 text-sm text-foreground">
              {need.agents.map((agent, i) => (
                <li key={i} className="[overflow-wrap:anywhere]">{agent.title} <span className="text-xs text-muted-foreground">{agent.machine}</span></li>
              ))}
            </ul>
          </div>
        )}
        <Seen first={data.firstSeenAt} last={data.lastSeenAt} />
      </section>
      <section className={CARD}>
        <h3 className="text-base font-semibold text-foreground">{t('issuesIn', { project: project.name })}</h3>
        <div className="grid gap-4 md:grid-cols-2">
          <Issues kind="issuesForYou" issues={project.issuesForYou} withText />
          <Issues kind="issuesForAgents" issues={project.issuesForAgents} withText />
        </div>
      </section>
    </>
  )
}

function Entry({ entry }: { entry: WorkEntry }) {
  const t = useTranslations('projectNeeds')
  return (
    <>
      <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{entry.summary ?? t('noSummary')}</p>
      {entry.detail && <p className="text-sm text-foreground [overflow-wrap:anywhere]"><Linked text={entry.detail} /></p>}
      <Seen first={entry.firstSeenAt} last={entry.lastSeenAt} />
    </>
  )
}

function Work({ data }: { data: WorkAnswer }) {
  const t = useTranslations('projectNeeds')
  const others = data.history.filter(entry => entry.id !== data.entry.id)
  return (
    <>
      <section className={CARD}>
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <Badge on={data.running}>{t(data.running ? 'running' : 'notRunning')}</Badge>
          <span>{data.project ?? t('noProject')} · {data.machine}</span>
        </div>
        <h2 className="text-lg font-semibold text-foreground [overflow-wrap:anywhere]">{data.title}</h2>
        <Entry entry={data.entry} />
      </section>
      {others.length > 0 && (
        <section className={CARD}>
          <h3 className="text-base font-semibold text-foreground">{t('history')}</h3>
          <ul className="space-y-4">{others.map(entry => <li key={entry.id} className="space-y-1"><Entry entry={entry} /></li>)}</ul>
        </section>
      )}
    </>
  )
}

export function AgentTasksDetail({ kind, id }: { kind: 'need' | 'work'; id: string }) {
  const t = useTranslations('projectNeeds')
  const [data, setData] = useState<{ need: NeedAnswer } | { work: WorkAnswer } | null>(null)
  const [error, setError] = useState<'loadFailed' | 'notFound' | null>(null)

  useEffect(() => {
    let current = true
    const load = kind === 'need'
      ? apiFetch<NeedAnswer>(`/api/claude/projects/needs/${encodeURIComponent(id)}`).then(need => ({ need }))
      : apiFetch<WorkAnswer>(`/api/claude/projects/work/${encodeURIComponent(id)}`).then(work => ({ work }))
    load.then(found => { if (current) setData(found) }, err => {
      if (current) setError(err instanceof ApiError && err.status === 404 ? 'notFound' : 'loadFailed')
    })
    return () => { current = false }
  }, [kind, id])

  return (
    <div className="max-w-5xl space-y-4 p-4">
      <p className="text-sm"><Link href={PAGE} prefetch={false} className={LINK}>← {t('back')}</Link></p>
      {error && <p role="alert" className="text-sm text-red-400">{t(error)}</p>}
      {!data && !error && <Loader variant="panel" label={t('loading')} />}
      {data && ('need' in data ? <Need data={data.need} /> : <Work data={data.work} />)}
    </div>
  )
}
