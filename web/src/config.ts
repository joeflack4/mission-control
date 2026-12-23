/**
 * Settings from the environment. The app doesn't start without them, and never says
 * what was in them.
 */

import { isPasswordHash } from './password.ts'

/** Rows (responses, sessions and claims together) one computer may keep here. */
export const DEFAULT_MAX_ROWS = 300_000
/** All computers together may keep this many times that: what fits in 512 MB of memory. */
export const TOTAL_ROWS_FACTOR = 2
/** The same limits by size, for rows with long texts. Together they stay under Neon's free 0.5 GB. */
export const MAX_BYTES = 120_000_000
export const MAX_BYTES_TOTAL = 180_000_000

export interface Config {
  databaseUrl: string
  passwordHash: string
  sessionSecret: string
  port: number
  host: string
  maxRowsPerComputer: number
}

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]']

/** A database elsewhere is only reached encrypted, with its certificate checked. */
export function databaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('DATABASE_URL is not a Postgres address')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL is not a Postgres address')
  if (!LOCAL_HOSTS.includes(url.hostname) || url.searchParams.has('host')) url.searchParams.set('sslmode', 'verify-full')
  return url.toString()
}

const number = (value: string | undefined, fallback: number, name: string): number => {
  if (!value) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} is not a whole number`)
  return parsed
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const missing = ['DATABASE_URL', 'WEB_PASSWORD_HASH', 'SESSION_SECRET'].filter(name => !env[name]?.trim())
  if (missing.length > 0) throw new Error(`Missing settings: ${missing.join(', ')}`)
  const passwordHash = env.WEB_PASSWORD_HASH!.trim()
  if (!isPasswordHash(passwordHash)) throw new Error('WEB_PASSWORD_HASH is not a hash made by the setup script')
  const sessionSecret = env.SESSION_SECRET!.trim()
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET is shorter than 32 characters')
  return {
    databaseUrl: databaseUrl(env.DATABASE_URL!.trim()),
    passwordHash,
    sessionSecret,
    port: number(env.PORT, 8080, 'PORT'),
    host: env.HOST || '0.0.0.0',
    maxRowsPerComputer: number(env.MAX_ROWS_PER_COMPUTER, DEFAULT_MAX_ROWS, 'MAX_ROWS_PER_COMPUTER'),
  }
}
