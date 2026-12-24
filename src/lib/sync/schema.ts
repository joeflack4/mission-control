/**
 * What one copy of the app may send another. This is the whole list: any other field,
 * a wrong type or too long a text is refused. Shared by the sender and the receiver.
 */

import { z } from 'zod'

/** 4 added IDs, issue texts and what agents are doing to `projects`. Sender and receiver must be the same version. */
export const SYNC_VERSION = 4
export const MAX_ITEMS = 1000
export const MAX_BODY_BYTES = 4 * 1024 * 1024
export const MAX_NAME = 120
export const MAX_TITLE = 200
export const MAX_REASON = 300
export const MAX_DETAIL = 600
export const MAX_LINK = 500
/** What the Agent Tasks list may hold, so that one report can't grow without end. */
export const PROJECT_LIMITS = { projects: 60, needs: 20, issues: 5, working: 30, machines: 10, agents: 10, issueText: 300, bytes: 400_000 } as const

export const CLAIM_KINDS = [
  'pr_merged', 'pr_opened', 'checks_passed', 'issue_closed', 'issue_opened', 'commit_pushed', 'page_live', 'file_written',
] as const
export const CLAIM_RESULTS = ['confirmed', 'contradicted', 'unchecked'] as const
export const SESSION_STATUSES = ['running', 'idle', 'asleep', 'finished'] as const

/** Absolute paths: `/a/b`, `~/a`, `C:\a` and anything under /Users or /home. Not web addresses. */
const PATH_PATTERN = /[A-Za-z]:\\[^\s"'`)\]]*|~[/\\][^\s"'`)\]]*|(?<![\w.\-/:])\/[\w.@%+-]+\/[^\s"'`)\]]*|\/(?:Users|home)\/[^\s"'`)\]]*/

export const hasPath = (text: string): boolean => PATH_PATTERN.test(text)
export const redactPaths = (text: string): string => text.replace(new RegExp(PATH_PATTERN, 'g'), '[path]')

export function isGitHubLink(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.port && !url.username && !url.password && !url.search
  } catch {
    return false
  }
}

/** A web page's address, without a name, password or query in it. */
export function isPlainLink(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search
  } catch {
    return false
  }
}

/** `#12` for a GitHub issue or pull request, else null. The address already names the repo. */
export const issueNumber = (value: string): string | null =>
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:issues|pull)\/(\d{1,9})(?:[/#]|$)/.exec(value)?.[1].replace(/^/, '#') ?? null

/** '/skill' is the skill, not a path. Only a single word: a command line or a path is left as it is, and refused. */
export const commandName = (value: string): string => value.replace(/^\s*\/(?=[^\s/\\]+\s*$)/, '')

const CONTROL = /[\u0000-\u001f\u007f]/
const text = (max: number) => z.string().min(1).max(max).refine(v => !CONTROL.test(v), 'control characters')
/** A short name: a model, skill or task. Never a path. */
const name = text(MAX_NAME).refine(v => !hasPath(v) && !v.startsWith('/') && !v.startsWith('~') && !v.includes('\\'), 'looks like a path')
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/)
/** Epoch ms. A little ahead is a clock that differs; further ahead is a mistake or a trick. */
export const MAX_AHEAD_MS = 24 * 60 * 60 * 1000
const time = z.number().int().min(0).refine(v => v <= Date.now() + MAX_AHEAD_MS, 'in the future')
const count = z.number().int().min(0).max(10_000_000_000)

const response = z.strictObject({
  id,
  sessionId: id,
  subagent: z.boolean(),
  at: time,
  model: name.nullable(),
  usage: z.strictObject({
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
    cacheWrite1h: count,
    webSearches: z.number().int().min(0).max(1_000_000),
    fast: z.boolean(),
    usOnly: z.boolean(),
  }),
  skill: name.nullable(),
  task: name.nullable(),
})

const session = z.strictObject({
  id,
  title: text(MAX_TITLE).nullable(),
  /** The last folder name only. */
  project: text(MAX_NAME).refine(v => !/[/\\]/.test(v), 'looks like a path').nullable(),
  model: name.nullable(),
  startedAt: time.nullable(),
  lastActivityAt: time.nullable(),
  status: z.enum(SESSION_STATUSES),
  subagents: z.number().int().min(0).max(100_000),
  /** Waiting on an answer: it asked a question. */
  needsInput: z.boolean(),
  /** It replied and probably hasn't been answered. A guess: transcripts have no read receipts. */
  unread: z.boolean(),
})

const claim = z.strictObject({
  id,
  sessionId: id,
  kind: z.enum(CLAIM_KINDS),
  result: z.enum(CLAIM_RESULTS).nullable(),
  claimedAt: time,
  reason: text(MAX_REASON).refine(v => !hasPath(v), 'looks like a path').nullable(),
  evidenceUrl: text(MAX_REASON).refine(isGitHubLink, 'not a github.com link').nullable(),
  /** Marked "Not a claim" on the sending computer, so it doesn't count. */
  dismissed: z.boolean(),
})

const link = text(MAX_LINK).refine(isPlainLink, 'not a plain https link').nullable()
const issues = z.array(z.strictObject({
  ref: z.string().regex(/^#\d{1,9}$/),
  title: text(MAX_TITLE),
  link,
  priority: text(30).nullable(),
  /** The start of the issue's text. */
  body: text(PROJECT_LIMITS.issueText).nullable(),
})).max(PROJECT_LIMITS.issues)
const rowId = z.number().int().min(0).max(2_147_483_647)
const working = z.array(z.strictObject({
  id: rowId,
  title: text(MAX_TITLE),
  machine: name,
  /** What it is doing, in one sentence and in a few. Claude wrote both. */
  summary: text(MAX_REASON).nullable(),
  detail: text(1000).nullable(),
})).max(PROJECT_LIMITS.working)

/** What each project needs from its owner. Always the whole list: a new one replaces the old one. */
export const projectNeedsSchema = z.strictObject({
  /** When each computer's agents were last read. */
  machines: z.array(z.strictObject({ name, at: time })).max(PROJECT_LIMITS.machines),
  /** Agents that said something new since their questions were last written down. */
  toReview: z.number().int().min(0).max(100_000),
  projects: z.array(z.strictObject({
    name: text(MAX_NAME),
    main: z.boolean(),
    link,
    needs: z.array(z.strictObject({
      id: rowId, title: text(MAX_REASON), detail: text(MAX_DETAIL).nullable(), link,
      /** The agents that asked. */
      agents: z.array(z.strictObject({ title: text(MAX_TITLE), machine: name })).max(PROJECT_LIMITS.agents),
    })).max(PROJECT_LIMITS.needs),
    issuesForYou: issues,
    issuesForAgents: issues,
    working,
  })).max(PROJECT_LIMITS.projects),
  /** Running agents that belong to no project. */
  working,
}).refine(v => JSON.stringify(v).length <= PROJECT_LIMITS.bytes, 'too long')

export type ProjectNeeds = z.infer<typeof projectNeedsSchema>

/** Said by a receiver to a sender that uses another version of the format. */
export const VERSION_ERROR = {
  error: `This copy reads version ${SYNC_VERSION} of the update format. Update the older of the two apps.`,
  code: 'version',
  field: 'version',
} as const

/** True when a body says it is a version this copy doesn't read. */
export const isOtherVersion = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && 'version' in body && body.version !== SYNC_VERSION

export const updateSchema = z.strictObject({
  version: z.literal(SYNC_VERSION),
  responses: z.array(response).max(MAX_ITEMS),
  sessions: z.array(session).max(MAX_ITEMS),
  claims: z.array(claim).max(MAX_ITEMS),
  /** Left out: no change. Null: there is no such list any more. */
  projects: projectNeedsSchema.nullable().optional(),
}).refine(u => u.responses.length + u.sessions.length + u.claims.length <= MAX_ITEMS, `more than ${MAX_ITEMS} items`)

export type Update = z.infer<typeof updateSchema>
export type SyncResponse = Update['responses'][number]
export type SyncSession = Update['sessions'][number]
export type SyncClaim = Update['claims'][number]
