import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { hookStatus } from '@/lib/off-switch/install'
import { activeRules, addRule, BrokenRulesError, InvalidRuleError, recentRefusals, removeRule, resetRules, RULE_KINDS, type Rule } from '@/lib/off-switch/rules'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync as requireSignedInAdmin } from '@/lib/sync/access'

const changeSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('stop'),
    kind: z.enum(RULE_KINDS),
    value: z.string().max(1000).nullable().optional(),
    reason: z.string().max(200).optional(),
    until: z.number().int().positive().nullable().optional(),
  }),
  z.strictObject({ action: z.literal('resume'), id: z.string().max(40) }),
  z.strictObject({ action: z.literal('reset') }),
])

/** GET /api/off-switch — whether the hook is installed, what is stopped, and recent refusals. */
export async function GET(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'viewer')
  if ('denied' in access) return access.denied
  try {
    let rules: Rule[] = []
    let broken = false
    try {
      rules = activeRules()
    } catch (err) {
      if (!(err instanceof BrokenRulesError)) throw err
      broken = true
    }
    return NextResponse.json({ hook: hookStatus(), rules, broken, refusals: recentRefusals() })
  } catch (err) {
    logger.error({ err }, 'GET /api/off-switch error')
    return NextResponse.json({ error: 'Failed to read the off switch' }, { status: 500 })
  }
}

/**
 * POST /api/off-switch — signed-in admins only.
 *   { action: 'stop', kind, value?, reason?, until? }   add a rule
 *   { action: 'resume', id }                            remove one
 *   { action: 'reset' }                                 replace a broken rules file with an empty one
 */
export async function POST(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'admin')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  const audit = (action: string, detail: object) => logAuditEvent({
    action, detail, actor: access.user.username, actor_id: access.user.id, workspace_id: access.user.workspace_id,
  })

  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Not a valid request' }, { status: 400 })

    if (parsed.data.action === 'stop') {
      const { action: _, ...input } = parsed.data
      const rule = addRule(input, access.user.username)
      audit('off_switch_stop', { rule: rule.id, kind: rule.kind, value: rule.value, reason: rule.reason, until: rule.until })
      return NextResponse.json({ rule })
    }
    if (parsed.data.action === 'resume') {
      const rule = removeRule(parsed.data.id)
      if (!rule) return NextResponse.json({ error: 'No such rule' }, { status: 404 })
      audit('off_switch_resume', { rule: rule.id, kind: rule.kind, value: rule.value })
      return NextResponse.json({ ok: true })
    }
    resetRules()
    audit('off_switch_reset', {})
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof InvalidRuleError) return NextResponse.json({ error: err.message }, { status: 400 })
    if (err instanceof BrokenRulesError) return NextResponse.json({ error: err.message }, { status: 409 })
    logger.error({ err }, 'POST /api/off-switch error')
    return NextResponse.json({ error: 'Failed to change the off switch' }, { status: 500 })
  }
}
