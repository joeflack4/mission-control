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
import { nameOf, sessionIdOf, skillNameOf, timeOf, whole } from '@/lib/sync/clean'
import { MAX_AHEAD_MS, MAX_ITEMS, MAX_NAME, SYNC_VERSION, type Update } from '@/lib/sync/schema'

/**
 * The collector only saves a token that looks like one of its own dashboard's, so a
 * computer's key has a second spelling for it, with the same secret part. It works on the
 * collector's routes only.
 */
export const collectorKey = (key: string): string => key.replace(/^mcs_/, 'sc_web_')
export const computerKeyOf = (token: string): string | null =>
  token.startsWith('sc_web_') ? `mcs_${token.slice('sc_web_'.length)}` : null

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/)
/*
 * The collector stops at the first refusal and starts at the same session again next time,
 * so a value it can really send, however odd, is cleaned as a dashboard cleans it instead.
 * Unlisted fields, wrong types and too long texts are refused.
 */
/** The collector cuts names by characters, so they are counted that way here too. It leaves DEL in them. */
const text = z.string().min(1).max(2 * MAX_NAME).refine(v => [...v].length <= MAX_NAME && !/[\u0000-\u001f]/.test(v))
/**
 * As written in the transcript. One that can't be read is 0, one more than a day ahead is now.
 * One a little ahead stays: "now" would differ each time, and a rewrite counts toward the storage limit.
 */
const time = z.string().max(64).transform(v => {
  const ms = Date.parse(v)
  return ms > Date.now() && ms <= Date.now() + MAX_AHEAD_MS ? ms : timeOf(ms)
})
/** A number outside what can be counted is brought inside it. */
const count = z.number().transform(whole)

const session = z.strictObject({
  session_id: id,
  /** A title the computer's owner approved, or the task's name. Checked, and not stored. */
  title: text.nullable(),
  scheduled_task: text.nullable(),
  started_at: time,
  /** Claude Code's own total. Checked, and not stored. */
  claude_total: z.number().nullable(),
})

const request = z.strictObject({
  message_id: id,
  session_id: id,
  /** A sub-agent file's name, which can hold any character. Only whether there is one is kept. */
  agent_id: z.string().max(2 * MAX_NAME).nullable(),
  ts: time,
  model: text.nullable(),
  /** Only 'fast' means anything. */
  speed: z.string().max(MAX_NAME),
  us_only: z.boolean(),
  skill: text.nullable(),
  label_source: z.enum(['claude_code', 'subagent_call', 'parent', 'none']),
  input_tokens: count,
  cache_write_5m: count,
  cache_write_1h: count,
  cache_read: count,
  output_tokens: count,
  web_searches: count.transform(v => Math.min(v, 1_000_000)),
})

export const ingestSchema = z.strictObject({
  sessions: z.array(session).max(MAX_ITEMS),
  requests: z.array(request).max(MAX_ITEMS),
})

export const heartbeatSchema = z.strictObject({})

/** As skill-costs does, so that a model marked like 'claude-opus-5-5[1m]' gets a price. */
const modelName = (value: string | null): string | null => nameOf(value?.replace(/(\[[^\]]*\])+(?=(-\d{8})*$)/, ''))

export function toUpdate({ sessions, requests }: z.infer<typeof ingestSchema>): Update {
  const tasks = new Map(sessions.map(s => [s.session_id, nameOf(s.scheduled_task)]))
  return {
    version: SYNC_VERSION,
    sessions: [],
    claims: [],
    responses: requests.map(r => ({
      id: r.message_id,
      sessionId: sessionIdOf(r.session_id),
      subagent: r.agent_id !== null,
      at: r.ts,
      model: modelName(r.model),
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
      skill: skillNameOf(r.skill),
      task: tasks.get(r.session_id) ?? null,
    })),
  }
}
