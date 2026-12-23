import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { createKeyedRateLimiter, extractClientIp } from '@/lib/rate-limit'
import { computerForKey, receiveEnabled, storeUpdate } from '@/lib/sync/receive'
import { MAX_BODY_BYTES, SYNC_VERSION, VERSION_ERROR, isOtherVersion, updateSchema } from '@/lib/sync/schema'

const computerLimiter = createKeyedRateLimiter({ windowMs: 60_000, maxRequests: 120, critical: true })
/** Only refused requests count, so that a wrong key can't slow the right ones down. */
const refusedLimiter = createKeyedRateLimiter({ windowMs: 60_000, maxRequests: 20, critical: true })

/** The body as text, or null when it is over the limit. */
async function readBody(request: NextRequest): Promise<string | null> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return null
  if (!request.body) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = request.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * POST /api/sync/updates — a computer sends its usage, sessions and claim results.
 * Takes a computer key and nothing else: no session cookie and no API key.
 */
export async function POST(request: NextRequest) {
  if (!receiveEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    const bearer = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
    const computerId = bearer ? computerForKey(bearer) : null
    if (computerId === null) {
      return refusedLimiter(extractClientIp(request))
        ?? NextResponse.json({ error: 'A computer key is required' }, { status: 401 })
    }
    const limited = computerLimiter(String(computerId))
    if (limited) return limited

    const text = await readBody(request)
    if (text === null) return NextResponse.json({ error: 'The body is over 4 MB' }, { status: 413 })
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return NextResponse.json({ error: 'The body is not JSON' }, { status: 400 })
    }
    if (isOtherVersion(body)) return NextResponse.json(VERSION_ERROR, { status: 400 })
    const parsed = updateSchema.safeParse(body)
    if (!parsed.success) {
      // Say where, never what was sent.
      const issue = parsed.error.issues[0]
      return NextResponse.json({ error: 'The update was refused', field: issue.path.join('.') }, { status: 400 })
    }

    storeUpdate(computerId, parsed.data)
    const { responses, sessions, claims } = parsed.data
    return NextResponse.json({
      ok: true,
      version: SYNC_VERSION,
      received: { responses: responses.length, sessions: sessions.length, claims: claims.length },
    })
  } catch (err) {
    logger.error({ err }, 'POST /api/sync/updates error')
    return NextResponse.json({ error: 'Failed to store the update' }, { status: 500 })
  }
}
