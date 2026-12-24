/**
 * What the skill-costs collector sends (https://github.com/joeflack4/skill-costs, MIT
 * license): collector/skill_costs.py for the fields, app/ingest.py for the rules. It is
 * for a computer that runs no dashboard. This is the whole list: any other field, a wrong
 * type or too long a text is refused.
 *
 * Each reply becomes a response like the ones a dashboard sends. Both take their ID from
 * the transcript's `message.id`, so a reply that both report is stored and counted once.
 */

import { z } from 'zod'
import { MAX_AHEAD_MS, MAX_ITEMS, MAX_NAME, SYNC_VERSION, commandName, hasPath, type Update } from '@/lib/sync/schema'

/**
 * The collector only saves a token that looks like one of its own dashboard's, so a
 * computer's key has a second spelling for it, with the same secret part. It works on the
 * collector's routes only.
 */
export const collectorKey = (key: string): string => key.replace(/^mcs_/, 'sc_web_')
export const computerKeyOf = (token: string): string | null =>
  token.startsWith('sc_web_') ? `mcs_${token.slice('sc_web_'.length)}` : null

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/)
/** The collector cuts names by characters, so they are counted that way here too. */
const text = z.string().min(1).max(2 * MAX_NAME).refine(v => [...v].length <= MAX_NAME && !/[\u0000-\u001f\u007f]/.test(v))
const time = z.iso.datetime({ offset: true }).transform(v => Date.parse(v))
  .refine(v => v >= 0 && v <= Date.now() + MAX_AHEAD_MS)
const count = z.number().int().min(0).max(10_000_000_000)

const session = z.strictObject({
  session_id: id,
  /** A title the computer's owner approved, or the task's name. Checked, and not stored. */
  title: text.nullable(),
  scheduled_task: text.nullable(),
  started_at: time,
  /** Claude Code's own total. Checked, and not stored. */
  claude_total: z.number().min(0).max(10_000_000).nullable(),
})

const request = z.strictObject({
  message_id: id,
  session_id: id,
  agent_id: id.nullable(),
  ts: time,
  model: text.nullable(),
  speed: id,
  us_only: z.boolean(),
  skill: text.nullable(),
  label_source: z.enum(['claude_code', 'subagent_call', 'parent', 'none']),
  input_tokens: count,
  cache_write_5m: count,
  cache_write_1h: count,
  cache_read: count,
  output_tokens: count,
  web_searches: z.number().int().min(0).max(1_000_000),
})

export const ingestSchema = z.strictObject({
  sessions: z.array(session).max(MAX_ITEMS),
  requests: z.array(request).max(MAX_ITEMS),
})

export const heartbeatSchema = z.strictObject({})

/**
 * A name as a dashboard would send it: none when it looks like a path. Refusing it instead
 * would stop the collector at that session for good.
 */
function name(value: string | null): string | null {
  const bare = value && commandName(value).trim()
  return !bare || hasPath(bare) || bare.startsWith('/') || bare.startsWith('~') || bare.includes('\\') ? null : bare
}

export function toUpdate({ sessions, requests }: z.infer<typeof ingestSchema>): Update {
  const tasks = new Map(sessions.map(s => [s.session_id, name(s.scheduled_task)]))
  return {
    version: SYNC_VERSION,
    sessions: [],
    claims: [],
    responses: requests.map(r => ({
      id: r.message_id,
      sessionId: r.session_id,
      subagent: r.agent_id !== null,
      at: r.ts,
      model: name(r.model),
      usage: {
        input: r.input_tokens,
        output: r.output_tokens,
        cacheRead: r.cache_read,
        cacheWrite: r.cache_write_5m + r.cache_write_1h,
        cacheWrite1h: r.cache_write_1h,
        webSearches: r.web_searches,
        fast: r.speed === 'fast',
        usOnly: r.us_only,
      },
      skill: name(r.skill),
      task: tasks.get(r.session_id) ?? null,
    })),
  }
}
