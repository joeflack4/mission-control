/**
 * What each project needs from its owner, from the `project-needs` skill for Claude Code.
 * The skill reads the agents and decides which questions and issues need a person; this
 * only runs it and cleans its answer. Without the skill there is nothing to show.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { config } from '@/lib/config'
import { logger } from '@/lib/logger'
import { oneLine } from '@/lib/sync/collect'
import {
  MAX_DETAIL, MAX_LINK, MAX_NAME, MAX_REASON, MAX_TITLE, PROJECT_LIMITS, isPlainLink, projectNeedsSchema, redactPaths,
  type ProjectNeeds,
} from '@/lib/sync/schema'

/** Opening the page again within this time doesn't read the agents again. */
const SCAN_EVERY_MS = 20_000
/** Issues come from GitHub, so they are asked for less often. */
const ISSUES_EVERY_MS = 30 * 60_000

const scriptPath = () => path.join(config.claudeHome, 'skills', 'project-needs', 'needs.py')
/** The name the skill gives this computer. */
const ownMachine = () => process.env.PROJECT_NEEDS_MACHINE || ({ darwin: 'mac', win32: 'pc' } as Record<string, string>)[process.platform] || ''

function run(args: string[], timeout: number): Promise<string> {
  const env: Record<string, string> = {}
  // Only what Python and gh need: none of this app's own settings.
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && /^(HOME|PATH|LANG|LC_\w+|TMPDIR|TEMP|TMP|USER|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|PROJECT_NEEDS_\w+)$/i.test(name)) env[name] = value
  }
  return new Promise((resolve, reject) => {
    execFile('python3', [scriptPath(), ...args], { timeout, maxBuffer: 32 * 1024 * 1024, env: env as NodeJS.ProcessEnv }, (err, stdout) => {
      // The message can hold text from a session, so only the command and the code go on.
      if (err) reject(new Error(`project-needs ${args[0]} failed (${err.code ?? err.signal ?? 'unknown'})`))
      else resolve(stdout)
    })
  })
}

// On globalThis because the scheduler and the routes can each load their own copy of this module.
const shared = globalThis as typeof globalThis & {
  __mcProjectNeeds?: { done: Record<string, number>; running: Record<string, Promise<void> | undefined> }
}

/** Run a refreshing command unless it ran a moment ago. Two at once share one run. */
function refresh(command: 'scan' | 'issues', every: number): Promise<void> {
  const state = shared.__mcProjectNeeds ??= { done: {}, running: {} }
  if (Date.now() - (state.done[command] ?? 0) < every) return Promise.resolve()
  return state.running[command] ??= run([command], 120_000)
    .then(() => { state.done[command] = Date.now() })
    .finally(() => { state.running[command] = undefined })
}

const issue = z.object({
  number: z.number().int().min(0).max(999_999_999), title: z.string(), url: z.string().nullish(), priority: z.string().nullish(),
})
const agent = z.object({ title: z.string().nullish(), machine: z.string(), running: z.union([z.number(), z.boolean()]).nullish() })
/** The parts of the skill's report that are used. Anything else in it is left behind. */
const reportSchema = z.object({
  projects: z.array(z.object({
    name: z.string(),
    main: z.union([z.boolean(), z.number()]).nullish(),
    board: z.string().nullish(),
    needs: z.array(z.object({ title: z.string(), detail: z.string().nullish(), link: z.string().nullish() })),
    agents: z.array(agent),
    issues_joe: z.array(issue),
    issues_agents: z.array(issue),
  })),
  unmapped: z.array(agent),
  scanned: z.record(z.string(), z.number()),
  to_review: z.number(),
})

const clean = (value: string | null | undefined, max: number): string => oneLine(redactPaths(value ?? ''), max)
const linkOf = (value: string | null | undefined): string | null =>
  value && value.length <= MAX_LINK && isPlainLink(value) ? value : null

/** The skill's report as this app shows and sends it: known fields only, cleaned and cut to size. */
export function toProjectNeeds(raw: unknown): ProjectNeeds {
  const report = reportSchema.parse(raw)
  const issues = (list: z.infer<typeof issue>[]) => list.slice(0, PROJECT_LIMITS.issues).map(i => ({
    ref: `#${i.number}`,
    title: clean(i.title, MAX_TITLE) || '-',
    link: linkOf(i.url),
    priority: clean(i.priority, 30) || null,
  }))
  const working = (list: z.infer<typeof agent>[]) => list.filter(a => a.running).slice(0, PROJECT_LIMITS.working).map(a => ({
    title: clean(a.title, MAX_TITLE) || '-',
    machine: clean(a.machine, 60) || '-',
  }))
  const projects = report.projects.map(p => ({
    name: clean(p.name, MAX_NAME) || '-',
    main: Boolean(p.main),
    link: linkOf(p.board),
    needs: p.needs.slice(0, PROJECT_LIMITS.needs).map(n => ({
      title: clean(n.title, MAX_REASON) || '-', detail: clean(n.detail, MAX_DETAIL) || null, link: linkOf(n.link),
    })),
    issuesForYou: issues(p.issues_joe),
    issuesForAgents: issues(p.issues_agents),
    working: working(p.agents),
  }))
  // The main projects first, in the owner's order, so that a cut takes the least important.
  const ordered = [...projects.filter(p => p.main), ...projects.filter(p => !p.main)].slice(0, PROJECT_LIMITS.projects)
  const result: ProjectNeeds = {
    machines: Object.entries(report.scanned).slice(0, PROJECT_LIMITS.machines)
      .map(([name, at]) => ({ name: clean(name, 60) || '-', at: Math.min(Math.max(Math.floor(at * 1000), 0), Date.now()) })),
    toReview: Math.min(Math.max(Math.floor(report.to_review), 0), 100_000),
    projects: ordered,
    working: working(report.unmapped),
  }
  while (JSON.stringify(result).length > PROJECT_LIMITS.bytes && result.projects.length > 0) result.projects.pop()
  return projectNeedsSchema.parse(result)
}

/**
 * Read the agents again and return the report, or null without the skill.
 * `issues`: wait for fresh issues from GitHub, ask for them in the background, or only when they are old.
 */
export async function readProjectNeeds(issues: 'now' | 'background' | 'when_old'): Promise<ProjectNeeds | null> {
  if (!fs.existsSync(scriptPath())) return null
  await refresh('scan', SCAN_EVERY_MS)
  const fresh = refresh('issues', issues === 'now' ? 0 : ISSUES_EVERY_MS)
    // GitHub can be out of reach. The issues the skill already has are still worth showing.
    .catch(err => logger.warn({ err }, 'project-needs could not refresh the issues'))
  if (issues !== 'background') await fresh
  return toProjectNeeds(JSON.parse(await run(['report', '--json'], 30_000)))
}

/** What the sync sends: null without the skill, undefined when it couldn't be read. */
export async function projectsToSend(): Promise<ProjectNeeds | null | undefined> {
  try {
    const report = await readProjectNeeds('when_old')
    if (!report) return null
    // This computer was read for this very sync. Its time would make every sync look like a change.
    const own = ownMachine()
    return { ...report, machines: report.machines.map(m => (m.name === own ? { ...m, at: null } : m)) }
  } catch (err) {
    logger.error({ err }, 'Sync could not read project-needs')
    return undefined
  }
}
