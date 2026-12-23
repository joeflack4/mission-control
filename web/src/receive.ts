/**
 * POST /api/sync/updates: the same path and rules as the main app's receiving copy, so a
 * dashboard can send to either. Takes a computer key and nothing else.
 */

import { createHmac } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MAX_BODY_BYTES, SYNC_VERSION, VERSION_ERROR, isOtherVersion, updateSchema } from '@/lib/sync/schema'
import { clientAddress, readBody, sendJson } from './http.ts'
import { addressGroup, rateLimiter } from './limits.ts'
import { StorageFull, type Store } from './store.ts'

export function createReceiver(store: Store, secret: string, now: () => number) {
  const computerAllowed = rateLimiter(120, 60_000, now)
  /** Only refused requests count, so that a wrong key can't slow the right ones down. */
  const refusedAllowed = rateLimiter(20, 60_000, now)
  const addressName = (req: IncomingMessage) => createHmac('sha256', secret).update(addressGroup(clientAddress(req))).digest('base64url')

  return async function receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A body far over the limit isn't worth draining.
    if (Number(req.headers['content-length']) > 2 * MAX_BODY_BYTES) res.setHeader('connection', 'close')

    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    const computer = bearer ? await store.computerForKey(bearer) : null
    if (!computer) {
      if (!refusedAllowed(addressName(req))) return sendJson(res, 429, { error: 'Too many requests' })
      return sendJson(res, 401, { error: 'A computer key is required' })
    }
    if (!computerAllowed(String(computer.id))) return sendJson(res, 429, { error: 'Too many requests' })

    const text = await readBody(req, MAX_BODY_BYTES)
    if (text === null) return sendJson(res, 413, { error: 'The body is over 4 MB' })
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return sendJson(res, 400, { error: 'The body is not JSON' })
    }
    if (isOtherVersion(body)) return sendJson(res, 400, VERSION_ERROR)
    const parsed = updateSchema.safeParse(body)
    if (!parsed.success) {
      // Say where, never what was sent. An unlisted field's name is the caller's text too.
      return sendJson(res, 400, { error: 'The update was refused', field: parsed.error.issues[0].path.join('.') })
    }

    try {
      if (await store.storeUpdate(computer, parsed.data) === 'refused') {
        return sendJson(res, 401, { error: 'A computer key is required' })
      }
    } catch (error) {
      if (!(error instanceof StorageFull)) throw error
      return sendJson(res, 507, {
        error: `${error.who === 'app' ? 'The web app' : 'This computer'} has reached its storage limit of ${error.limit}. Nothing from this update was stored.`,
        code: 'storage_full',
      })
    }
    const { responses, sessions, claims } = parsed.data
    return sendJson(res, 200, {
      ok: true,
      version: SYNC_VERSION,
      received: { responses: responses.length, sessions: sessions.length, claims: claims.length },
    })
  }
}
