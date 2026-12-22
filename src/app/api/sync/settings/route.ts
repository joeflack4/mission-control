import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync } from '@/lib/sync/access'
import { KEY_PATTERN } from '@/lib/sync/receive'
import { loadSecrets } from '@/lib/sync/secrets'
import { syncRunning } from '@/lib/sync/send'
import { changeSettings, parseAddress, readAddress, readInterval, readLastSync } from '@/lib/sync/settings'

/** Header values: no spaces or quotes. */
const token = z.string().regex(/^[A-Za-z0-9._~+/=-]{1,200}$/)

const changeSchema = z.strictObject({
  address: z.string().max(300).optional(),
  key: z.string().regex(KEY_PATTERN).optional(),
  intervalMinutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(60)]).optional(),
  serviceToken: z.strictObject({ clientId: token, clientSecret: token }).nullable().optional(),
})

function current() {
  const secrets = loadSecrets()
  return {
    address: readAddress(),
    intervalMinutes: readInterval(),
    // Only whether they are set. The values never leave the server.
    keySet: Boolean(secrets.key),
    serviceTokenSet: Boolean(secrets.clientId && secrets.clientSecret),
    running: syncRunning(),
    ...readLastSync(),
  }
}

/** GET /api/sync/settings — this copy's connection to another copy, and the last result. */
export async function GET(request: NextRequest) {
  const access = requireSync(request, 'admin')
  if ('denied' in access) return access.denied
  try {
    return NextResponse.json(current())
  } catch (err) {
    logger.error({ err }, 'GET /api/sync/settings error')
    return NextResponse.json({ error: 'Failed to read sync settings' }, { status: 500 })
  }
}

/**
 * PUT /api/sync/settings { address?, key?, intervalMinutes?, serviceToken? }
 * A new address drops the stored key and service token unless new ones come with it.
 */
export async function PUT(request: NextRequest) {
  const access = requireSync(request, 'admin')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ error: 'Not a valid setting', field: parsed.error.issues[0].path.join('.') }, { status: 400 })
    }
    const { address, key, intervalMinutes, serviceToken } = parsed.data
    let origin: string | undefined
    if (address !== undefined) {
      const acceptable = address.trim() === '' ? '' : parseAddress(address)
      if (acceptable === null) {
        return NextResponse.json({ error: 'The address must start with https:// and have nothing after the host', field: 'address' }, { status: 400 })
      }
      origin = acceptable
    }
    const { addressChanged } = changeSettings({ address: origin, key, interval: intervalMinutes, serviceToken })
    if (addressChanged) {
      logAuditEvent({
        action: 'sync_address_changed', actor: access.user.username, actor_id: access.user.id,
        detail: { address: origin }, workspace_id: access.user.workspace_id,
      })
    }
    return NextResponse.json(current())
  } catch (err) {
    logger.error({ err }, 'PUT /api/sync/settings error')
    return NextResponse.json({ error: 'Failed to change sync settings' }, { status: 500 })
  }
}
