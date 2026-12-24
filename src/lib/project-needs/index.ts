/**
 * What each project needs from its owner. The list changes only when someone presses
 * Refresh: reading every agent and asking Claude about it takes a minute and costs tokens.
 */

import { logger } from '@/lib/logger'
import { PROJECT_LIMITS, projectNeedsSchema, type ProjectNeeds } from '@/lib/sync/schema'
import { readExcerpts } from './excerpts'
import { judge, type Judged } from './judge'
import { clean, cleanTitle, machineOf, readReport, readReview, skill, skillInstalled, toProject, type RawAgent } from './skill'
import { latestReport, readOrder, saveRefresh, sentencesBefore, type SeenAgent } from './store'
import { inOrder, type ProjectReport, type RefreshError, type RefreshStep, type TasksAnswer } from './types'

/** More than anyone runs at once, so that one refresh can't grow without end. */
const MAX_RUNNING = 60

// On globalThis because each route can load its own copy of this module.
const shared = globalThis as typeof globalThis & { __mcProjectNeeds?: { step: RefreshStep | null; error: RefreshError | null } }
const state = () => shared.__mcProjectNeeds ??= { step: null, error: null }

export function currentTasks(): TasksAnswer {
  const latest = latestReport()
  return {
    installed: skillInstalled(),
    report: latest?.report ?? null,
    refreshedAt: latest?.refreshedAt ?? null,
    costUsd: latest?.costUsd ?? null,
    order: readOrder(),
    refreshing: state().step,
    error: state().error,
  }
}

async function refresh(): Promise<void> {
  const now = state()
  const optional = (command: string) => skill([command]).catch(err => logger.warn({ err }, 'A part of the refresh was skipped'))
  // Issues and the other computer's agents come over the network: without it, what the skill has is still worth showing.
  await Promise.all([skill(['scan']), optional('issues')])
  await optional('pull')

  const [report, review, toJudge] = await Promise.all([readReport(), readReview(), skill(['issues-to-judge'])])
  const agents = [...report.projects.flatMap(p => p.agents), ...report.unmapped]
  const running = agents.filter(a => a.running).slice(0, MAX_RUNNING)
  const before = sentencesBefore()

  let judged: Judged | null = null
  now.step = 'judging'
  try {
    judged = await judge({
      report, review, excerpts: readExcerpts(running.map(a => a.id)),
      issuesToJudge: toJudge.split('\n').filter(line => line.trim()),
      running: running.map(agent => ({ agent, before: before.get(agent.id) ?? null })),
    })
  } catch (err) {
    // The list as the skill has it is still newer than the one on the page.
    logger.error({ err }, 'Claude could not update what the projects need')
    now.error = 'claude'
  }

  now.step = 'saving'
  if (judged) await skill(['apply', '-'], JSON.stringify(judged.toApply))
  const final = judged ? await readReport() : report

  const projectOf = new Map(final.projects.flatMap(p => p.agents.map(a => [a.id, p.slug] as const)))
  const seen: SeenAgent[] = running.map(agent => ({
    sessionId: agent.id,
    title: cleanTitle(agent.title),
    machine: machineOf(agent.machine),
    project: projectOf.get(agent.id) ?? null,
    summary: judged?.running.get(agent.id)?.summary ?? null,
    detail: judged?.running.get(agent.id)?.detail ?? null,
  }))
  const byId = new Map(agents.map(a => [a.id, a]))
  const shown = new Map(seen.map(s => [s.sessionId, s]))

  saveRefresh(Date.now(), judged?.costUsd ?? null, seen, workId => {
    const working = (list: RawAgent[]) => list.flatMap(agent => {
      const found = shown.get(agent.id)
      return found
        ? [{ id: workId(agent.id), title: found.title, machine: found.machine, summary: found.summary ?? before.get(agent.id) ?? null, detail: found.detail }]
        : []
    })
    return {
      machines: Object.entries(final.scanned).map(([name, at]) => ({ name: machineOf(name), at: Math.min(Math.max(Math.floor(at * 1000), 0), Date.now()) })),
      toReview: Math.max(Math.floor(final.to_review), 0),
      projects: final.projects.map(p => ({ ...toProject(p, byId), working: working(p.agents) })),
      working: working(final.unmapped),
    }
  })
}

/** Agents that said something new since the list was last updated. No network, no Claude: under a second. */
export async function countNew(): Promise<number> {
  // While a refresh runs, the count is about to be out of date.
  if (!skillInstalled() || state().step) return 0
  await skill(['scan'])
  return (await readReview()).length
}

/** Start a refresh without waiting for it. False when one is running already. */
export function startRefresh(): boolean {
  const now = state()
  if (now.step) return false
  Object.assign(now, { step: 'reading', error: null })
  refresh()
    .catch(err => {
      logger.error({ err }, 'Refreshing what the projects need failed')
      now.error = 'skill'
    })
    .finally(() => { now.step = null })
  return true
}

/** The report in the shape the sync sends, cut to its limits. */
export function toProjectNeeds(report: ProjectReport, order: string[] = []): ProjectNeeds {
  const issues = (list: ProjectReport['projects'][number]['issuesForYou']) =>
    list.slice(0, PROJECT_LIMITS.issues).map(issue => ({ ...issue, body: issue.body && (clean(issue.body, PROJECT_LIMITS.issueText) || null) }))
  // A refresh saved by an older version has no `detail`.
  const working = (list: ProjectReport['working']) => list.slice(0, PROJECT_LIMITS.working).map(agent => ({ ...agent, detail: agent.detail ?? null }))
  const result: ProjectNeeds = {
    machines: report.machines.slice(0, PROJECT_LIMITS.machines),
    toReview: Math.min(report.toReview, 100_000),
    projects: inOrder(report.projects, order).map(p => ({
      name: p.name, main: p.main, link: p.link,
      needs: p.needs.slice(0, PROJECT_LIMITS.needs),
      issuesForYou: issues(p.issuesForYou), issuesForAgents: issues(p.issuesForAgents), working: working(p.working),
    })),
    working: working(report.working),
  }
  // Too much: leave out projects from the end, the main ones last.
  while (result.projects.length > PROJECT_LIMITS.projects || JSON.stringify(result).length > PROJECT_LIMITS.bytes) {
    const last = result.projects.findLastIndex(p => !p.main)
    result.projects.splice(last < 0 ? result.projects.length - 1 : last, 1)
  }
  return projectNeedsSchema.parse(result)
}

/** What the sync sends: the last refresh, whenever that was. Null without the skill, undefined when it can't be read. */
export function projectsToSend(): ProjectNeeds | null | undefined {
  try {
    if (!skillInstalled()) return null
    const latest = latestReport()
    return latest ? toProjectNeeds(latest.report, readOrder()) : undefined
  } catch (err) {
    logger.error({ err }, 'Sync could not read what the projects need')
    return undefined
  }
}
