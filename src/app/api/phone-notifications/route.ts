import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { config } from '@/lib/config'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { changeSettings, NotificationsFileError, readSettings } from '@/lib/phone-notifications/file'
import { MAX_RESERVE } from '@/lib/phone-notifications/settings'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync as requireSignedInAdmin } from '@/lib/sync/access'

const changeSchema = z.strictObject({
  version: z.string().max(100),
  changes: z.strictObject({
    finished: z.boolean().optional(),
    waiting_on_you: z.boolean().optional(),
    reserve_for_voice: z.number().int().min(0).max(MAX_RESERVE).optional(),
    idle_reminder: z.boolean().optional(),
  }),
})

/** What the page shows: this computer's name, and the known values or what is wrong. */
function state() {
  const computer = config.machineName
  try {
    return { computer, ...readSettings() }
  } catch (err) {
    if (!(err instanceof NotificationsFileError)) throw err
    return { computer, problem: err.problem, key: err.key }
  }
}

/** GET /api/phone-notifications: the switches in the notifications file. Viewer or above. */
export async function GET(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'viewer')
  if ('denied' in access) return access.denied
  try {
    return NextResponse.json(state())
  } catch (err) {
    logger.error({ err }, 'GET /api/phone-notifications error')
    return NextResponse.json({ error: 'Failed to read the notification settings' }, { status: 500 })
  }
}

/** PUT /api/phone-notifications: change switches. Signed-in admins only. */
export async function PUT(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'admin')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Not a valid request' }, { status: 400 })
    const changed = changeSettings(parsed.data.changes, parsed.data.version)
    if (Object.keys(changed).length > 0) {
      logAuditEvent({
        action: 'phone_notifications_change', detail: { changed },
        actor: access.user.username, actor_id: access.user.id, workspace_id: access.user.workspace_id,
      })
    }
    return NextResponse.json(state())
  } catch (err) {
    if (err instanceof NotificationsFileError) {
      return NextResponse.json({ error: err.message, problem: err.problem, key: err.key }, { status: 409 })
    }
    logger.error({ err }, 'PUT /api/phone-notifications error')
    return NextResponse.json({ error: 'Failed to change the notification settings' }, { status: 500 })
  }
}
