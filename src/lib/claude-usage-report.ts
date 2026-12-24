/**
 * Claude Code cost over a period, grouped by day, model, project and session.
 *
 * Works on the responses claude-usage.ts has already charged, so each one is counted once.
 * Carries no prompts or message text.
 */

import { canonicalSkill, noSkillNames, type SkillNames } from './claude-skills'
import type { ChargedResponse } from './claude-usage'
import { calculateClaudeUsageCost } from './token-pricing'

export const USAGE_PERIODS = [0, 1, 7, 30] as const
export type UsagePeriod = (typeof USAGE_PERIODS)[number]

const TOP_SESSIONS = 10
/** Skills that get a colour of their own. */
export const SKILL_COLOR_SLOTS = 8

/** 'whole': a scheduled run counts toward the skill it exists to run. 'label': each response on its own. */
export const RUN_MODES = ['whole', 'label'] as const
export type RunMode = (typeof RUN_MODES)[number]

export interface SkillUsage {
  /** Null: no skill. */
  skill: string | null
  cost: number
  /** Part of the period's cost, 0 to 1. */
  share: number
  responses: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** ISO time of the newest response, null when none has a time. */
  lastUsed: string | null
  /** Colour 1-8, or null for a skill shown with the other skills. */
  slot: number | null
  /** Only with `splitBy`: the parts that make up this skill, costliest first. */
  split?: Array<{ key: number; cost: number; responses: number }>
}

export interface SkillOptions<R extends ChargedResponse = ChargedResponse> {
  /** Also split each skill, such as by the computer a response came from. */
  splitBy?: (response: R) => number
  names?: SkillNames
  runs?: RunMode
  slots?: Map<string, number>
}

export interface ClaudeUsageReport {
  /** Calendar days covered, today included. 0 = all time. */
  days: UsagePeriod
  runs: RunMode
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
  /** Costliest first, "no skill" included. Their costs add up to `totals.cost`. */
  bySkill: SkillUsage[]
  /** Oldest day first. Days and skills without cost are left out. */
  byDaySkill: Array<{ date: string; skill: string | null; cost: number }>
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Midnight (server time) `offset` days after the day of `date`. */
function midnight(date: Date, offset = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset)
}

/**
 * The skill each scheduled session exists to run: the one set for its task, else the
 * first skill it used (its own conversation before its sub-agents).
 */
function runSkills(responses: ChargedResponse[], names: SkillNames): Map<string, string> {
  const first = new Map<string, { task: string; subagent: boolean; at: number; skill: string | null }>()
  for (const { sessionId, run = sessionId, subagent, task, record } of responses) {
    if (!task) continue
    const skill = record.skill ?? null
    const seen = first.get(run)
    const earlier = !seen || seen.skill === null
      || (skill !== null && (Number(subagent) - Number(seen.subagent) || record.at - seen.at) < 0)
    if (earlier) first.set(run, { task, subagent, at: record.at, skill })
  }
  const runs = new Map<string, string>()
  for (const [run, { task, skill }] of first) {
    const owner = canonicalSkill(names.tasks.get(task) || skill, names.aliases)
    if (owner) runs.set(run, owner)
  }
  return runs
}

/** Which skill each response counts toward. */
function skillOwner(responses: ChargedResponse[], names: SkillNames, runs: RunMode) {
  const whole = runs === 'whole' ? runSkills(responses, names) : new Map<string, string>()
  return ({ sessionId, run = sessionId, record }: ChargedResponse): string | null =>
    whole.get(run) ?? canonicalSkill(record.skill, names.aliases)
}

/**
 * The skills that have cost the most over all time, at most one per colour. Counted with
 * whole scheduled runs, so that the switch on the page never changes a skill's colour.
 */
export function topSkills(responses: ChargedResponse[], names: SkillNames = noSkillNames()): string[] {
  const owner = skillOwner(responses, names, 'whole')
  const costs = new Map<string, number>()
  for (const response of responses) {
    const skill = owner(response)
    if (!skill) continue
    const { record } = response
    const cost = calculateClaudeUsageCost(record.model ?? 'unknown', record.usage, record.at) ?? 0
    costs.set(skill, (costs.get(skill) ?? 0) + cost)
  }
  return [...costs]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, SKILL_COLOR_SLOTS)
    .map(([skill]) => skill)
}

export function summarizeClaudeUsage<R extends ChargedResponse>(
  responses: R[],
  days: UsagePeriod,
  now: Date = new Date(),
  { names = noSkillNames(), runs = 'whole', slots = new Map(), splitBy }: SkillOptions<R> = {},
): ClaudeUsageReport {
  const owner = skillOwner(responses, names, runs)
  const skills = new Map<string | null, Omit<SkillUsage, 'share' | 'lastUsed' | 'slot'> & { lastAt: number }>()
  const daySkills = new Map<string, ClaudeUsageReport['byDaySkill'][number]>()
  const splits = new Map<string | null, Map<number, NonNullable<SkillUsage['split']>[number]>>()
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

  for (const response of responses) {
    const { sessionId, subagent, project, record } = response
    // A response without a timestamp (at = 0) only belongs to "all time", and to no day.
    if (record.at < start) continue
    const { usage } = record
    const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite
    // Claude Code writes placeholder replies ("<synthetic>") that used nothing.
    if (tokens === 0 && usage.webSearches === 0) continue

    const model = record.model ?? 'unknown'
    const price = calculateClaudeUsageCost(model, usage, record.at)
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

    const skill = owner(response)
    const bySkill = skills.get(skill) ?? {
      skill, cost: 0, responses: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lastAt: 0,
    }
    bySkill.cost += cost
    bySkill.responses += 1
    bySkill.inputTokens += usage.input
    bySkill.outputTokens += usage.output
    bySkill.cacheReadTokens += usage.cacheRead
    bySkill.cacheWriteTokens += usage.cacheWrite
    bySkill.lastAt = Math.max(bySkill.lastAt, record.at)
    skills.set(skill, bySkill)
    if (splitBy) {
      const key = splitBy(response)
      const parts = splits.get(skill) ?? new Map<number, NonNullable<SkillUsage['split']>[number]>()
      const part = parts.get(key) ?? { key, cost: 0, responses: 0 }
      part.cost += cost
      part.responses += 1
      splits.set(skill, parts.set(key, part))
    }
    if (record.at > 0 && cost > 0) {
      const date = localDate(new Date(record.at))
      const key = JSON.stringify([date, skill])
      const day = daySkills.get(key) ?? { date, skill, cost: 0 }
      day.cost += cost
      daySkills.set(key, day)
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
  const ranked = [...skills.values()].sort(costliest)
  // The total is the sum of the skills, so the two agree to the last digit.
  totals.cost = ranked.reduce((sum, s) => sum + s.cost, 0)

  return {
    days,
    runs,
    totals,
    bySkill: ranked.map(({ lastAt, ...s }) => ({
      ...s,
      share: totals.cost > 0 ? s.cost / totals.cost : 0,
      lastUsed: lastAt > 0 ? new Date(lastAt).toISOString() : null,
      slot: s.skill === null ? null : slots.get(s.skill) ?? null,
      ...(splitBy && { split: [...splits.get(s.skill)!.values()].sort(costliest) }),
    })),
    byDaySkill: [...daySkills.values()].sort((a, b) => a.date.localeCompare(b.date)),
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
