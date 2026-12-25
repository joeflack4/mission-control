import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { addGroup, deleteGroup, GroupError, moveGroup, readGroups, renameGroup, sortSession } from '@/lib/agent-groups'
import { requireRole, type User } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { denyKeys } from '@/lib/signed-in'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

const id = z.number().int().positive()
const changeSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), name: z.string().max(200) }),
  z.strictObject({ action: z.literal('rename'), id, name: z.string().max(200) }),
  z.strictObject({ action: z.literal('move'), id, direction: z.enum(['up', 'down']) }),
  z.strictObject({ action: z.literal('delete'), id }),
  z.strictObject({ action: z.literal('sort'), sessionId: z.string().regex(/^[\w-]{1,100}$/), groupId: id.nullable() }),
])

function apply(change: z.infer<typeof changeSchema>): void {
  switch (change.action) {
    case 'add': return addGroup(change.name)
    case 'rename': return renameGroup(change.id, change.name)
    case 'move': return moveGroup(change.id, change.direction)
    case 'delete': return deleteGroup(change.id)
    case 'sort': return sortSession(change.sessionId, change.groupId)
  }
}

function access(request: NextRequest, role: 'viewer' | 'operator'): { user: User } | { denied: NextResponse } {
  const auth = requireRole(request, role)
  if ('error' in auth) return { denied: NextResponse.json({ error: auth.error }, { status: auth.status }) }
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  return isolationDenied ? { denied: isolationDenied } : { user: auth.user }
}

/** GET /api/claude/groups — the Agent Tree's groups, in order, and which session is in which. */
export async function GET(request: NextRequest) {
  const who = access(request, 'viewer')
  if ('denied' in who) return who.denied
  try {
    return NextResponse.json(readGroups())
  } catch (err) {
    logger.error({ err }, 'GET /api/claude/groups error')
    return NextResponse.json({ error: 'Failed to read the groups' }, { status: 500 })
  }
}

/**
 * POST /api/claude/groups — a signed-in operator or admin, never a key.
 *   { action: 'add', name }   { action: 'rename', id, name }   { action: 'move', id, direction }
 *   { action: 'delete', id }  { action: 'sort', sessionId, groupId }   (groupId null: not sorted)
 * Answers with the groups as they are afterwards.
 */
export async function POST(request: NextRequest) {
  const who = access(request, 'operator')
  if ('denied' in who) return who.denied
  const keyDenied = denyKeys(who.user)
  if (keyDenied) return keyDenied
  const limited = mutationLimiter(request)
  if (limited) return limited
  try {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Not a valid request' }, { status: 400 })
    apply(parsed.data)
    return NextResponse.json(readGroups())
  } catch (err) {
    if (err instanceof GroupError) return NextResponse.json({ error: err.message }, { status: err.status })
    logger.error({ err }, 'POST /api/claude/groups error')
    return NextResponse.json({ error: 'Failed to change the groups' }, { status: 500 })
  }
}
