import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { hookReadiness, patternCatalog } from '@/lib/approvals/hook'
import { latestRecords, numbersFor, updateRecords } from '@/lib/approvals/records'
import { approvalsPath, BrokenApprovalsError, changeApprovals, readApprovals, resetApprovals } from '@/lib/approvals/settings'
import { EFFECTS, KINDS, type ApprovalSettings } from '@/lib/approvals/types'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { InvalidRuleError } from '@/lib/off-switch/rules'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync as requireSignedInAdmin } from '@/lib/sync/access'

const kind = z.enum(KINDS)
const effect = z.enum(EFFECTS)
const changeSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('effect'), kind, effect }),
  z.strictObject({ action: z.literal('all'), effect }),
  z.strictObject({ action: z.literal('pattern'), kind, pattern: z.string().max(60), on: z.boolean() }),
  z.strictObject({ action: z.literal('add'), kind: kind.nullable(), type: z.enum(['tool', 'command']), value: z.string().max(1000), effect: effect.optional() }),
  z.strictObject({ action: z.literal('ownEffect'), id: z.string().max(40), effect }),
  z.strictObject({ action: z.literal('remove'), id: z.string().max(40) }),
  z.strictObject({ action: z.literal('reset') }),
])

/** GET /api/approvals: the rules, whether the hook applies them, the numbers and the latest matches. */
export async function GET(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'viewer')
  if ('denied' in access) return access.denied
  try {
    await updateRecords()
    let settings: ApprovalSettings | null = null
    try {
      settings = readApprovals()
    } catch (err) {
      if (!(err instanceof BrokenApprovalsError)) throw err
    }
    return NextResponse.json({
      hook: hookReadiness(),
      settings,
      path: approvalsPath(),
      patterns: patternCatalog(),
      numbers: [numbersFor(7), numbersFor(30)],
      records: latestRecords(),
    })
  } catch (err) {
    logger.error({ err }, 'GET /api/approvals error')
    return NextResponse.json({ error: 'Failed to read the approvals' }, { status: 500 })
  }
}

/** POST /api/approvals: one change to the rules. Signed-in admins only. */
export async function POST(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'admin')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Not a valid request' }, { status: 400 })
    const change = parsed.data
    if (change.action === 'reset') resetApprovals()
    else changeApprovals(change, patternCatalog())
    logAuditEvent({
      action: 'approvals_change', detail: change,
      actor: access.user.username, actor_id: access.user.id, workspace_id: access.user.workspace_id,
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof InvalidRuleError) return NextResponse.json({ error: err.message }, { status: 400 })
    if (err instanceof BrokenApprovalsError) return NextResponse.json({ error: err.message }, { status: 409 })
    logger.error({ err }, 'POST /api/approvals error')
    return NextResponse.json({ error: 'Failed to change the approvals' }, { status: 500 })
  }
}
