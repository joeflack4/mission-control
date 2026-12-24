/**
 * The receiving copy: computers, their keys, and what they sent. Off unless the server
 * is started with MC_SYNC_RECEIVE=1.
 *
 * A computer key is good for one thing, sending updates. It is stored only as a hash.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { getDatabase } from '@/lib/db'
import { calculateClaudeUsageCost, type ClaudeUsage } from '@/lib/token-pricing'
import type { Update } from './schema'

export const receiveEnabled = (): boolean => process.env.MC_SYNC_RECEIVE === '1'

export const KEY_PATTERN = /^mcs_[A-Za-z0-9_-]{43}$/

const hashKey = (key: string) => createHash('sha256').update(key).digest()
const newKey = () => `mcs_${randomBytes(32).toString('base64url')}`
const nowMs = () => Date.now()

/** The computer this key belongs to, or null. Every stored hash is compared, in constant time. */
export function computerForKey(key: string): number | null {
  if (!KEY_PATTERN.test(key)) return null
  const presented = hashKey(key)
  const rows = getDatabase()
    .prepare('SELECT id, key_hash FROM sync_computers WHERE key_hash IS NOT NULL AND revoked_at IS NULL')
    .all() as Array<{ id: number; key_hash: string }>
  let found: number | null = null
  for (const row of rows) {
    const stored = Buffer.from(row.key_hash, 'hex')
    if (stored.length === presented.length && timingSafeEqual(stored, presented)) found = row.id
  }
  return found
}

/** Returns the key once. Null when the name is taken. */
export function addComputer(name: string): { id: number; key: string } | null {
  const db = getDatabase()
  if (db.prepare('SELECT 1 FROM sync_computers WHERE name = ?').get(name)) return null
  const key = newKey()
  const result = db.prepare('INSERT INTO sync_computers (name, key_hash, created_at) VALUES (?, ?, ?)')
    .run(name, hashKey(key).toString('hex'), nowMs())
  return { id: Number(result.lastInsertRowid), key }
}

/** A new key for a computer already listed, so that what it sent stays its own. The old key stops working. */
export function replaceKey(id: number): string | null {
  const key = newKey()
  const changed = getDatabase().prepare('UPDATE sync_computers SET key_hash = ?, revoked_at = NULL WHERE id = ?')
    .run(hashKey(key).toString('hex'), id).changes
  return changed ? key : null
}

export function cancelKey(id: number): boolean {
  return getDatabase().prepare('UPDATE sync_computers SET key_hash = NULL, revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .run(nowMs(), id).changes > 0
}

/**
 * Store one checked update, all or nothing. Every item has its own ID: sending it again
 * changes nothing, a newer version from the same computer replaces the old one, and the
 * computer that sent an item first is the only one that can change it.
 * `projects` is for the web app only; this copy doesn't show or keep it.
 */
export function storeUpdate(computerId: number, update: Update): void {
  const db = getDatabase()
  const response = db.prepare(`
    INSERT INTO sync_responses (id, computer_id, session_id, subagent, at, model, usage, skill, task)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, subagent = excluded.subagent, at = excluded.at,
      model = excluded.model, usage = excluded.usage, skill = excluded.skill, task = excluded.task
    WHERE sync_responses.computer_id = excluded.computer_id
  `)
  const session = db.prepare(`
    INSERT INTO sync_sessions (id, computer_id, title, project, model, started_at, last_activity_at, status, subagents)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, project = excluded.project, model = excluded.model,
      started_at = excluded.started_at, last_activity_at = excluded.last_activity_at, status = excluded.status,
      subagents = excluded.subagents
    WHERE sync_sessions.computer_id = excluded.computer_id
  `)
  const claim = db.prepare(`
    INSERT INTO sync_claims (id, computer_id, session_id, kind, result, claimed_at, reason, evidence_url, dismissed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, kind = excluded.kind, result = excluded.result,
      claimed_at = excluded.claimed_at, reason = excluded.reason, evidence_url = excluded.evidence_url,
      dismissed = excluded.dismissed
    WHERE sync_claims.computer_id = excluded.computer_id
  `)
  db.transaction(() => {
    for (const r of update.responses) {
      response.run(r.id, computerId, r.sessionId, r.subagent ? 1 : 0, r.at, r.model, JSON.stringify(r.usage), r.skill, r.task)
    }
    for (const s of update.sessions) {
      session.run(s.id, computerId, s.title, s.project, s.model, s.startedAt, s.lastActivityAt, s.status, s.subagents)
    }
    for (const c of update.claims) {
      claim.run(c.id, computerId, c.sessionId, c.kind, c.result, c.claimedAt, c.reason, c.evidenceUrl, c.dismissed ? 1 : 0)
    }
    db.prepare('UPDATE sync_computers SET last_sync_at = ? WHERE id = ?').run(nowMs(), computerId)
  })()
}

export interface ComputerTotals {
  sessions: number
  /** USD at API list prices, worked out here. Leaves out responses counted in `unpricedTokens`. */
  cost: number
  unpricedTokens: number
  claimsConfirmed: number
  claimsTotal: number
}

export interface ComputerSummary extends ComputerTotals {
  id: number
  name: string
  cancelled: boolean
  lastSyncAt: number | null
}

export function listComputers(): { computers: ComputerSummary[]; total: ComputerTotals } {
  const db = getDatabase()
  const rows = db.prepare('SELECT id, name, revoked_at, last_sync_at FROM sync_computers ORDER BY name')
    .all() as Array<{ id: number; name: string; revoked_at: number | null; last_sync_at: number | null }>

  const computers = new Map<number, ComputerSummary>(rows.map(row => [row.id, {
    id: row.id,
    name: row.name,
    cancelled: row.revoked_at !== null,
    lastSyncAt: row.last_sync_at,
    sessions: 0,
    cost: 0,
    unpricedTokens: 0,
    claimsConfirmed: 0,
    claimsTotal: 0,
  }]))

  const responses = db.prepare('SELECT computer_id, model, at, usage FROM sync_responses')
  for (const row of responses.iterate() as IterableIterator<{ computer_id: number; model: string | null; at: number; usage: string }>) {
    const computer = computers.get(row.computer_id)
    if (!computer) continue
    const usage = JSON.parse(row.usage) as ClaudeUsage
    const cost = calculateClaudeUsageCost(row.model ?? '', usage, row.at)
    if (cost === null) computer.unpricedTokens += usage.input + usage.cacheRead + usage.cacheWrite + usage.output
    else computer.cost += cost
  }
  for (const row of db.prepare('SELECT computer_id, COUNT(*) AS n FROM sync_sessions GROUP BY computer_id').all() as Array<{ computer_id: number; n: number }>) {
    const computer = computers.get(row.computer_id)
    if (computer) computer.sessions = row.n
  }
  const claims = db.prepare(`
    SELECT computer_id, COUNT(*) AS total, COALESCE(SUM(result = 'confirmed'), 0) AS confirmed
    FROM sync_claims WHERE dismissed = 0 GROUP BY computer_id
  `).all() as Array<{ computer_id: number; total: number; confirmed: number }>
  for (const row of claims) {
    const computer = computers.get(row.computer_id)
    if (!computer) continue
    computer.claimsTotal = row.total
    computer.claimsConfirmed = row.confirmed
  }

  const list = [...computers.values()]
  const total: ComputerTotals = { sessions: 0, cost: 0, unpricedTokens: 0, claimsConfirmed: 0, claimsTotal: 0 }
  for (const c of list) {
    total.sessions += c.sessions
    total.cost += c.cost
    total.unpricedTokens += c.unpricedTokens
    total.claimsConfirmed += c.claimsConfirmed
    total.claimsTotal += c.claimsTotal
  }
  return { computers: list, total }
}
