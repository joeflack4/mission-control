import { NextRequest, NextResponse } from 'next/server'
import { requireRole, type User } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { requireAgentTaskAccess, requireWorkspaceId } from '@/lib/enforcement/workspace-scope'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { denyKeys } from '@/lib/signed-in'
import { denyAgents } from '@/lib/task-checks/access'
import { addCheck, checksAllowed, listChecks, removeCheck, runChecks } from '@/lib/task-checks'
import { MAX_CHECKS_PER_TASK } from '@/lib/task-checks/kinds'
import { newCheckSchema } from '@/lib/task-checks/schema'

type Params = { params: Promise<{ id: string }> }

const fail = (error: string, status: number) => NextResponse.json({ error }, { status })

/** The task in the caller's own workspace, which an agent may only reach if it's assigned to it. */
async function findTask(
  user: User,
  params: Params['params'],
): Promise<{ response: NextResponse } | { taskId: number; workspaceId: number }> {
  const scope = requireWorkspaceId(user)
  if (!('workspaceId' in scope)) return { response: scope.response }
  const taskId = Number((await params).id)
  const task = Number.isInteger(taskId)
    ? getDatabase().prepare('SELECT assigned_to FROM tasks WHERE id = ? AND workspace_id = ?').get(taskId, scope.workspaceId) as { assigned_to: string | null } | undefined
    : undefined
  if (!task) return { response: fail('Task not found', 404) }
  const denied = requireAgentTaskAccess(user, task.assigned_to)
  return denied ? { response: denied } : { taskId, workspaceId: scope.workspaceId }
}

/** GET /api/tasks/[id]/checks — the task's checks with their latest results. Contacts nothing. */
export async function GET(request: NextRequest, { params }: Params) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return fail(auth.error!, auth.status!)
  const task = await findTask(auth.user, params)
  if ('response' in task) return task.response
  return NextResponse.json({ checks: listChecks(task.taskId, task.workspaceId) })
}

/**
 * POST /api/tasks/[id]/checks
 *   { action: 'add', check }   add a check (a file check: signed-in admins only)
 *   { action: 'run' }          check all of them now (contacts GitHub and named pages)
 */
export async function POST(request: NextRequest, { params }: Params) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return fail(auth.error!, auth.status!)
  const agent = denyAgents(auth.user)
  if (agent) return agent
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const task = await findTask(auth.user, params)
    if ('response' in task) return task.response
    if (!checksAllowed(task.workspaceId)) return fail('Checks are not available in strict workspaces', 403)
    const body = await request.json().catch(() => null)

    if (body?.action === 'run') {
      await runChecks(task.taskId, task.workspaceId)
    } else if (body?.action === 'add') {
      const parsed = newCheckSchema.safeParse(body.check)
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? 'That is not a valid check', 400)
      if (parsed.data.kind === 'file_exists') {
        // Its result says whether a path exists on this computer.
        const denied = denyKeys(auth.user)
        if (denied) return denied
        if (auth.user.role !== 'admin') return fail('Only an admin can add a file check', 403)
      }
      const added = addCheck(task.taskId, task.workspaceId, parsed.data, { name: auth.user.username, id: auth.user.id })
      if (added === null) return fail(`A task can have at most ${MAX_CHECKS_PER_TASK} checks`, 400)
    } else {
      return fail('action must be add or run', 400)
    }
    return NextResponse.json({ checks: listChecks(task.taskId, task.workspaceId) })
  } catch (err) {
    logger.error({ err }, 'POST /api/tasks/[id]/checks error')
    return fail('Failed to change or run the checks', 500)
  }
}

/** DELETE /api/tasks/[id]/checks?checkId= — signed-in people only, since it weakens the task's proof. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return fail(auth.error!, auth.status!)
  const denied = denyAgents(auth.user) ?? denyKeys(auth.user)
  if (denied) return denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  const task = await findTask(auth.user, params)
  if ('response' in task) return task.response
  const checkId = Number(new URL(request.url).searchParams.get('checkId'))
  if (!removeCheck(task.taskId, task.workspaceId, checkId, { name: auth.user.username, id: auth.user.id })) {
    return fail('No such check', 404)
  }
  return NextResponse.json({ checks: listChecks(task.taskId, task.workspaceId) })
}
