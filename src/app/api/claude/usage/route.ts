import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { scanClaudeResponses } from '@/lib/claude-sessions'
import { summarizeClaudeUsage, USAGE_PERIODS, type UsagePeriod } from '@/lib/claude-usage-report'
import { logger } from '@/lib/logger'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

/**
 * GET /api/claude/usage — Claude Code cost by day, model, project and session
 *
 * Query params:
 *   days=1|7|30|0  — calendar days up to today in the server's time zone (default 30, 0 = all)
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied

  const param = new URL(request.url).searchParams.get('days') ?? '30'
  const days = USAGE_PERIODS.find(period => String(period) === param) as UsagePeriod | undefined
  if (days === undefined) {
    return NextResponse.json({ error: 'days must be 1, 7, 30 or 0' }, { status: 400 })
  }

  try {
    return NextResponse.json(summarizeClaudeUsage(await scanClaudeResponses(), days))
  } catch (error) {
    logger.error({ err: error }, 'GET /api/claude/usage error')
    return NextResponse.json({ error: 'Failed to fetch Claude usage' }, { status: 500 })
  }
}
