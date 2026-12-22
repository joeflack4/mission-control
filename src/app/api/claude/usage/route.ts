import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { scanClaudeResponses } from '@/lib/claude-sessions'
import { assignSkillColors, loadSkillNames } from '@/lib/claude-skill-names'
import {
  RUN_MODES, summarizeClaudeUsage, topSkills, USAGE_PERIODS, type RunMode, type UsagePeriod,
} from '@/lib/claude-usage-report'
import { logger } from '@/lib/logger'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

/**
 * GET /api/claude/usage — Claude Code cost by day, model, project, session and skill
 *
 * Query params:
 *   days=1|7|30|0  — calendar days up to today in the server's time zone (default 30, 0 = all)
 *   runs=whole|label  — whether a scheduled run counts wholly toward one skill (default whole)
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied

  const query = new URL(request.url).searchParams
  const param = query.get('days') ?? '30'
  const days = USAGE_PERIODS.find(period => String(period) === param) as UsagePeriod | undefined
  if (days === undefined) {
    return NextResponse.json({ error: 'days must be 1, 7, 30 or 0' }, { status: 400 })
  }

  const runsParam = query.get('runs') ?? 'whole'
  const runs = RUN_MODES.find(mode => mode === runsParam) as RunMode | undefined
  if (runs === undefined) {
    return NextResponse.json({ error: 'runs must be whole or label' }, { status: 400 })
  }

  try {
    const responses = await scanClaudeResponses()
    const names = loadSkillNames()
    const slots = assignSkillColors(topSkills(responses, names))
    return NextResponse.json(summarizeClaudeUsage(responses, days, new Date(), { names, runs, slots }))
  } catch (error) {
    logger.error({ err: error }, 'GET /api/claude/usage error')
    return NextResponse.json({ error: 'Failed to fetch Claude usage' }, { status: 500 })
  }
}
