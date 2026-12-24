import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { readProjectNeeds } from '@/lib/project-needs'
import { mutationLimiter } from '@/lib/rate-limit'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

async function answer(request: NextRequest, role: 'viewer' | 'operator', issues: 'now' | 'background') {
  const auth = requireRole(request, role)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied
  const limited = issues === 'now' ? mutationLimiter(request) : null
  if (limited) return limited

  try {
    const report = await readProjectNeeds(issues)
    return NextResponse.json(report ? { installed: true, report } : { installed: false })
  } catch (err) {
    logger.error({ err }, `${request.method} /api/claude/projects error`)
    return NextResponse.json({ error: 'Failed to read what the projects need' }, { status: 500 })
  }
}

/** GET /api/claude/projects — what each project needs, its issues in two sets, and the agents running now. */
export const GET = (request: NextRequest) => answer(request, 'viewer', 'background')

/** POST /api/claude/projects — the same, after asking GitHub for the issues again. */
export const POST = (request: NextRequest) => answer(request, 'operator', 'now')
