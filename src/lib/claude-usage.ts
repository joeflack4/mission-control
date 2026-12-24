/**
 * Token use and cost from Claude Code transcripts, counting every API response once.
 *
 * Adding up the `usage` on each transcript line overstates the total, because:
 * - Claude Code writes one line per content block, and each repeats the usage of the
 *   whole response. Lines of one response share `message.id`; the last has final counts.
 * - A forked or resumed session starts with a copy of the earlier session's lines.
 *   The copies keep the original `sessionId`, so they are charged to that session.
 *
 * Sub-agent responses live in their own files and are charged to the session that
 * started them.
 */

import type { SkillMarks } from './claude-skills'
import { calculateClaudeUsageCost, type ClaudeUsage } from './token-pricing'

export interface UsageRecord {
  id: string
  /** Session that made the request, as recorded on the line. */
  sessionId: string | null
  model: string | null
  /** Epoch ms, or 0 when the line has no timestamp. */
  at: number
  usage: ClaudeUsage
  /** What the response's lines say about skills (see claude-skills.ts). */
  marks?: SkillMarks
  /** Skill the response belongs to, as recorded; renamed skills aren't joined yet. */
  skill?: string | null
}

export interface TranscriptUsage {
  /** Session this file belongs to (for a sub-agent file, the session that started it). */
  sessionId: string
  subagent: boolean
  /** Last part of the session's working directory. */
  project?: string
  /** Scheduled task the session is a run of. */
  task?: string | null
  records: UsageRecord[]
}

/** One response, with the session it is charged to. */
export interface ChargedResponse {
  sessionId: string
  subagent: boolean
  project: string
  task?: string | null
  /** What one scheduled run is, when the session's ID alone doesn't say: see the web app. */
  run?: string
  record: UsageRecord
}

export interface UsageTotals {
  /** All prompt tokens: fresh, cache read and cache write. */
  inputTokens: number
  outputTokens: number
  /** USD at API list prices. Leaves out responses counted in `unpricedTokens`. */
  cost: number
  /** Tokens of responses from models that have no known price. */
  unpricedTokens: number
}

export interface SessionUsage {
  own: UsageTotals
  subagents: UsageTotals
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

/** Read one parsed transcript line. Returns null when it carries no token usage. */
export function toUsageRecord(entry: any, fallbackId: string): UsageRecord | null {
  const message = entry?.message
  const raw = message?.usage
  if (entry?.type !== 'assistant' || !raw || typeof raw !== 'object') return null
  const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
  return {
    id: typeof message.id === 'string' && message.id ? message.id : fallbackId,
    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : null,
    model: typeof message.model === 'string' ? message.model : null,
    at: Number.isFinite(at) ? at : 0,
    usage: {
      input: num(raw.input_tokens),
      output: num(raw.output_tokens),
      cacheRead: num(raw.cache_read_input_tokens),
      cacheWrite: num(raw.cache_creation_input_tokens),
      cacheWrite1h: num(raw.cache_creation?.ephemeral_1h_input_tokens),
      webSearches: num(raw.server_tool_use?.web_search_requests),
      fast: raw.speed === 'fast',
      usOnly: raw.inference_geo === 'us',
    },
  }
}

const emptyTotals = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, cost: 0, unpricedTokens: 0 })

function addRecord(totals: UsageTotals, record: UsageRecord): void {
  const { usage } = record
  const input = usage.input + usage.cacheRead + usage.cacheWrite
  totals.inputTokens += input
  totals.outputTokens += usage.output
  const cost = calculateClaudeUsageCost(record.model ?? '', usage, record.at)
  if (cost === null) totals.unpricedTokens += input + usage.output
  else totals.cost += cost
}

/** Charge every response to exactly one session. */
export function chargeResponses(files: TranscriptUsage[]): ChargedResponse[] {
  const charged = new Map<string, { file: TranscriptUsage; record: UsageRecord; original: boolean }>()

  for (const file of files) {
    for (const record of file.records) {
      const original = record.sessionId === file.sessionId
      const previous = charged.get(record.id)
      // Later lines of the same file replace earlier ones; the original file beats a copy.
      // A copy only counts when its original is gone.
      if (previous && previous.file !== file && (previous.original || !original)) continue
      charged.set(record.id, { file, record, original })
    }
  }

  return Array.from(charged.values(), ({ file, record }) => ({
    sessionId: file.sessionId,
    subagent: file.subagent,
    project: file.project ?? '',
    task: file.task,
    record,
  }))
}

/** Per-session totals of the charged responses. */
export function attributeUsage(files: TranscriptUsage[]): Map<string, SessionUsage> {
  const sessions = new Map<string, SessionUsage>()
  for (const { sessionId, subagent, record } of chargeResponses(files)) {
    let session = sessions.get(sessionId)
    if (!session) {
      session = { own: emptyTotals(), subagents: emptyTotals() }
      sessions.set(sessionId, session)
    }
    addRecord(subagent ? session.subagents : session.own, record)
  }
  return sessions
}
