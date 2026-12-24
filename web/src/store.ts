/**
 * What the computers sent. Everything read is kept in memory and changed there as new
 * data arrives, so that opening a page doesn't wake the database again. One copy of the
 * app runs, so the memory is the truth while it runs.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { ProjectNeeds, SyncClaim, SyncResponse, SyncSession, Update } from '@/lib/sync/schema'
import { MAX_BYTES, MAX_BYTES_TOTAL, TOTAL_ROWS_FACTOR } from './config.ts'
import type { Db } from './db.ts'

export const KEY_PATTERN = /^mcs_[A-Za-z0-9_-]{43}$/
export const MAX_COMPUTERS = 20
/** An update with nothing new is written down at most this often. */
export const HEARTBEAT_WRITE_MS = 60 * 60 * 1000
const PAGE = 20_000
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
  /** Size of everything it has written, as JSON. Changed rows count again, so it's never too low. */
  bytes: number
}

export type Response = SyncResponse & { computerId: number }
export type Session = SyncSession & { computerId: number }
export type Claim = SyncClaim & { computerId: number }

interface Items {
  sessions: Map<string, Session>
  responses: Map<string, Response>
  claims: Map<string, Claim>
}
export interface Content extends Items {
  /** By computer: the last list each one sent. */
  projects: Map<number, ProjectNeeds>
}

/** Column name, Postgres type and the field it comes from. */
type Column = [column: string, type: string, field: string]

const TABLES: Record<keyof Items, Column[]> = {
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
const KINDS = Object.keys(TABLES) as Array<keyof Items>

/**
 * Insert what is new and change what differs, only for rows of this computer. A row that
 * is the same, or another computer's, isn't touched at all. With `keepSession`, neither
 * is a row that another session has.
 */
function upsert(table: keyof Items, keepSession = false): string {
  const columns = TABLES[table]
  const names = columns.map(([column]) => column)
  const list = (prefix: string) => names.map(name => `${prefix}.${name}`).join(', ')
  return `
    INSERT INTO ${table} AS t (id, computer_id, ${names.join(', ')})
    SELECT r.id, $1, ${list('r')}
    FROM jsonb_to_recordset($2::jsonb) AS r(id text, ${columns.map(([column, type]) => `${column} ${type}`).join(', ')})
    WHERE NOT EXISTS (
      SELECT 1 FROM ${table} x WHERE x.id = r.id
      AND (x.computer_id <> $1 ${keepSession ? 'OR x.session_id <> r.session_id' : ''} OR (${list('x')}) IS NOT DISTINCT FROM (${list('r')}))
    )
    ON CONFLICT (id) DO UPDATE SET ${names.map(name => `${name} = excluded.${name}`).join(', ')}
    WHERE t.computer_id = excluded.computer_id ${keepSession ? 'AND t.session_id = excluded.session_id' : ''}
    RETURNING id, (xmax = 0) AS inserted
  `
}

function select(table: keyof Items): string {
  const fields = TABLES[table].map(([column, , field]) => `${column} AS "${field}"`).join(', ')
  return `SELECT id, computer_id AS "computerId", ${fields} FROM ${table} WHERE id > $1 ORDER BY id LIMIT ${PAGE}`
}

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')
const newKey = () => `mcs_${randomBytes(32).toString('base64url')}`

/** Half a character (from a text cut short) is refused by the database, so it is replaced. */
const toJson = (value: unknown) => JSON.stringify(value, (_name, v) => (typeof v === 'string' ? v.toWellFormed() : v))

export class StorageFull extends Error {
  /** `limit` in words, like "300000 rows". */
  constructor(readonly limit: string, readonly who: 'computer' | 'app') {
    super('storage full')
  }
}
const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`

/** The key was cancelled in the database while this copy still had it in memory. */
class KeyCancelled extends Error {}

export type Stored = 'stored' | 'refused'
export interface StoreOptions {
  /** A response never moves from one session to another. Only for updates without sessions of their own. */
  keepSession?: boolean
}

export function createStore(db: Db, maxRows: number, now: () => number, maxBytes = MAX_BYTES, maxBytesTotal = MAX_BYTES_TOTAL) {
  let computerCache: Computer[] | null = null
  let content: Content | null = null
  /** Goes up whenever pages would show something else. */
  let version = 0
  const seen = new Map<number, number>()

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
        last_sync_at AS "savedSyncAt", items, bytes
      FROM computers ORDER BY name
    `)
  }
  const computers = (): Promise<Computer[]> => (computerCache ? Promise.resolve(computerCache) : inTurn(loadComputers))

  async function loadTable<T extends { id: string }>(table: keyof Items): Promise<Map<string, T>> {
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
    projects: new Map((await db.query<{ id: number; report: ProjectNeeds }>('SELECT computer_id AS id, report FROM project_needs'))
      .map(row => [row.id, row.report])),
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
  function storeUpdate(computer: Computer, update: Update, { keepSession }: StoreOptions = {}): Promise<Stored> {
    return inTurn(async () => {
      // Read again: the computer may have been cancelled while this update waited.
      const current = (await loadComputers()).find(c => c.id === computer.id)
      if (!current || current.keyHash !== computer.keyHash || current.revokedAt !== null) return 'refused'

      // Within one update, the last of two items with one ID wins.
      const items = KINDS.map(kind => {
        const byId = new Map((update[kind] as Array<{ id: string }>).map(item => [item.id, item]))
        return [kind, JSON.parse(toJson([...byId.values()])) as Array<Record<string, unknown> & { id: string }>] as const
      }).filter(([, list]) => list.length > 0)

      const projects = update.projects && JSON.parse(toJson(update.projects)) as ProjectNeeds
      if (items.length === 0 && projects === undefined) {
        await heartbeat(current)
        return 'stored'
      }

      const time = now()
      const result = await db.transaction(async query => {
        await query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_COMPUTER, current.id])
        const written: Array<{ kind: keyof Items; item: Record<string, unknown> & { id: string } }> = []
        let added = 0
        let size = 0
        for (const [kind, list] of items) {
          const rows = list.map(item => ({
            id: item.id,
            ...Object.fromEntries(TABLES[kind].map(([column, , field]) => [column, item[field]])),
          }))
          const done = await query<{ id: string; inserted: boolean }>(upsert(kind, keepSession), [current.id, JSON.stringify(rows)])
          const byId = new Map(list.map(item => [item.id, item]))
          for (const { id, inserted } of done) {
            const item = byId.get(id)!
            written.push({ kind, item })
            size += Buffer.byteLength(JSON.stringify(item))
            if (inserted) added++
          }
        }
        // One row for each computer, bounded by the format, so it doesn't count towards the storage limits.
        const projectsChanged = projects === undefined ? [] : projects === null
          ? await query('DELETE FROM project_needs WHERE computer_id = $1 RETURNING computer_id', [current.id])
          : await query(`
              INSERT INTO project_needs AS p (computer_id, report) VALUES ($1, $2::jsonb)
              ON CONFLICT (computer_id) DO UPDATE SET report = excluded.report WHERE p.report IS DISTINCT FROM excluded.report
              RETURNING computer_id
            `, [current.id, JSON.stringify(projects)])
        if (written.length === 0 && projectsChanged.length === 0) return null
        // The key is checked once more here, in the database: it may have been cancelled there.
        const [row] = await query<{ items: number; bytes: number }>(`
          UPDATE computers SET items = items + $2, bytes = bytes + $3, last_sync_at = $4
          WHERE id = $1 AND key_hash = $5 AND revoked_at IS NULL RETURNING items, bytes
        `, [current.id, added, size, time, current.keyHash])
        if (!row) throw new KeyCancelled()
        if (row.items > maxRows && added > 0) throw new StorageFull(`${maxRows} rows`, 'computer')
        if (row.bytes > maxBytes) throw new StorageFull(megabytes(maxBytes), 'computer')
        const [all] = await query<{ items: number; bytes: number }>(
          'SELECT SUM(items)::bigint AS items, SUM(bytes)::bigint AS bytes FROM computers')
        if (all.items > maxRows * TOTAL_ROWS_FACTOR && added > 0) throw new StorageFull(`${maxRows * TOTAL_ROWS_FACTOR} rows`, 'app')
        if (all.bytes > maxBytesTotal) throw new StorageFull(megabytes(maxBytesTotal), 'app')
        return { written, items: row.items, bytes: row.bytes }
      }).catch((error: unknown) => {
        if (!(error instanceof KeyCancelled)) throw error
        computerCache = null
        changed()
        return 'refused' as const
      })
      if (result === 'refused') return 'refused'

      if (!result) {
        await heartbeat(current)
        return 'stored'
      }
      seen.set(current.id, time)
      current.savedSyncAt = time
      current.items = result.items
      current.bytes = result.bytes
      if (content) {
        for (const { kind, item } of result.written) {
          (content[kind] as Map<string, unknown>).set(item.id, { ...item, computerId: current.id })
        }
        if (projects) content.projects.set(current.id, projects)
        else if (projects === null) content.projects.delete(current.id)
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

  return {
    computers,
    content: contentNow,
    /** What is in memory already, or null. Asking never loads anything. */
    loadedContent: () => content,
    computerForKey,
    lastSync,
    storeUpdate,
    flush,
    addComputer,
    replaceKey,
    cancelKey,
    version: () => version,
    maxRows,
    maxBytes,
  }
}

export type Store = ReturnType<typeof createStore>
