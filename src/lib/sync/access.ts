/**
 * Who may use the sync pages' routes. Changing anything, or seeing what would be sent,
 * takes a signed-in admin: agent keys and the global API key are refused, so that an
 * agent can't point the sync somewhere else or make itself a key.
 */

import { NextRequest, NextResponse } from 'next/server'
import { requireRole, type User } from '@/lib/auth'
import { denyKeys } from '@/lib/signed-in'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

export function requireSync(request: NextRequest, role: 'viewer' | 'admin'): { user: User } | { denied: NextResponse } {
  const auth = requireRole(request, role)
  if ('error' in auth) return { denied: NextResponse.json({ error: auth.error }, { status: auth.status }) }
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return { denied: isolationDenied }
  const keyDenied = role === 'admin' ? denyKeys(auth.user) : null
  if (keyDenied) return { denied: keyDenied }
  return { user: auth.user }
}
