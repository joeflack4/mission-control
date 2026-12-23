/**
 * The sign-in cookie: when it ends, a random part, and a signature. Nothing is kept on the
 * server, so it works after a restart. Changing SESSION_SECRET (or the password) ends
 * every session.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const COOKIE = '__Host-mc_web'
export const SESSION_SECONDS = 30 * 24 * 60 * 60

export interface SessionKeys {
  sessionSecret: string
  passwordHash: string
}

const sign = (payload: string, keys: SessionKeys) =>
  createHmac('sha256', keys.sessionSecret).update(`${keys.passwordHash}|${payload}`).digest('base64url')

export function makeSession(keys: SessionKeys, now: number): string {
  const payload = `${Math.floor(now / 1000) + SESSION_SECONDS}.${randomBytes(12).toString('base64url')}`
  return `${payload}.${sign(payload, keys)}`
}

export function validSession(value: string, keys: SessionKeys, now: number): boolean {
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/.exec(value)
  if (!match) return false
  const [, expires, nonce, signature] = match
  return timingSafeEqual(Buffer.from(signature), Buffer.from(sign(`${expires}.${nonce}`, keys))) && Number(expires) * 1000 > now
}

export function readCookie(header: string | undefined): string {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim()
  }
  return ''
}

const ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict'
export const sessionCookie = (value: string) => `${COOKIE}=${value}; ${ATTRIBUTES}; Max-Age=${SESSION_SECONDS}`
export const endedCookie = () => `${COOKIE}=; ${ATTRIBUTES}; Max-Age=0`
