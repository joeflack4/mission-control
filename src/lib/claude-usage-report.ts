/**
 * Claude Code cost over a period, grouped by day, model, project and session.
 *
 * Works on the responses claude-usage.ts has already charged, so each one is counted once.
 * Carries no prompts or message text.
 */

import type { ChargedResponse } from './claude-usage'
import { calculateClaudeUsageCost } from './token-pricing'

export const USAGE_PERIODS = [0, 1, 7, 30] as const
export type UsagePeriod = (typeof USAGE_PERIODS)[number]

const TOP_SESSIONS = 10

export interface ClaudeUsageReport {
  /** Calendar days covered, today included. 0 = all time. */
  days: UsagePeriod
  totals: {
    /** USD at API list prices. Leaves out responses counted in `unpricedTokens`. */
    cost: number
    /** Fresh prompt tokens, not read from or written to the cache. */
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    responses: number
    /** The part of `cost` spent by sub-agents. */
    subagentCost: number
    unpricedTokens: number
  }
  /** Oldest first, in the server's time zone, with empty days filled in. */
  byDay: Array<{ date: string; cost: number }>
  byModel: Array<{ model: string; cost: number; tokens: number; responses: number; unpricedTokens: number }>
  byProject: Array<{ project: string; cost: number; sessions: number }>
  topSessions: Array<{ id: string; project: string; model: string; cost: number; subagentCost: number }>
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Midnight (server time) `offset` days after the day of `date`. */
function midnight(date: Date, offset = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset)
}

export function summarizeClaudeUsage(
  responses: ChargedResponse[],
  days: UsagePeriod,
  now: Date = new Date(),
): ClaudeUsageReport {
  const start = days > 0 ? midnight(now, 1 - days).getTime() : 0
  const totals = {
    cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    responses: 0, subagentCost: 0, unpricedTokens: 0,
  }
  const dayCost = new Map<string, number>()
  const models = new Map<string, ClaudeUsageReport['byModel'][number]>()
  const projects = new Map<string, { cost: number; sessions: Set<string> }>()
  const sessions = new Map<string, { project: string; cost: number; subagentCost: number; models: Map<string, number> }>()
  let firstAt = Infinity

  for (const { sessionId, subagent, project, record } of responses) {
    // A response without a timestamp (at = 0) only belongs to "all time", and to no day.
    if (record.at < start) continue
    const { usage } = record
    const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite
    // Claude Code writes placeholder replies ("<synthetic>") that used nothing.
    if (tokens === 0 && usage.webSearches === 0) continue

    const model = record.model ?? 'unknown'
    const price = calculateClaudeUsageCost(model, usage)
    const cost = price ?? 0
    const unpriced = price === null ? tokens : 0

    totals.cost += cost
    totals.inputTokens += usage.input
    totals.outputTokens += usage.output
    totals.cacheReadTokens += usage.cacheRead
    totals.cacheWriteTokens += usage.cacheWrite
    totals.responses += 1
    if (subagent) totals.subagentCost += cost
    totals.unpricedTokens += unpriced

    if (record.at > 0) {
      firstAt = Math.min(firstAt, record.at)
      const date = localDate(new Date(record.at))
      dayCost.set(date, (dayCost.get(date) ?? 0) + cost)
    }

    const byModel = models.get(model) ?? { model, cost: 0, tokens: 0, responses: 0, unpricedTokens: 0 }
    byModel.cost += cost
    byModel.tokens += tokens
    byModel.responses += 1
    byModel.unpricedTokens += unpriced
    models.set(model, byModel)

    const byProject = projects.get(project) ?? { cost: 0, sessions: new Set<string>() }
    byProject.cost += cost
    byProject.sessions.add(sessionId)
    projects.set(project, byProject)

    const session = sessions.get(sessionId) ?? { project, cost: 0, subagentCost: 0, models: new Map<string, number>() }
    session.cost += cost
    if (subagent) session.subagentCost += cost
    session.models.set(model, (session.models.get(model) ?? 0) + cost)
    sessions.set(sessionId, session)
  }

  const byDay: ClaudeUsageReport['byDay'] = []
  const from = start || firstAt
  if (Number.isFinite(from)) {
    const today = localDate(now)
    for (let offset = 0; ; offset++) {
      const date = localDate(midnight(new Date(from), offset))
      if (date > today) break
      byDay.push({ date, cost: dayCost.get(date) ?? 0 })
    }
  }

  const costliest = <T extends { cost: number }>(a: T, b: T) => b.cost - a.cost
  return {
    days,
    totals,
    byDay,
    byModel: [...models.values()].sort(costliest),
    byProject: Array.from(projects, ([project, p]) => ({ project, cost: p.cost, sessions: p.sessions.size })).sort(costliest),
    topSessions: Array.from(sessions, ([id, s]) => ({
      id,
      project: s.project,
      // The model this session spent the most on in the period.
      model: [...s.models].sort((a, b) => b[1] - a[1])[0][0],
      cost: s.cost,
      subagentCost: s.subagentCost,
    })).sort(costliest).slice(0, TOP_SESSIONS),
  }
}
