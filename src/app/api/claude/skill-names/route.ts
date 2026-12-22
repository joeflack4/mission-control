import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { scanClaudeResponses } from '@/lib/claude-sessions'
import { applyNameChange, loadSkillNames, parseNameChange } from '@/lib/claude-skill-names'
import { canonicalSkill } from '@/lib/claude-skills'
import { logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'

/**
 * GET /api/claude/skill-names — joined skill names and the skill set for each scheduled task,
 * with the skill and task names found in local transcripts. Names only.
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied

  try {
    const responses = await scanClaudeResponses()
    const { aliases, tasks } = loadSkillNames()
    const none = new Map<string, string>()
    const knownSkills = new Set<string>()
    const knownTasks = new Set<string>()
    for (const { task, record } of responses) {
      const skill = canonicalSkill(record.skill, none)
      if (skill) knownSkills.add(skill)
      if (task) knownTasks.add(task)
    }
    return NextResponse.json({
      aliases: Array.from(aliases, ([alias, skill]) => ({ alias, skill })).sort((a, b) => a.alias.localeCompare(b.alias)),
      tasks: Array.from(tasks, ([task, skill]) => ({ task, skill })).sort((a, b) => a.task.localeCompare(b.task)),
      knownSkills: [...knownSkills].sort(),
      knownTasks: [...knownTasks].sort(),
    })
  } catch (err) {
    logger.error({ err }, 'GET /api/claude/skill-names error')
    return NextResponse.json({ error: 'Failed to read skill names' }, { status: 500 })
  }
}

/**
 * POST /api/claude/skill-names
 *   { action: 'set_alias', alias, skill }   count one name as another, past use too
 *   { action: 'delete_alias', alias }
 *   { action: 'set_task', task, skill }     the skill a scheduled task's runs count toward
 *   { action: 'delete_task', task }
 */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'local_sessions', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied
  // An agent must not be able to move its own cost to another name.
  if (auth.user.agent_name) return NextResponse.json({ error: 'Agents cannot change skill names' }, { status: 403 })
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const change = parseNameChange(await request.json().catch(() => null))
    if (!change) {
      return NextResponse.json(
        { error: 'Send action set_alias, delete_alias, set_task or delete_task with its names (1-120 characters)' },
        { status: 400 },
      )
    }
    const result = applyNameChange(change)
    if (result === 'missing') return NextResponse.json({ error: 'No such entry' }, { status: 404 })
    if (result === 'full') return NextResponse.json({ error: 'The list is full' }, { status: 409 })
    logAuditEvent({
      action: 'claude_skill_names', actor: auth.user.username, actor_id: auth.user.id,
      detail: change, workspace_id: auth.user.workspace_id,
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    logger.error({ err }, 'POST /api/claude/skill-names error')
    return NextResponse.json({ error: 'Failed to change skill names' }, { status: 500 })
  }
}
