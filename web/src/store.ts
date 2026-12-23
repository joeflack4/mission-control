/**
 * What the computers sent. Everything read is kept in memory and changed there as new
 * data arrives, so that opening a page doesn't wake the database again. One copy of the
 * app runs, so the memory is the truth while it runs.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SyncClaim, SyncResponse, SyncSession, Update } from '@/lib/sync/schema'
import { TOTAL_ROWS_FACTOR } from './config.ts'
import type { Db } from './db.ts'

export const KEY_PATTERN = /^mcs_[A-Za-z0-9_-]{43}$/
export const MAX_COMPUTERS = 20
/** An update with nothing new is written down at most this often. */
export const HEARTBEAT_WRITE_MS = 60 * 60 * 1000
export const LOGIN_WINDOW_MS = 15 * 60 * 1000
export const LOGIN_PER_ADDRESS = 5
export const LOGIN_TOTAL = 30
const PAGE = 20_000
const LOCK_LOGIN = 7_271_431
const LOCK_COMPUTER = 7_271_432

export interface Computer {
  id: number
  name: string
  keyHash: string | null
  createdAt: number
  revokedAt: number | null
  /** As last written to the database. `lastSync` also knows what is only in memory. */
  savedSyncAt: number | null
  items: number
}

export type Response = SyncResponse & { computerId: number }
export type Session = SyncSession & { computerId: number }
export type Claim = SyncClaim & { computerId: number }

export interface Content {
  sessions: Map<string, Session>
  responses: Map<string, Response>
  claims: Map<string, Claim>
}

/** Column name, Postgres type and the field it comes from. */
type Column = [column: string, type: string, field: string]

const TABLES: Record<keyof Content, Column[]> = {
  sessions: [
    ['title', 'text', 'title'], ['project', 'text', 'project'], ['model', 'text', 'model'],
    ['started_at', 'bigint', 'startedAt'], ['last_activity_at', 'bigint', 'lastActivityAt'],
    ['status', 'text', 'status'], ['subagents', 'integer', 'subagents'],
    ['needs_input', 'boolean', 'needsInput'], ['unread', 'boolean', 'unread'],
  ],
  responses: [
    ['session_id', 'text', 'sessionId'], ['subagent', 'boolean', 'subagent'], ['at', 'bigint', 'at'],
    ['model', 'text', 'model'], ['usage', 'jsonb', 'usage'], ['skill', 'text', 'skill'], ['task', 'text', 'task'],
  ],
  claims: [
    ['session_id', 'text', 'sessionId'], ['kind', 'text', 'kind'], ['result', 'text', 'result'],
    ['claimed_at', 'bigint', 'claimedAt'], ['reason', 'text', 'reason'], ['evidence_url', 'text', 'evidenceUrl'],
    ['dismissed', 'boolean', 'dismissed'],
  ],
}
const KINDS = Object.keys(TABLES) as Array<keyof Content>

/**
 * Insert what is new and change what differs, only for rows of this computer. A row that
 * is the same, or another computer's, isn't touched at all.
 */
function upsert(table: keyof Content): string {
  const columns = TABLES[table]
  const names = columns.map(([column]) => column)
  const list = (prefix: string) => names.map(name => `${prefix}.${name}`).join(', ')
  return `
    INSERT INTO ${table} AS t (id, computer_id, ${names.join(', ')})
    SELECT r.id, $1, ${list('r')}
    FROM jsonb_to_recordset($2::jsonb) AS r(id text, ${columns.map(([column, type]) => `${column} ${type}`).join(', ')})
    WHERE NOT EXISTS (
      SELECT 1 FROM ${table} x WHERE x.id = r.id
      AND (x.computer_id <> $1 OR (${list('x')}) IS NOT DISTINCT FROM (${list('r')}))
    )
    ON CONFLICT (id) DO UPDATE SET ${names.map(name => `${name} = excluded.${name}`).join(', ')}
    WHERE t.computer_id = excluded.computer_id
    RETURNING id, (xmax = 0) AS inserted
  `
}

function select(table: keyof Content): string {
  const fields = TABLES[table].map(([column, , field]) => `${column} AS "${field}"`).join(', ')
  return `SELECT id, computer_id AS "computerId", ${fields} FROM ${table} WHERE id > $1 ORDER BY id LIMIT ${PAGE}`
}

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')
const newKey = () => `mcs_${randomBytes(32).toString('base64url')}`

/** Half a character (from a text cut short) is refused by the database, so it is replaced. */
const toJson = (value: unknown) => JSON.stringify(value, (_name, v) => (typeof v === 'string' ? v.toWellFormed() : v))

export class StorageFull extends Error {
  constructor(readonly limit: number, readonly who: 'computer' | 'app') {
    super('storage full')
  }
}

export type Stored = 'stored' | 'refused'

export function createStore(db: Db, maxRows: number, now: () => number) {
  let computerCache: Computer[] | null = null
  let content: Content | null = null
  /** Goes up whenever pages would show something else. */
  let version = 0
  const seen = new Map<number, number>()
  const blockedUntil = new Map<string, number>()

  // Loading and writing take turns, so that memory never misses a change.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work)
    queue = run.catch(() => {})
    return run
  }

  const changed = () => { version++ }

  async function loadComputers(): Promise<Computer[]> {
    return computerCache ??= await db.query<Computer & Record<string, unknown>>(`
      SELECT id, name, key_hash AS "keyHash", created_at AS "createdAt", revoked_at AS "revokedAt",
        last_sync_at AS "savedSyncAt", items
      FROM computers ORDER BY name
    `)
  }
  const computers = (): Promise<Computer[]> => (computerCache ? Promise.resolve(computerCache) : inTurn(loadComputers))

  async function loadTable<T extends { id: string }>(table: keyof Content): Promise<Map<string, T>> {
    const all = new Map<string, T>()
    // Names repeat on most rows, so each is kept once.
    const names = new Map<string, string>()
    const once = (name: string) => names.get(name) ?? (names.set(name, name), name)
    for (let after = ''; ;) {
      const rows = await db.query<Record<string, unknown>>(select(table), [after])
      for (const row of rows) {
        for (const field of ['sessionId', 'model', 'skill', 'task', 'project']) {
          const value = row[field]
          if (typeof value === 'string') row[field] = once(value)
        }
        all.set(row.id as string, row as T)
      }
      if (rows.length < PAGE) return all
      after = rows[rows.length - 1].id as string
    }
  }

  const contentNow = (): Promise<Content> => content ? Promise.resolve(content) : inTurn(async () => content ??= {
    sessions: await loadTable<Session>('sessions'),
    responses: await loadTable<Response>('responses'),
    claims: await loadTable<Claim>('claims'),
  })

  /** The computer this key belongs to, or null. Every stored hash is compared, in constant time. */
  async function computerForKey(key: string): Promise<Computer | null> {
    if (!KEY_PATTERN.test(key)) return null
    const presented = Buffer.from(hashKey(key))
    let found: Computer | null = null
    for (const computer of await computers()) {
      if (!computer.keyHash || computer.revokedAt !== null) continue
      const stored = Buffer.from(computer.keyHash)
      if (stored.length === presented.length && timingSafeEqual(stored, presented)) found = computer
    }
    return found
  }

  const lastSync = (computer: Computer): number | null => {
    const time = Math.max(computer.savedSyncAt ?? 0, seen.get(computer.id) ?? 0)
    return time || null
  }

  async function writeSyncTime(computer: Computer, time: number): Promise<void> {
    await db.query('UPDATE computers SET last_sync_at = $2 WHERE id = $1', [computer.id, time])
    computer.savedSyncAt = time
  }

  async function heartbeat(computer: Computer): Promise<void> {
    const time = now()
    seen.set(computer.id, time)
    changed()
    if (computer.savedSyncAt === null || time - computer.savedSyncAt >= HEARTBEAT_WRITE_MS) await writeSyncTime(computer, time)
  }

  /**
   * Store one checked update, all or nothing. Sending an item again changes nothing, and
   * the computer that sent an item first is the only one that can change it.
   */
  function storeUpdate(computer: Computer, update: Update): Promise<Stored> {
    return inTurn(async () => {
      // Read again: the computer may have been cancelled while this update waited.
      const current = (await loadComputers()).find(c => c.id === computer.id)
      if (!current || current.keyHash !== computer.keyHash || current.revokedAt !== null) return 'refused'

      // Within one update, the last of two items with one ID wins.
      const items = KINDS.map(kind => {
        const byId = new Map((update[kind] as Array<{ id: string }>).map(item => [item.id, item]))
        return [kind, JSON.parse(toJson([...byId.values()])) as Array<Record<string, unknown> & { id: string }>] as const
      }).filter(([, list]) => list.length > 0)

      if (items.length === 0) {
        await heartbeat(current)
        return 'stored'
      }

      const time = now()
      const result = await db.transaction(async query => {
        await query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_COMPUTER, current.id])
        const written: Array<{ kind: keyof Content; item: Record<string, unknown> & { id: string } }> = []
        let added = 0
        for (const [kind, list] of items) {
          const rows = list.map(item => ({
            id: item.id,
            ...Object.fromEntries(TABLES[kind].map(([column, , field]) => [column, item[field]])),
          }))
          const done = await query<{ id: string; inserted: boolean }>(upsert(kind), [current.id, JSON.stringify(rows)])
          const byId = new Map(list.map(item => [item.id, item]))
          for (const { id, inserted } of done) {
            written.push({ kind, item: byId.get(id)! })
            if (inserted) added++
          }
        }
        if (written.length === 0) return null
        const [row] = await query<{ items: number }>(
          'UPDATE computers SET items = items + $2, last_sync_at = $3 WHERE id = $1 RETURNING items', [current.id, added, time])
        if (added > 0) {
          if (row.items > maxRows) throw new StorageFull(maxRows, 'computer')
          const [{ all }] = await query<{ all: number }>('SELECT SUM(items)::bigint AS all FROM computers')
          if (all > maxRows * TOTAL_ROWS_FACTOR) throw new StorageFull(maxRows * TOTAL_ROWS_FACTOR, 'app')
        }
        return { written, total: row.items }
      })

      if (!result) {
        await heartbeat(current)
        return 'stored'
      }
      seen.set(current.id, time)
      current.savedSyncAt = time
      current.items = result.total
      if (content) {
        for (const { kind, item } of result.written) {
          (content[kind] as Map<string, unknown>).set(item.id, { ...item, computerId: current.id })
        }
      }
      changed()
      return 'stored'
    })
  }

  /** Write down the sync times that are only in memory. For shutting down. */
  function flush(): Promise<void> {
    return inTurn(async () => {
      for (const computer of computerCache ?? []) {
        const time = seen.get(computer.id)
        if (time && time > (computer.savedSyncAt ?? 0)) await writeSyncTime(computer, time)
      }
    })
  }

  /** Make a change to the list of computers, then read it again. */
  const changeComputers = <T>(work: () => Promise<T>): Promise<T> => inTurn(async () => {
    try {
      return await work()
    } finally {
      computerCache = null
      changed()
    }
  })

  /** Returns the key once. */
  const addComputer = (name: string): Promise<{ id: number; key: string } | 'taken' | 'too_many'> => changeComputers(async () => {
    const [{ n }] = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM computers')
    if (n >= MAX_COMPUTERS) return 'too_many'
    const key = newKey()
    const rows = await db.query<{ id: number }>(
      'INSERT INTO computers (name, key_hash, created_at) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING RETURNING id',
      [name, hashKey(key), now()])
    return rows.length ? { id: rows[0].id, key } : 'taken'
  })

  /** A new key for a computer already listed, so that what it sent stays its own. */
  const replaceKey = (id: number): Promise<string | null> => changeComputers(async () => {
    const key = newKey()
    const rows = await db.query('UPDATE computers SET key_hash = $2, revoked_at = NULL WHERE id = $1 RETURNING id', [id, hashKey(key)])
    return rows.length ? key : null
  })

  const cancelKey = (id: number): Promise<boolean> => changeComputers(async () => {
    const rows = await db.query(
      'UPDATE computers SET key_hash = NULL, revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING id', [id, now()])
    return rows.length > 0
  })

  /**
   * Count a sign-in try before the password is looked at, so that tries sent together
   * can't all get through. Kept in the database, so that a restart doesn't reset it.
   * False when this address, or everyone together, has tried too often.
   */
  async function reserveLogin(who: string): Promise<boolean> {
    const time = now()
    // A block already found is remembered, so that further tries don't wake the database.
    if ((blockedUntil.get(who) ?? 0) > time || (blockedUntil.get('*') ?? 0) > time) return false
    return db.transaction(async query => {
      await query('SELECT pg_advisory_xact_lock($1)', [LOCK_LOGIN])
      await query('DELETE FROM login_attempts WHERE at <= $1', [time - LOGIN_WINDOW_MS])
      const [{ total, mine }] = await query<{ total: number; mine: number }>(
        'SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE who = $1) AS mine FROM login_attempts', [who])
      if (total >= LOGIN_TOTAL || mine >= LOGIN_PER_ADDRESS) {
        if (blockedUntil.size >= 10_000) blockedUntil.clear()
        blockedUntil.set(total >= LOGIN_TOTAL ? '*' : who, time + 30_000)
        return false
      }
      await query('INSERT INTO login_attempts (who, at) VALUES ($1, $2)', [who, time])
      return true
    })
  }

  /** The right password: this address's tries no longer count. */
  const loginWorked = async (who: string): Promise<void> => {
    await db.query('DELETE FROM login_attempts WHERE who = $1', [who])
  }

  return {
    computers,
    content: contentNow,
    computerForKey,
    lastSync,
    storeUpdate,
    flush,
    addComputer,
    replaceKey,
    cancelKey,
    reserveLogin,
    loginWorked,
    version: () => version,
    maxRows,
  }
}

export type Store = ReturnType<typeof createStore>
