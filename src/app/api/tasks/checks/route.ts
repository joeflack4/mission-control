import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { requireAgentTaskAccess, requireWorkspaceId } from '@/lib/enforcement/workspace-scope'
import { countChecks } from '@/lib/task-checks'

/** GET /api/tasks/checks?taskIds=1,2 — "2 of 3 checks" for the cards of the board. */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const scope = requireWorkspaceId(auth.user)
  if (!('workspaceId' in scope)) return scope.response

  const db = getDatabase()
  const ids = (new URL(request.url).searchParams.get('taskIds') ?? '').split(',').slice(0, 200).map(Number)
    .filter(id => Number.isInteger(id) && id > 0)
    .filter(id => {
      const task = db.prepare('SELECT assigned_to FROM tasks WHERE id = ? AND workspace_id = ?').get(id, scope.workspaceId) as { assigned_to: string | null } | undefined
      return task && !requireAgentTaskAccess(auth.user, task.assigned_to)
    })
  return NextResponse.json({ counts: countChecks(ids, scope.workspaceId) })
}
