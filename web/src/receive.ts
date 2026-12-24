/**
 * The routes computers send to. Each takes a computer key and nothing else.
 * POST /api/sync/updates: the same path and rules as the main app's receiving copy, so a
 * dashboard can send to either.
 * POST /api/ingest and /api/heartbeat: what the skill-costs collector sends (collector.ts).
 */

import { createHmac } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MAX_BODY_BYTES, SYNC_VERSION, VERSION_ERROR, isOtherVersion, updateSchema, type Update } from '@/lib/sync/schema'
import type { z } from 'zod'
import { computerKeyOf, heartbeatSchema, ingestSchema, toUpdate } from './collector.ts'
import { clientAddress, readBody, sendJson } from './http.ts'
import { addressGroup, rateLimiter } from './limits.ts'
import { StorageFull, type Computer, type Store, type StoreOptions } from './store.ts'

export function createReceiver(store: Store, secret: string, now: () => number) {
  const computerAllowed = rateLimiter(120, 60_000, now)
  /** Only refused requests count, so that a wrong key can't slow the right ones down. */
  const refusedAllowed = rateLimiter(20, 60_000, now)
  const addressName = (req: IncomingMessage) => createHmac('sha256', secret).update(addressGroup(clientAddress(req))).digest('base64url')

  /** The sender and its body, or null when an answer has already been given. */
  async function accept(
    req: IncomingMessage, res: ServerResponse, keyOf: (token: string) => string | null,
  ): Promise<{ computer: Computer; body: unknown } | null> {
    // A body far over the limit isn't worth draining.
    if (Number(req.headers['content-length']) > 2 * MAX_BODY_BYTES) res.setHeader('connection', 'close')

    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    const key = bearer ? keyOf(bearer) : null
    const computer = key ? await store.computerForKey(key) : null
    if (!computer) {
      if (!refusedAllowed(addressName(req))) sendJson(res, 429, { error: 'Too many requests' })
      else sendJson(res, 401, { error: 'A computer key is required' })
      return null
    }
    if (!computerAllowed(String(computer.id))) {
      sendJson(res, 429, { error: 'Too many requests' })
      return null
    }

    const text = await readBody(req, MAX_BODY_BYTES)
    if (text === null) {
      sendJson(res, 413, { error: 'The body is over 4 MB' })
      return null
    }
    try {
      return { computer, body: JSON.parse(text) as unknown }
    } catch {
      sendJson(res, 400, { error: 'The body is not JSON' })
      return null
    }
  }

  // Say where, never what was sent. An unlisted field's name is the caller's text too.
  const refuse = (res: ServerResponse, error: z.ZodError) =>
    sendJson(res, 400, { error: 'The update was refused', field: error.issues[0].path.join('.') })

  /** False when an answer has already been given. */
  async function save(res: ServerResponse, computer: Computer, update: Update, options?: StoreOptions): Promise<boolean> {
    try {
      if (await store.storeUpdate(computer, update, options) !== 'refused') return true
      sendJson(res, 401, { error: 'A computer key is required' })
    } catch (error) {
      if (!(error instanceof StorageFull)) throw error
      sendJson(res, 507, {
        error: `${error.who === 'app' ? 'The web app' : 'This computer'} has reached its storage limit of ${error.limit}. Nothing from this update was stored.`,
        code: 'storage_full',
      })
    }
    return false
  }

  async function updates(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sent = await accept(req, res, token => token)
    if (!sent) return
    if (isOtherVersion(sent.body)) return sendJson(res, 400, VERSION_ERROR)
    const parsed = updateSchema.safeParse(sent.body)
    if (!parsed.success) return refuse(res, parsed.error)
    if (!await save(res, sent.computer, parsed.data)) return
    const { responses, sessions, claims } = parsed.data
    return sendJson(res, 200, {
      ok: true,
      version: SYNC_VERSION,
      received: { responses: responses.length, sessions: sessions.length, claims: claims.length },
    })
  }

  async function ingest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sent = await accept(req, res, computerKeyOf)
    if (!sent) return
    const parsed = ingestSchema.safeParse(sent.body)
    if (!parsed.success) return refuse(res, parsed.error)
    // As in skill-costs, a copy of a reply in a forked session doesn't move it there.
    if (!await save(res, sent.computer, toUpdate(parsed.data), { keepSession: true })) return
    return sendJson(res, 200, { sessions: parsed.data.sessions.length, requests: parsed.data.requests.length })
  }

  /** The collector's sign of life when it has nothing new. */
  async function heartbeat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sent = await accept(req, res, computerKeyOf)
    if (!sent) return
    const parsed = heartbeatSchema.safeParse(sent.body)
    if (!parsed.success) return refuse(res, parsed.error)
    if (!await save(res, sent.computer, { version: SYNC_VERSION, sessions: [], responses: [], claims: [] })) return
    return sendJson(res, 200, {})
  }

  return { updates, ingest, heartbeat }
}
