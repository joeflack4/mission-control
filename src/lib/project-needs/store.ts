/** Every refresh, everything a project needed and all the work seen is kept, for good. */

import { getDatabase } from '@/lib/db'
import type { NeedAnswer, ProjectReport, ReportNeed, ReportProject, WorkAnswer, WorkEntry } from './types'

const ORDER_KEY = 'order'

export interface SeenAgent {
  sessionId: string
  title: string
  machine: string
  project: string | null
  summary: string | null
  detail: string | null
}

interface WorkRow {
  id: number
  session_id: string
  title: string
  machine: string
  project: string | null
  summary: string | null
  detail: string | null
  first_seen_at: number
  last_seen_at: number
}

export function latestReport(): { report: ProjectReport; refreshedAt: number; costUsd: number | null } | null {
  const row = getDatabase().prepare('SELECT report, created_at, cost_usd FROM project_reports ORDER BY id DESC LIMIT 1')
    .get() as { report: string; created_at: number; cost_usd: number | null } | undefined
  return row ? { report: JSON.parse(row.report) as ProjectReport, refreshedAt: row.created_at, costUsd: row.cost_usd } : null
}

const lastRefreshAt = (): number | null =>
  (getDatabase().prepare('SELECT MAX(created_at) AS at FROM project_reports').get() as { at: number | null }).at

/** The sentence last written about each agent that the last refresh saw running. */
export function sentencesBefore(): Map<string, string> {
  const rows = getDatabase().prepare('SELECT session_id, summary FROM agent_work WHERE last_seen_at = ? AND summary IS NOT NULL')
    .all(lastRefreshAt()) as Array<{ session_id: string; summary: string }>
  return new Map(rows.map(row => [row.session_id, row.summary]))
}

/**
 * Save one refresh. An agent still doing what the refresh before said keeps its row; new
 * work gets a new one, so an agent's rows are its history.
 */
export function saveRefresh(
  now: number, costUsd: number | null, seen: SeenAgent[], build: (workId: (sessionId: string) => number) => ProjectReport,
): ProjectReport {
  const db = getDatabase()
  return db.transaction(() => {
    const before = lastRefreshAt()
    const same = db.prepare('SELECT id, summary FROM agent_work WHERE session_id = ? AND last_seen_at = ? ORDER BY id DESC LIMIT 1')
    const keep = db.prepare('UPDATE agent_work SET last_seen_at = ?, title = ?, project = ?, detail = COALESCE(?, detail) WHERE id = ?')
    const add = db.prepare(`
      INSERT INTO agent_work (session_id, title, machine, project, summary, detail, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const ids = new Map<string, number>()
    for (const agent of seen) {
      const row = before === null ? undefined : same.get(agent.sessionId, before) as { id: number; summary: string | null } | undefined
      if (row && (agent.summary === null || agent.summary === row.summary)) {
        keep.run(now, agent.title, agent.project, agent.detail, row.id)
        ids.set(agent.sessionId, row.id)
      } else {
        const { lastInsertRowid } = add.run(agent.sessionId, agent.title, agent.machine, agent.project, agent.summary, agent.detail, now, now)
        ids.set(agent.sessionId, Number(lastInsertRowid))
      }
    }

    const report = build(sessionId => ids.get(sessionId)!)
    const need = db.prepare(`
      INSERT INTO project_needs_seen (id, project_id, need, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, need = excluded.need, last_seen_at = excluded.last_seen_at
    `)
    for (const project of report.projects) {
      for (const item of project.needs) need.run(item.id, project.id, JSON.stringify(item), now, now)
    }
    db.prepare('INSERT INTO project_reports (created_at, cost_usd, report) VALUES (?, ?, ?)').run(now, costUsd, JSON.stringify(report))
    return report
  })()
}

export function findNeed(id: number): NeedAnswer | null {
  const row = getDatabase().prepare('SELECT * FROM project_needs_seen WHERE id = ?').get(id) as
    { project_id: string; need: string; first_seen_at: number; last_seen_at: number } | undefined
  if (!row) return null
  const latest = latestReport()
  const project: ReportProject | undefined = latest?.report.projects.find(p => p.id === row.project_id)
  return {
    need: JSON.parse(row.need) as ReportNeed,
    open: row.last_seen_at === latest?.refreshedAt,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    project: {
      id: row.project_id, name: project?.name ?? row.project_id, link: project?.link ?? null,
      issuesForYou: project?.issuesForYou ?? [], issuesForAgents: project?.issuesForAgents ?? [],
    },
  }
}

const toEntry = (row: WorkRow): WorkEntry => ({
  id: row.id, summary: row.summary, detail: row.detail, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at,
})

export function findWork(id: number): WorkAnswer | null {
  const db = getDatabase()
  const row = db.prepare('SELECT * FROM agent_work WHERE id = ?').get(id) as WorkRow | undefined
  if (!row) return null
  const history = db.prepare('SELECT * FROM agent_work WHERE session_id = ? ORDER BY id DESC LIMIT 200').all(row.session_id) as WorkRow[]
  const names = new Map(latestReport()?.report.projects.map(p => [p.id, p.name]))
  return {
    entry: toEntry(row),
    title: row.title,
    machine: row.machine,
    project: row.project && (names.get(row.project) ?? row.project),
    running: history[0].last_seen_at === lastRefreshAt(),
    history: history.map(toEntry),
  }
}

export function readOrder(): string[] {
  const row = getDatabase().prepare('SELECT value FROM project_prefs WHERE key = ?').get(ORDER_KEY) as { value: string } | undefined
  return row ? JSON.parse(row.value) as string[] : []
}

export function saveOrder(order: string[]): void {
  getDatabase().prepare('INSERT INTO project_prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(ORDER_KEY, JSON.stringify(order))
}
