import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

/** Check who asks, then answer. A change takes an operator and counts against the limit. */
export async function answer(request: NextRequest, work: () => NextResponse | Promise<NextResponse>): Promise<NextResponse> {
  const change = request.method !== 'GET'
  const auth = requireRole(request, change ? 'operator' : 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { pathname } = new URL(request.url)
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', pathname)
  if (isolationDenied) return isolationDenied
  const limited = change ? mutationLimiter(request) : null
  if (limited) return limited
  try {
    return await work()
  } catch (err) {
    logger.error({ err }, `${request.method} ${pathname} error`)
    return NextResponse.json({ error: 'Failed to read what the projects need' }, { status: 500 })
  }
}

/** A row's number from the address, or null. */
export const idFrom = (raw: string): number | null => (/^\d{1,9}$/.test(raw) ? Number(raw) : null)
export const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 })
