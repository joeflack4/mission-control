import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { scanClaudeHierarchy } from '@/lib/claude-hierarchy'
import { logger } from '@/lib/logger'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

/**
 * GET /api/claude/hierarchy — machine -> sessions -> sub-agents -> nested sub-agents
 * read from local Claude Code transcripts (read-only).
 *
 * Query params:
 *   days=N  only include transcripts modified in the last N days (default 14, 0 = all)
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied

  try {
    const days = Number.parseFloat(new URL(request.url).searchParams.get('days') ?? '14')
    const windowMs = Number.isFinite(days) && days > 0 ? days * 86_400_000 : 0
    const result = await scanClaudeHierarchy({ windowMs })
    return NextResponse.json(result)
  } catch (err) {
    logger.error({ err }, 'GET /api/claude/hierarchy error')
    return NextResponse.json({ error: 'Failed to scan Claude hierarchy' }, { status: 500 })
  }
}
