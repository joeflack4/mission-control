/**
 * Send what changed to the other copy, in batches. What the other copy accepted is
 * remembered batch by batch, so a sync can fail at any point and be run again.
 * Only one sync runs at a time.
 */

import { createHash } from 'node:crypto'
import { getDatabase } from '@/lib/db'
import { logger } from '@/lib/logger'
import { collectItems, type SyncItems } from './collect'
import { projectsToSend } from '@/lib/project-needs'
import { MAX_ITEMS, SYNC_VERSION, type ProjectNeeds, type Update } from './schema'
import { loadSecrets, type SyncSecrets } from './secrets'
import {
  parseAddress, readAddress, readGeneration, readInterval, readLastSync, writeState,
  type LastSync, type SyncErrorCode,
} from './settings'

const TIMEOUT_MS = 60_000
const RATE_LIMIT_WAIT_MS = 61_000
const RATE_LIMIT_TRIES = 5
const SAMPLE_PER_LIST = 3
const KINDS = ['sessions', 'responses', 'claims'] as const
type Kind = (typeof KINDS)[number]

interface Pending {
  kind: Kind
  item: SyncItems[Kind][number]
  hash: string
}

class SyncError extends Error {
  constructor(readonly code: SyncErrorCode, readonly status: number | null = null) {
    super(code)
  }
}

const hashOf = (item: unknown) => createHash('sha256').update(JSON.stringify(item)).digest('hex')

/** The items the other copy doesn't have yet, or has an older version of. */
function changed(items: SyncItems): Pending[] {
  // One query for each kind, however many items there are.
  const sent = getDatabase().prepare('SELECT id, hash FROM sync_sent WHERE kind = ?')
  const pending: Pending[] = []
  for (const kind of KINDS) {
    const hashes = new Map((sent.all(kind) as Array<{ id: string; hash: string }>).map(row => [row.id, row.hash]))
    for (const item of items[kind]) {
      const hash = hashOf(item)
      if (hashes.get(item.id) !== hash) pending.push({ kind, item, hash })
    }
  }
  return pending
}

function toBody(batch: Pending[]): Update {
  const list = (kind: Kind) => batch.filter(p => p.kind === kind).map(p => p.item)
  return { version: SYNC_VERSION, sessions: list('sessions'), responses: list('responses'), claims: list('claims') } as Update
}

/** The projects' list when the other copy has another one, with its hash. It is one row, sent whole. */
function changedProjects(): { projects: ProjectNeeds | null; hash: string } | null {
  const projects = projectsToSend()
  // Couldn't be read just now: say nothing, so the other copy keeps what it has.
  if (projects === undefined) return null
  const sent = getDatabase().prepare("SELECT hash FROM sync_sent WHERE kind = 'projects'").get() as { hash: string } | undefined
  // Nothing to take back from a copy that never had one.
  if (projects === null && !sent) return null
  const hash = hashOf(projects)
  return sent?.hash === hash ? null : { projects, hash }
}

export interface Preview {
  address: string
  counts: Record<Kind, { waiting: number; all: number }>
  /** Whether the Agent Tasks list would be sent. */
  projects: boolean
  /** The first few items of the next request, exactly as they would be sent. */
  sample: Update
}

/** What the next sync would send. Sends nothing. */
export async function previewSync(): Promise<Preview> {
  const items = await collectItems()
  const pending = changed(items)
  const projects = changedProjects()
  const sample = toBody(KINDS.flatMap(kind => pending.filter(p => p.kind === kind).slice(0, SAMPLE_PER_LIST)))
  const count = (kind: Kind) => ({ waiting: pending.filter(p => p.kind === kind).length, all: items[kind].length })
  return {
    address: readAddress(),
    counts: { sessions: count('sessions'), responses: count('responses'), claims: count('claims') },
    projects: projects !== null,
    sample: projects ? { ...sample, projects: projects.projects } : sample,
  }
}

export interface SyncOptions {
  fetch?: typeof fetch
  wait?: (ms: number) => Promise<void>
  batchSize?: number
}

async function post(address: string, secrets: SyncSecrets, body: Update, options: SyncOptions): Promise<void> {
  const send = options.fetch ?? fetch
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${secrets.key}` }
  if (secrets.clientId && secrets.clientSecret) {
    headers['CF-Access-Client-Id'] = secrets.clientId
    headers['CF-Access-Client-Secret'] = secrets.clientSecret
  }

  for (let attempt = 1; ; attempt++) {
    let response: Response
    try {
      response = await send(`${address}/api/sync/updates`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // A redirect could carry the key somewhere else.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new SyncError('unreachable')
    }
    const { status } = response
    if (status === 200) {
      // A sign-in page or another program can also answer 200.
      const answer = await response.json().catch(() => null) as { ok?: unknown; version?: unknown } | null
      if (answer?.ok !== true) throw new SyncError('not_a_copy', status)
      if (answer.version !== SYNC_VERSION) throw new SyncError('other_version', status)
      return
    }
    // Only a refused update says which field was wrong.
    const refusal = status === 400 ? await response.json().catch(() => null) as { field?: unknown } | null : null
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {})
    if (status === 429 && attempt < RATE_LIMIT_TRIES) {
      await wait(RATE_LIMIT_WAIT_MS)
      continue
    }
    if (status === 0 || (status >= 300 && status < 400)) throw new SyncError('redirect', status || null)
    if (status === 401 || status === 403) throw new SyncError('refused_key', status)
    if (status === 404) throw new SyncError('not_receiving', status)
    if (refusal?.field === 'version') throw new SyncError('other_version', status)
    if (status === 507) throw new SyncError('storage_full', status)
    if (status === 400 || status === 413) throw new SyncError('refused_data', status)
    if (status === 429) throw new SyncError('busy_receiver', status)
    throw new SyncError('server', status)
  }
}

async function run(options: SyncOptions): Promise<LastSync> {
  const before = readLastSync()
  const attemptAt = Date.now()
  let accepted = 0
  let error: LastSync['lastError'] = null
  const generation = readGeneration()
  const stillCurrent = () => readGeneration() === generation

  try {
    // Read once, so that a change during the sync can't pair an old key with a new address.
    const address = readAddress()
    const secrets = loadSecrets()
    // Checked again here: an address saved earlier may not be acceptable now.
    if (!parseAddress(address) || !secrets.key) throw new SyncError('not_set_up')

    let pending: Pending[]
    let projects: ReturnType<typeof changedProjects>
    try {
      pending = changed(await collectItems())
      projects = changedProjects()
    } catch (err) {
      logger.error({ err }, 'Sync could not read the local data')
      throw new SyncError('local')
    }

    const size = Math.min(Math.max(options.batchSize ?? MAX_ITEMS, 1), MAX_ITEMS)
    const db = getDatabase()
    const remember = db.prepare('INSERT INTO sync_sent (kind, id, hash) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET hash = excluded.hash')
    // With nothing new, one empty request still tells the other copy this computer is there.
    for (let start = 0; start === 0 || start < pending.length; start += size) {
      if (!stillCurrent()) throw new SyncError('settings_changed')
      const batch = pending.slice(start, start + size)
      const first = start === 0 ? projects : null
      await post(address, secrets, first ? { ...toBody(batch), projects: first.projects } : toBody(batch), options)
      db.transaction(() => {
        if (!stillCurrent()) return
        for (const { kind, item, hash } of batch) remember.run(kind, item.id, hash)
        if (first) remember.run('projects', 'projects', first.hash)
      })()
      accepted += batch.length
    }
  } catch (err) {
    if (!(err instanceof SyncError)) logger.error({ err }, 'Sync failed')
    error = err instanceof SyncError ? { code: err.code, status: err.status } : { code: 'local', status: null }
  }

  const result: LastSync = {
    lastAttemptAt: attemptAt,
    lastSuccessAt: error ? before.lastSuccessAt : Date.now(),
    lastError: error,
    lastSent: accepted,
  }
  // The result of a sync to an old address or key says nothing about the new one.
  if (stillCurrent()) writeState('last', result)
  return result
}

// On globalThis because the scheduler and the routes can each load their own copy of this module.
const lock = globalThis as typeof globalThis & { __mcSyncRunning?: boolean }

export const syncRunning = (): boolean => lock.__mcSyncRunning === true

/** Null when a sync is already running. */
export async function runSync(options: SyncOptions = {}): Promise<LastSync | null> {
  if (lock.__mcSyncRunning) return null
  lock.__mcSyncRunning = true
  try {
    return await run(options)
  } finally {
    lock.__mcSyncRunning = false
  }
}

/** Called by the scheduler every minute. Starts a sync when one is due, without waiting for it. */
export function autoSync(now = Date.now()): { ok: boolean; message: string } {
  const minutes = readInterval()
  if (!minutes) return { ok: true, message: 'Automatic sync is off' }
  if (!readAddress()) return { ok: true, message: 'Sync is not set up' }
  const last = readLastSync().lastAttemptAt
  // The scheduler ticks once a minute, so allow half a tick of slack.
  if (last && now - last < minutes * 60_000 - 30_000) return { ok: true, message: 'Not due yet' }
  if (syncRunning()) return { ok: true, message: 'A sync is running' }
  runSync().catch(err => logger.error({ err }, 'Automatic sync failed'))
  return { ok: true, message: 'Sync started' }
}
