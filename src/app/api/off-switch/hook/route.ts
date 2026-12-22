import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { applyHook, previewHook, selfTestHook, SettingsError } from '@/lib/off-switch/install'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync as requireSignedInAdmin } from '@/lib/sync/access'

const changeSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['install', 'remove']), version: z.string().max(100) }),
  z.strictObject({ action: z.literal('test') }),
])

function failure(err: unknown, label: string) {
  if (err instanceof SettingsError) {
    return NextResponse.json({ error: err.message, reason: err.code }, { status: err.code === 'failed' ? 500 : 409 })
  }
  logger.error({ err }, label)
  return NextResponse.json({ error: 'Failed to change Claude Code settings', reason: 'failed' }, { status: 500 })
}

/** GET /api/off-switch/hook?action=install|remove — the change that would be made to settings.json. */
export async function GET(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'admin')
  if ('denied' in access) return access.denied
  const action = new URL(request.url).searchParams.get('action')
  if (action !== 'install' && action !== 'remove') {
    return NextResponse.json({ error: 'action must be install or remove' }, { status: 400 })
  }
  try {
    return NextResponse.json(previewHook(action))
  } catch (err) {
    return failure(err, 'GET /api/off-switch/hook error')
  }
}

/**
 * POST /api/off-switch/hook — signed-in admins only.
 *   { action: 'install' | 'remove', version }   apply the previewed change
 *   { action: 'test' }                          run the installed hook with a made-up call
 */
export async function POST(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'admin')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Not a valid request' }, { status: 400 })
    if (parsed.data.action === 'test') return NextResponse.json(selfTestHook())

    const { action, version } = parsed.data
    const result = applyHook(action, version)
    logAuditEvent({
      action: action === 'install' ? 'off_switch_hook_installed' : 'off_switch_hook_removed',
      actor: access.user.username, actor_id: access.user.id, detail: result, workspace_id: access.user.workspace_id,
    })
    return NextResponse.json(result)
  } catch (err) {
    return failure(err, 'POST /api/off-switch/hook error')
  }
}
