/**
 * The record of matched calls. The hook appends to a log; this reads the log into the
 * database, where it stays, and later works out from the session's transcript what became
 * of each question. A record never holds a command, its arguments, a path or message text.
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { config } from '@/lib/config'
import { getDatabase } from '@/lib/db'
import { offSwitchDir } from '@/lib/off-switch/paths'
import type { ApprovalRecord, Kind, Numbers, Outcome } from './types'

const LOG_NAME = 'approvals.jsonl'
/** A hook is stopped after 5 seconds, so a rotated file this old has no writer left. */
const SETTLED_MS = 60_000
/** A question with no result after this long won't get one. */
const GIVE_UP_MS = 7 * 86_400_000
const NO_TRANSCRIPT_MS = 3_600_000

const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 200) : null)

/** Read the log and its rotated files. A line's ID keeps it from being counted twice. */
export function readLog(now = Date.now()): number {
  let names: string[]
  try {
    names = fs.readdirSync(offSwitchDir()).filter(name => name === LOG_NAME || name.startsWith(`${LOG_NAME}.`))
  } catch {
    return 0
  }
  const db = getDatabase()
  const insert = db.prepare(`
    INSERT OR IGNORE INTO approval_events (id, time, session_id, agent_id, tool, tool_use_id, rule, kind, effect, mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  let added = 0
  for (const name of names) {
    const file = path.join(offSwitchDir(), name)
    let settled: boolean
    let lines: string[]
    try {
      // A link isn't opened, and a pipe isn't waited for.
      const open = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
      try {
        // Looked at before reading: what was old then is read whole.
        const found = fs.fstatSync(open)
        if (!found.isFile()) continue
        settled = name !== LOG_NAME && now - found.mtimeMs > SETTLED_MS
        lines = fs.readFileSync(open, 'utf8').split('\n')
      } finally {
        fs.closeSync(open)
      }
    } catch {
      continue
    }
    db.transaction(() => {
      for (const line of lines) {
        try {
          const entry = JSON.parse(line)
          const time = Date.parse(entry.time)
          if (!text(entry.id) || !Number.isFinite(time) || !text(entry.rule) || !text(entry.kind) || !text(entry.effect)) continue
          added += insert.run(
            text(entry.id), time, text(entry.session), text(entry.agent), text(entry.tool), text(entry.tool_use_id),
            text(entry.rule), text(entry.kind), text(entry.effect), text(entry.mode),
          ).changes
        } catch {
          // Blank or cut-off line. A line being written is read the next time.
        }
      }
    })()
    if (settled) fs.rmSync(file, { force: true })
  }
  return added
}

/**
 * What a transcript line with a tool's result says about a question. `source` is who made
 * the decision. Only `user_temporary`, a one-time yes, is a person approving:
 * `user_permanent` is also what a saved allow rule leaves, with nobody there. A run with
 * nobody to ask says `config`.
 */
export function outcomeOf(line: any, result: any): Outcome {
  const decision = line.permissionDecision
  const source: string | undefined = decision?.source
  const kind: string | undefined = line.toolDenialKind
  const content = result.content
  const said = typeof content === 'string' ? content : String(content?.[0]?.text ?? '')

  if (line.toolDenialUnanswered) return 'unanswered'
  if (source === 'user_reject' || source === 'user_abort') return 'refused'
  if (decision?.decision === 'accept' && source === 'user_temporary') return 'approved'
  if (kind === 'user-rejected' || (!kind && result.is_error && said.startsWith("The user doesn't want to"))) {
    return source === undefined ? 'refused' : 'unanswered'
  }
  if (!kind && result.is_error && said.startsWith("Mission Control's approvals:")) return 'unanswered'
  // It may have run, but nothing says that a person allowed it.
  return 'unknown'
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/

/** The session's transcript, or the sub-agent's, wherever the project folder is. */
function findTranscript(session: string, agent: string | null): string | null {
  if (!SAFE_ID.test(session) || (agent && !SAFE_ID.test(agent))) return null
  const projects = path.join(config.claudeHome, 'projects')
  const list = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }
  const find = (dir: string, name: string, depth: number): string | null => {
    for (const entry of list(dir)) {
      if (entry.isFile() && entry.name === name) return path.join(dir, name)
      if (entry.isDirectory() && depth > 0) {
        const found = find(path.join(dir, entry.name), name, depth - 1)
        if (found) return found
      }
    }
    return null
  }
  for (const project of list(projects)) {
    const folder = path.join(projects, project.name)
    const found = agent
      ? find(path.join(folder, session, 'subagents'), `agent-${agent}.jsonl`, 3)
      : fs.existsSync(path.join(folder, `${session}.jsonl`)) ? path.join(folder, `${session}.jsonl`) : null
    if (found) return found
  }
  return null
}

async function resultsIn(file: string, wanted: Set<string>): Promise<Map<string, Outcome>> {
  const found = new Map<string, { outcome: Outcome; decided: boolean }>()
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const raw of lines) {
    if (!raw.includes('"tool_result"') || ![...wanted].some(id => raw.includes(id))) continue
    try {
      const line = JSON.parse(raw)
      // Other lines, such as `api-request-blob`, repeat a result without the decision.
      if (line.type !== 'user') continue
      const decided = Boolean(line.permissionDecision || line.toolDenialKind)
      for (const block of line.message?.content ?? []) {
        if (block?.type !== 'tool_result' || !wanted.has(block.tool_use_id)) continue
        if (found.get(block.tool_use_id)?.decided && !decided) continue
        found.set(block.tool_use_id, { outcome: outcomeOf(line, block), decided })
      }
    } catch {
      // A line still being written.
    }
  }
  return new Map([...found].map(([id, result]) => [id, result.outcome]))
}

interface Open {
  id: string
  time: number
  session_id: string | null
  agent_id: string | null
  tool_use_id: string | null
  checked_at: number | null
}

/** Fill in what became of the questions that have no answer yet. */
export async function settleOutcomes(now = Date.now()): Promise<void> {
  const db = getDatabase()
  const open = db.prepare(`
    SELECT id, time, session_id, agent_id, tool_use_id, checked_at FROM approval_events
    WHERE effect = 'ask' AND outcome IS NULL
  `).all() as Open[]
  const set = db.prepare('UPDATE approval_events SET outcome = ? WHERE id = ?')
  const checked = db.prepare('UPDATE approval_events SET checked_at = ? WHERE id = ?')

  const bySession = new Map<string, Open[]>()
  for (const row of open) {
    if (!row.session_id || !row.tool_use_id) set.run('unknown', row.id)
    else {
      const key = `${row.session_id}\n${row.agent_id ?? ''}`
      bySession.set(key, [...(bySession.get(key) ?? []), row])
    }
  }
  for (const rows of bySession.values()) {
    const file = findTranscript(rows[0].session_id!, rows[0].agent_id)
    let found = new Map<string, Outcome>()
    try {
      // A transcript that hasn't changed since the last look has nothing new.
      const changed = file && fs.statSync(file).mtimeMs
      if (changed && rows.some(row => row.checked_at === null || changed >= row.checked_at)) {
        found = await resultsIn(file, new Set(rows.map(row => row.tool_use_id!)))
      }
    } catch {
      // Gone or unreadable: not known.
    }
    for (const row of rows) {
      const outcome = found.get(row.tool_use_id!)
      if (outcome) set.run(outcome, row.id)
      else if (now - row.time > (file ? GIVE_UP_MS : NO_TRANSCRIPT_MS)) set.run('unknown', row.id)
      else if (file) checked.run(now, row.id)
    }
  }
}

let reading: Promise<void> | null = null

/** Bring the database up to date. Calls made at the same time share one pass. */
export function updateRecords(): Promise<void> {
  reading ??= (async () => {
    readLog()
    await settleOutcomes()
  })().finally(() => (reading = null))
  return reading
}

const nothing = (): Numbers => ({ matched: 0, recorded: 0, asked: 0, approved: 0, refused: 0, unanswered: 0, unknown: 0, blocked: 0 })

function add(numbers: Numbers, effect: string, outcome: Outcome | null, count: number) {
  numbers.matched += count
  if (effect === 'record') numbers.recorded += count
  if (effect === 'refuse') numbers.blocked += count
  if (effect === 'ask') {
    numbers.asked += count
    numbers[outcome ?? 'unknown'] += count
  }
}

export interface PeriodNumbers {
  days: number
  total: Numbers
  kinds: Partial<Record<Kind | 'own', Numbers>>
}

export function numbersFor(days: number, now = Date.now()): PeriodNumbers {
  const rows = getDatabase().prepare(`
    SELECT kind, effect, outcome, COUNT(*) AS count FROM approval_events
    WHERE time > ? AND kind != 'broken' GROUP BY kind, effect, outcome
  `).all(now - days * 86_400_000) as Array<{ kind: Kind | 'own'; effect: string; outcome: Outcome | null; count: number }>
  const result: PeriodNumbers = { days, total: nothing(), kinds: {} }
  for (const row of rows) {
    add(result.total, row.effect, row.outcome, row.count)
    add((result.kinds[row.kind] ??= nothing()), row.effect, row.outcome, row.count)
  }
  return result
}

export const latestRecords = (limit = 50) =>
  getDatabase().prepare(`
    SELECT id, time, session_id AS session, agent_id AS agent, tool, rule, kind, effect, outcome
    FROM approval_events ORDER BY time DESC, id DESC LIMIT ?
  `).all(limit) as ApprovalRecord[]
