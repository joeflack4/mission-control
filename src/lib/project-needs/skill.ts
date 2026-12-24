/**
 * The `project-needs` skill for Claude Code: its script reads the agents on this computer
 * (and the last copy from others), keeps what each project needs, and picks out the issues
 * that need a person. This runs the script and cleans its answer.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { config } from '@/lib/config'
import { oneLine } from '@/lib/sync/collect'
import { MAX_DETAIL, MAX_LINK, MAX_NAME, MAX_REASON, MAX_TITLE, PROJECT_LIMITS, isPlainLink, redactPaths } from '@/lib/sync/schema'
import type { ReportIssue } from './types'

const scriptPath = () => path.join(config.claudeHome, 'skills', 'project-needs', 'needs.py')
export const skillInstalled = () => fs.existsSync(scriptPath())

/** Only what Python, gh and Claude Code need to find themselves and their sign-in: none of this app's own settings. */
export function plainEnv(): NodeJS.ProcessEnv {
  const kept = /^(HOME|PATH|LANG|LC_\w+|TMPDIR|TEMP|TMP|USER|LOGNAME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|PROJECT_NEEDS_\w+)$/i
  return Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && kept.test(name))) as NodeJS.ProcessEnv
}

/** Run a program and return what it printed. An error never holds its output, which can have text from a session. */
export function run(file: string, args: string[], options: { name: string; timeout: number; input?: string; cwd?: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      timeout: options.timeout, maxBuffer: 32 * 1024 * 1024, env: plainEnv(), cwd: options.cwd,
    }, (err, stdout) => {
      if (err) reject(new Error(`${options.name} failed (${err.code ?? err.signal ?? 'unknown'})`))
      else resolve(stdout)
    })
    // A program that ends without reading its input isn't an error by itself.
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input ?? '')
  })
}

export const skill = (args: string[], input?: string) =>
  run('python3', [scriptPath(), ...args], { name: `project-needs ${args[0]}`, timeout: 120_000, input })

const text = z.string().nullish()
const issue = z.object({
  repo: z.string(), number: z.number().int().min(0).max(999_999_999), title: z.string(), url: text, priority: text, body: text,
})
const agent = z.object({ id: z.string(), title: text, machine: z.string(), running: z.union([z.number(), z.boolean()]).nullish() })
/** The parts of the skill's report that are used. Anything else in it is left behind. */
const rawReport = z.object({
  projects: z.array(z.object({
    slug: z.string(),
    name: z.string(),
    main: z.union([z.boolean(), z.number()]).nullish(),
    board: text,
    needs: z.array(z.object({ id: z.number().int(), title: z.string(), detail: text, link: text, sessions: z.array(z.string()).nullish() })),
    agents: z.array(agent),
    issues_joe: z.array(issue),
    issues_agents: z.array(issue),
  })),
  unmapped: z.array(agent),
  scanned: z.record(z.string(), z.number()),
  to_review: z.number(),
})
const rawReview = z.array(z.object({
  id: z.string(), machine: z.string(), title: text, project: text, status: text, needs: text, detail: text, ask: text,
}))

export type RawReport = z.infer<typeof rawReport>
export type RawAgent = z.infer<typeof agent>
export type RawReview = z.infer<typeof rawReview>

export const readReport = async (): Promise<RawReport> => rawReport.parse(JSON.parse(await skill(['report', '--json'])))
export const readReview = async (): Promise<RawReview> => rawReview.parse(JSON.parse(await skill(['review', '--json'])))

/** One line without keys or paths, cut to size. */
export const clean = (value: string | null | undefined, max: number): string => oneLine(redactPaths(value ?? ''), max)
export const cleanTitle = (value: string | null | undefined) => clean(value, MAX_TITLE) || '-'
export const linkOf = (value: string | null | undefined): string | null =>
  value && value.length <= MAX_LINK && isPlainLink(value) ? value : null

const issues = (list: RawReport['projects'][number]['issues_joe']): ReportIssue[] => list.slice(0, PROJECT_LIMITS.issues).map(i => ({
  ref: `#${i.number}`,
  title: cleanTitle(i.title),
  link: linkOf(i.url),
  priority: clean(i.priority, 30) || null,
  body: clean(i.body, MAX_DETAIL) || null,
}))

/** A project as the page shows it, without the running agents, which get their IDs when they are stored. */
export function toProject(p: RawReport['projects'][number], agents: Map<string, RawAgent>) {
  return {
    id: clean(p.slug, MAX_NAME) || '-',
    name: clean(p.name, MAX_NAME) || '-',
    main: Boolean(p.main),
    link: linkOf(p.board),
    needs: p.needs.slice(0, PROJECT_LIMITS.needs).map(n => ({
      id: n.id,
      title: clean(n.title, MAX_REASON) || '-',
      detail: clean(n.detail, MAX_DETAIL) || null,
      link: linkOf(n.link),
      agents: (n.sessions ?? []).slice(0, 10).flatMap(id => {
        const found = agents.get(id)
        return found ? [{ title: cleanTitle(found.title), machine: machineOf(found.machine) }] : []
      }),
    })),
    issuesForYou: issues(p.issues_joe),
    issuesForAgents: issues(p.issues_agents),
  }
}

export const machineOf = (value: string) => clean(value, 60) || '-'
