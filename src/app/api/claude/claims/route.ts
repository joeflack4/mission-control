import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { checkOpenClaims, listClaims, setClaimDismissed, syncClaims } from '@/lib/claims'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

const PERIODS = ['1', '7', '30', '0']

/**
 * GET /api/claude/claims — what Claude Code sessions said they finished, and what checking found.
 * Reads local transcripts only; nothing is contacted.
 *
 * Query params:
 *   days=1|7|30|0  how far back (default 7, 0 = all)
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const pathname = new URL(request.url).pathname
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', pathname)
  if (isolationDenied) return isolationDenied

  const days = new URL(request.url).searchParams.get('days') ?? '7'
  if (!PERIODS.includes(days)) return NextResponse.json({ error: 'days must be 1, 7, 30 or 0' }, { status: 400 })

  try {
    await syncClaims()
    const { claims, summary } = listClaims(days === '0' ? 0 : Date.now() - Number(days) * 86_400_000)
    return NextResponse.json({
      summary,
      claims: claims.map(c => ({
        id: c.id,
        sessionId: c.session_id,
        project: c.cwd ? c.cwd.split(/[/\\]/).filter(Boolean).pop() ?? null : null,
        kind: c.kind,
        target: JSON.parse(c.target),
        sentence: c.sentence,
        claimedAt: c.claimed_at,
        result: c.result,
        reason: c.reason,
        evidenceUrl: c.evidence_url,
        checkedAt: c.checked_at,
        dismissed: c.dismissed === 1,
      })),
    })
  } catch (err) {
    logger.error({ err }, 'GET /api/claude/claims error')
    return NextResponse.json({ error: 'Failed to read claims' }, { status: 500 })
  }
}

/**
 * POST /api/claude/claims
 *   { action: 'check' }                       check unsettled claims (contacts GitHub and named pages)
 *   { action: 'dismiss', id, dismissed }      mark a sentence as not a claim, or undo that
 */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied
  // An agent must not be able to mark its own claims as "not a claim".
  if (auth.user.agent_name) return NextResponse.json({ error: 'Agents cannot change claims' }, { status: 403 })
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const body = await request.json().catch(() => null)
    if (body?.action === 'check') {
      return NextResponse.json({ checked: await checkOpenClaims() })
    }
    if (body?.action === 'dismiss' && typeof body.id === 'string' && typeof body.dismissed === 'boolean') {
      return setClaimDismissed(body.id, body.dismissed)
        ? NextResponse.json({ ok: true })
        : NextResponse.json({ error: 'No such claim' }, { status: 404 })
    }
    return NextResponse.json({ error: 'action must be check or dismiss' }, { status: 400 })
  } catch (err) {
    logger.error({ err }, 'POST /api/claude/claims error')
    return NextResponse.json({ error: 'Failed to check claims' }, { status: 500 })
  }
}
