/** Small helpers for requests and answers. */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** Sent with every answer, errors included. No script at all is allowed to run. */
export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  // Not "no-referrer": that makes browsers send "Origin: null" with forms.
  'referrer-policy': 'same-origin',
  'x-robots-tag': 'noindex, nofollow',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store',
}

export function send(res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), ...headers })
  res.end(res.req.method === 'HEAD' ? undefined : body)
}

export const sendHtml = (res: ServerResponse, status: number, body: string, headers?: Record<string, string>) =>
  send(res, status, 'text/html; charset=utf-8', body, headers)

export const sendJson = (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) =>
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), headers)

export const redirect = (res: ServerResponse, location: string, headers: Record<string, string> = {}) =>
  send(res, 303, 'text/plain; charset=utf-8', '', { location, ...headers })

/**
 * The body as text, or null when it is over the limit. A body a little over it is still
 * taken in and thrown away, so that the sender gets the answer instead of a broken pipe.
 */
export async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const drain = Math.max(2 * limit, 64 * 1024)
  if (Number(req.headers['content-length']) > drain) return null
  const chunks: Buffer[] = []
  let total = 0
  // Not `for await`: leaving that early would cut the connection before the answer is sent.
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      total += chunk.length
      if (total <= limit) chunks.push(chunk)
      else if (total > drain) {
        req.off('data', onData)
        req.resume()
        resolve(null)
      }
    }
    req.on('data', onData)
    req.once('end', () => resolve(total > limit ? null : Buffer.concat(chunks).toString('utf8')))
    req.once('error', reject)
    req.once('aborted', () => reject(new Error('aborted')))
  })
}

/**
 * The caller's address. Cloud Run puts the real one last in X-Forwarded-For; anything
 * before it can be made up by the caller.
 */
export function clientAddress(req: IncomingMessage): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
  return forwarded.split(',').pop()!.trim() || req.socket.remoteAddress || 'unknown'
}

/** A browser sends Origin with every form post. Refusing other sites stops forged requests. */
export function sameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers
  if (!origin || !host) return false
  try {
    const url = new URL(origin)
    const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
    return url.host === host && (url.protocol === 'https:' || (url.protocol === 'http:' && local))
  } catch {
    return false
  }
}
