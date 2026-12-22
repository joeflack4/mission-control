import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync } from '@/lib/sync/access'
import { addComputer, cancelKey, listComputers, receiveEnabled, replaceKey } from '@/lib/sync/receive'

const changeSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('add'),
    name: z.string().trim().min(1).max(60).refine(v => !/[\u0000-\u001f\u007f]/.test(v)),
  }),
  z.strictObject({ action: z.literal('new_key'), id: z.number().int().positive() }),
  z.strictObject({ action: z.literal('cancel'), id: z.number().int().positive() }),
])

/** GET /api/sync/computers — on a receiving copy, each computer and its totals. */
export async function GET(request: NextRequest) {
  const access = requireSync(request, 'viewer')
  if ('denied' in access) return access.denied
  try {
    if (!receiveEnabled()) return NextResponse.json({ receiving: false })
    return NextResponse.json({ receiving: true, ...listComputers() })
  } catch (err) {
    logger.error({ err }, 'GET /api/sync/computers error')
    return NextResponse.json({ error: 'Failed to list computers' }, { status: 500 })
  }
}

/**
 * POST /api/sync/computers
 *   { action: 'add', name }      add a computer; the answer holds its key, this once
 *   { action: 'new_key', id }    replace a computer's key, keeping what it sent
 *   { action: 'cancel', id }     cancel a computer's key
 */
export async function POST(request: NextRequest) {
  const access = requireSync(request, 'admin')
  if ('denied' in access) return access.denied
  if (!receiveEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ error: 'Send action add with a name (1-60 characters), or new_key or cancel with an id' }, { status: 400 })
    }
    const change = parsed.data
    const audit = (action: string, id: number) => logAuditEvent({
      action, actor: access.user.username, actor_id: access.user.id,
      target_type: 'sync_computer', target_id: id, workspace_id: access.user.workspace_id,
    })
    const noStore = { headers: { 'cache-control': 'no-store' } }

    if (change.action === 'add') {
      const added = addComputer(change.name)
      if (!added) return NextResponse.json({ error: 'A computer with this name is already listed' }, { status: 409 })
      audit('sync_computer_added', added.id)
      return NextResponse.json({ id: added.id, key: added.key }, noStore)
    }
    if (change.action === 'new_key') {
      const key = replaceKey(change.id)
      if (!key) return NextResponse.json({ error: 'No such computer' }, { status: 404 })
      audit('sync_computer_key_replaced', change.id)
      return NextResponse.json({ id: change.id, key }, noStore)
    }
    if (!cancelKey(change.id)) return NextResponse.json({ error: 'No key to cancel' }, { status: 404 })
    audit('sync_computer_key_cancelled', change.id)
    return NextResponse.json({ ok: true })
  } catch (err) {
    logger.error({ err }, 'POST /api/sync/computers error')
    return NextResponse.json({ error: 'Failed to change computers' }, { status: 500 })
  }
}
