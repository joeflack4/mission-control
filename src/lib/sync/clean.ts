/**
 * How a value is cleaned before it is kept. The dashboard's sender applies this before
 * sending, and the web app to what the skill-costs collector sends, so the two agree.
 * Not in schema.ts, which the browser loads too.
 */

import { createHash } from 'node:crypto'
import { redactSecrets } from '@/lib/secret-scanner'
import { MAX_NAME, commandName, hasPath } from './schema'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const hashed = (raw: string) => `h-${createHash('sha256').update(raw.split(/[/\\]/).pop() ?? '').digest('hex').slice(0, 32)}`

/** A session ID is a transcript's file name. Claude Code's are UUIDs; anything else is hashed. */
export const sessionIdOf = (raw: string) => (UUID.test(raw) ? raw : hashed(raw))

/** Cutting a text can split a character in two; a database may refuse the half, so it is replaced. */
export const oneLine = (value: string, max: number) =>
  redactSecrets(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max).replace(/\p{Surrogate}/gu, '\ufffd').trim()

/** A model or task name, or null when it is empty or looks like a path or an address. */
export function nameOf(value: string | null | undefined): string | null {
  return value ? plain(oneLine(value, MAX_NAME)) : null
}

/** The same for a skill, which can be written as a command: '/tidy'. */
export function skillNameOf(value: string | null | undefined): string | null {
  return value ? plain(commandName(oneLine(value, MAX_NAME))) : null
}

const plain = (name: string): string | null =>
  !name || hasPath(name) || name.startsWith('/') || name.startsWith('~') || name.includes('\\') || name.includes('://') ? null : name

/** A time in epoch ms, never in the future: a wrong clock must not get everything refused. */
export const timeOf = (ms: number) => Math.min(Math.max(Math.floor(ms) || 0, 0), Date.now())
export const whole = (value: number) => Math.min(Math.max(Math.floor(value) || 0, 0), 10_000_000_000)
