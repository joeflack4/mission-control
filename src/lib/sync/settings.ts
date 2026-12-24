/**
 * The sending copy's connection settings and last result. Secrets are in secrets.ts.
 */

import { getDatabase } from '@/lib/db'
import { loadSecrets, saveSecrets, type SyncSecrets } from './secrets'

export const INTERVALS = [0, 5, 15, 60] as const
export type Interval = (typeof INTERVALS)[number]

export type SyncErrorCode =
  | 'other_version' | 'storage_full' | 'not_set_up' | 'local' | 'unreachable' | 'redirect' | 'refused_key' | 'not_receiving'
  | 'refused_data' | 'busy_receiver' | 'server' | 'not_a_copy' | 'settings_changed'

export interface LastSync {
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: { code: SyncErrorCode; status: number | null } | null
  /** Items the other copy accepted in the last attempt. */
  lastSent: number
}

export function readState<T>(key: string, fallback: T): T {
  const row = getDatabase().prepare('SELECT value FROM sync_state WHERE key = ?').get(key) as { value: string } | undefined
  return row ? JSON.parse(row.value) as T : fallback
}

export function writeState(key: string, value: unknown): void {
  getDatabase().prepare('INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}

export const readAddress = (): string => readState('address', '')
export const readInterval = (): Interval => readState<Interval>('interval', 0)
/** Goes up whenever the address or a secret changes, so that a running sync stops. */
export const readGeneration = (): number => readState('generation', 0)
export const readLastSync = (): LastSync =>
  readState<LastSync>('last', { lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastSent: 0 })

/**
 * The address of the other copy, as its origin. Only https. For testing, plain http to this
 * computer itself is taken too, when MC_SYNC_ALLOW_LOCAL_HTTP=1: any program listening on
 * that port gets the key. Null when it isn't acceptable.
 */
export function parseAddress(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  const local = process.env.MC_SYNC_ALLOW_LOCAL_HTTP === '1' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null
  return url.origin
}

export interface SettingsChange {
  /** An origin from parseAddress, or '' to disconnect. */
  address?: string
  key?: string
  interval?: Interval
  /** Null removes it. */
  serviceToken?: { clientId: string; clientSecret: string } | null
}

/**
 * Apply a change. A new address drops the stored key and service token unless new ones
 * come with it, so that they are never sent somewhere they weren't made for. A new
 * address or key means everything is sent again.
 */
export function changeSettings(change: SettingsChange): { addressChanged: boolean } {
  const before = readAddress()
  const addressChanged = change.address !== undefined && change.address !== before
  const keyChanged = change.key !== undefined
  const tokenChanged = change.serviceToken !== undefined

  if (addressChanged || keyChanged || tokenChanged) {
    const secrets: SyncSecrets = addressChanged ? {} : loadSecrets()
    if (change.address === '') {
      saveSecrets({})
    } else {
      if (change.key !== undefined) secrets.key = change.key
      if (change.serviceToken !== undefined) {
        secrets.clientId = change.serviceToken?.clientId
        secrets.clientSecret = change.serviceToken?.clientSecret
      }
      saveSecrets(secrets)
    }
  }

  const db = getDatabase()
  db.transaction(() => {
    if (change.address !== undefined) writeState('address', change.address)
    if (change.interval !== undefined) writeState('interval', change.interval)
    if (addressChanged || keyChanged || tokenChanged) writeState('generation', readGeneration() + 1)
    if (addressChanged || keyChanged) {
      db.prepare('DELETE FROM sync_sent').run()
      writeState('last', { lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastSent: 0 })
    }
  })()
  return { addressChanged }
}
