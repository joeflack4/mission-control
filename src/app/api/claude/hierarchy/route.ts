import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { scanClaudeHierarchy } from '@/lib/claude-hierarchy'
import { config } from '@/lib/config'
import { logger } from '@/lib/logger'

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

  try {
    const days = Number.parseFloat(new URL(request.url).searchParams.get('days') ?? '14')
    const windowMs = Number.isFinite(days) && days > 0 ? days * 86_400_000 : 0
    const result = await scanClaudeHierarchy({ claudeHome: config.claudeHome, windowMs })
    return NextResponse.json(result)
  } catch (err) {
    logger.error({ err }, 'GET /api/claude/hierarchy error')
    return NextResponse.json({ error: 'Failed to scan Claude hierarchy' }, { status: 500 })
  }
}
