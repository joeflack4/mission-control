/**
 * A task's own checks. A task that has any becomes "done" only when all of them are
 * confirmed right then: every way to "done" asks refuseDone first. The checking
 * itself is the claims checker's (src/lib/claims/check.ts). The AI reviewer's
 * opinion is separate and doesn't replace this.
 */

import { stat } from 'node:fs/promises'
import { getDatabase, db_helpers, logAuditEvent } from '@/lib/db'
import { logger } from '@/lib/logger'
import { checkClaim, defaultDeps, type CheckDeps, type CheckOutcome, type ClaimResult } from '@/lib/claims/check'
import type { ClaimKind } from '@/lib/claims/extract'
import { MAX_CHECKS_PER_TASK, type CheckTarget, type TaskCheckKind } from './kinds'
import type { NewCheck } from './schema'

/** A confirmed result this fresh is not asked for again. */
const REUSE_MS = 60_000
/** Nor is a failed one this fresh, when a task is moved (not on "Check now"). */
const REUSE_FAILED_MS = 10_000
const CHECK_TIMEOUT_MS = 30_000
const RESULTS_KEPT = 50
const RESULTS_SHOWN = 10

export interface CheckResult {
  result: ClaimResult
  reason: string
  evidenceUrl: string | null
  checkedAt: number
}

export interface TaskCheck {
  id: number
  kind: TaskCheckKind
  target: CheckTarget
  createdBy: string
  createdAt: number
  /** Newest first. */
  results: CheckResult[]
}

export interface Actor {
  name: string
  id?: number
}

export function listChecks(taskId: number, workspaceId: number): TaskCheck[] {
  const db = getDatabase()
  const rows = db.prepare(`
    SELECT id, kind, target, created_by, created_at FROM task_checks
    WHERE task_id = ? AND workspace_id = ? AND removed_at IS NULL ORDER BY id
  `).all(taskId, workspaceId) as Array<{ id: number; kind: TaskCheckKind; target: string; created_by: string; created_at: number }>
  return rows.map(row => ({
    id: row.id,
    kind: row.kind,
    target: JSON.parse(row.target) as CheckTarget,
    createdBy: row.created_by,
    createdAt: row.created_at,
    results: (db.prepare(`
      SELECT result, reason, evidence_url, checked_at FROM task_check_results WHERE check_id = ? ORDER BY id DESC LIMIT ?
    `).all(row.id, RESULTS_SHOWN) as Array<{ result: ClaimResult; reason: string; evidence_url: string | null; checked_at: number }>)
      .map(r => ({ result: r.result, reason: r.reason, evidenceUrl: r.evidence_url, checkedAt: r.checked_at })),
  }))
}

/** How many checks each task has, and how many were confirmed the last time. */
export function countChecks(taskIds: number[], workspaceId: number): Record<number, { total: number; confirmed: number }> {
  const counts: Record<number, { total: number; confirmed: number }> = {}
  for (const taskId of taskIds) {
    const checks = listChecks(taskId, workspaceId)
    if (checks.length) counts[taskId] = { total: checks.length, confirmed: checks.filter(c => c.results[0]?.result === 'confirmed').length }
  }
  return counts
}

export function hasChecks(taskId: number, workspaceId: number): boolean {
  return getDatabase()
    .prepare('SELECT 1 FROM task_checks WHERE task_id = ? AND workspace_id = ? AND removed_at IS NULL LIMIT 1')
    .get(taskId, workspaceId) !== undefined
}

function record(type: string, taskId: number, workspaceId: number, actor: Actor, description: string, detail: object): void {
  db_helpers.logActivity(type, 'task', taskId, actor.name, description, detail, workspaceId)
  logAuditEvent({ action: type, actor: actor.name, actor_id: actor.id, target_type: 'task', target_id: taskId, detail, workspace_id: workspaceId })
}

/** Returns the new check's id, or null when the task already has the most it can. */
export function addCheck(taskId: number, workspaceId: number, check: NewCheck, actor: Actor): number | null {
  const db = getDatabase()
  const { kind, ...target } = check
  const id = db.transaction(() => {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM task_checks WHERE task_id = ? AND workspace_id = ? AND removed_at IS NULL')
      .get(taskId, workspaceId) as { n: number }
    if (n >= MAX_CHECKS_PER_TASK) return null
    return Number(db.prepare('INSERT INTO task_checks (task_id, workspace_id, kind, target, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, workspaceId, kind, JSON.stringify(target), actor.name, Date.now()).lastInsertRowid)
  })()
  if (id !== null) record('task_check_added', taskId, workspaceId, actor, `Added a check (${kind})`, { check_id: id, kind, target })
  return id
}

export function removeCheck(taskId: number, workspaceId: number, checkId: number, actor: Actor): boolean {
  const db = getDatabase()
  const row = db.prepare('SELECT kind, target FROM task_checks WHERE id = ? AND task_id = ? AND workspace_id = ? AND removed_at IS NULL')
    .get(checkId, taskId, workspaceId) as { kind: string; target: string } | undefined
  if (!row) return false
  db.prepare('UPDATE task_checks SET removed_at = ? WHERE id = ?').run(Date.now(), checkId)
  record('task_check_removed', taskId, workspaceId, actor, `Removed a check (${row.kind})`, { check_id: checkId, kind: row.kind, target: JSON.parse(row.target) })
  return true
}

/** The app reads files and GitHub as itself, which a strict workspace has no share in. */
export function checksAllowed(workspaceId: number): boolean {
  const row = getDatabase().prepare('SELECT isolation FROM workspaces WHERE id = ?').get(workspaceId) as { isolation?: string } | undefined
  return row?.isolation === 'shared'
}

export function taskCheckDeps(): CheckDeps {
  return {
    ...defaultDeps(),
    // A folder isn't a file, and a path that can't be looked at is "couldn't check".
    fileExists: path => stat(path).then(
      info => info.isFile(),
      err => {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false
        throw err
      },
    ),
  }
}

async function runOne(check: TaskCheck, deps: CheckDeps): Promise<CheckOutcome> {
  const { repo, number, url, path, text } = check.target
  const kind: ClaimKind = check.kind === 'page_loads' ? 'page_live' : check.kind === 'file_exists' ? 'file_written' : check.kind
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooSlow = new Promise<CheckOutcome>(resolve => {
    timer = setTimeout(() => resolve({ result: 'unchecked', reason: 'The check took too long.', evidenceUrl: null }), CHECK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([
      // "Said" at the end of time, so whatever has happened by now counts.
      checkClaim({ kind, target: { repo, number, url, path }, text, current: true, claimedAt: Number.MAX_SAFE_INTEGER, cwd: null, repoCandidates: [] }, deps),
      tooSlow,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Run a task's checks and keep each result. With `reuseSince`, fresh ones are left alone. */
export async function runChecks(taskId: number, workspaceId: number, deps: CheckDeps = taskCheckDeps(), reuseSince?: number): Promise<void> {
  if (!checksAllowed(workspaceId)) return
  const due = listChecks(taskId, workspaceId).filter(check => {
    const last = check.results[0]
    if (reuseSince === undefined || !last) return true
    return last.checkedAt < (last.result === 'confirmed' ? reuseSince : deps.now() - REUSE_FAILED_MS)
  })
  const db = getDatabase()
  await Promise.all(due.map(async check => {
    const outcome = await runOne(check, deps)
    // The task may have been deleted in the meantime.
    if (!db.prepare('SELECT 1 FROM task_checks WHERE id = ?').get(check.id)) return
    db.prepare('INSERT INTO task_check_results (check_id, result, reason, evidence_url, checked_at) VALUES (?, ?, ?, ?, ?)')
      .run(check.id, outcome.result, outcome.reason, outcome.evidenceUrl, deps.now())
    db.prepare(`
      DELETE FROM task_check_results WHERE check_id = ? AND id NOT IN
        (SELECT id FROM task_check_results WHERE check_id = ? ORDER BY id DESC LIMIT ?)
    `).run(check.id, check.id, RESULTS_KEPT)
  }))
}

export interface Refusal {
  code: 'task_checks_failed'
  error: string
  taskId: number
  confirmed: number
  total: number
}

/** How old a confirmed result may be for a move that starts now. */
export const freshSince = (now = Date.now()) => now - REUSE_MS

/**
 * What stored results say about moving a task to "done" right now. Contacts nothing,
 * so a write can ask it inside its own transaction.
 */
export function judgeDone(taskId: number, workspaceId: number, since: number): Refusal | null {
  const task = getDatabase().prepare('SELECT status FROM tasks WHERE id = ? AND workspace_id = ?').get(taskId, workspaceId) as { status: string } | undefined
  if (!task || task.status === 'done' || !hasChecks(taskId, workspaceId)) return null
  const checks = listChecks(taskId, workspaceId)
  const allowed = checksAllowed(workspaceId)
  const passed = allowed ? checks.filter(c => c.results[0]?.result === 'confirmed' && c.results[0].checkedAt >= since) : []
  if (passed.length === checks.length) return null
  const why = allowed ? '' : ' Checks cannot run in a strict workspace.'
  const error = `Not done: ${passed.length} of ${checks.length} checks of task ${taskId} are confirmed.${why}`
  return { code: 'task_checks_failed', error, taskId, confirmed: passed.length, total: checks.length }
}

/** A comment for a move nobody was waiting on, unless it would only repeat the last one. */
function comment(taskId: number, workspaceId: number, error: string): void {
  const db = getDatabase()
  const lines = listChecks(taskId, workspaceId)
    .filter(c => c.results[0]?.result !== 'confirmed')
    .map(c => `- ${c.kind}: ${c.results[0]?.reason ?? 'Not checked.'}`)
  const content = [error, ...lines].join('\n')
  const last = db.prepare("SELECT content FROM comments WHERE task_id = ? AND workspace_id = ? AND author = 'checks' ORDER BY id DESC LIMIT 1")
    .get(taskId, workspaceId) as { content: string } | undefined
  if (last?.content === content) return
  db.prepare('INSERT INTO comments (task_id, author, content, created_at, workspace_id) VALUES (?, ?, ?, ?, ?)')
    .run(taskId, 'checks', content, Math.floor(Date.now() / 1000), workspaceId)
}

/**
 * The one gate to "done". Null means go ahead: the task has no checks, is done
 * already, or all its checks are confirmed now. Never throws for a task with checks.
 *
 * Call it for every task that is about to move, then write without awaiting anything
 * else. `automatic` is for moves nobody is waiting on: the reason is then also left as
 * a comment on the task.
 */
export async function refuseDone(
  taskIds: number | number[],
  workspaceId: number,
  actor: Actor,
  options: { automatic?: boolean; deps?: CheckDeps } = {},
): Promise<Refusal | null> {
  const db = getDatabase()
  const needsChecks = (id: number) => {
    const task = db.prepare('SELECT status FROM tasks WHERE id = ? AND workspace_id = ?').get(id, workspaceId) as { status: string } | undefined
    return task !== undefined && task.status !== 'done' && hasChecks(id, workspaceId)
  }
  const ids = [taskIds].flat()
  const due = ids.filter(needsChecks)
  if (due.length === 0) return null

  const deps = options.deps ?? taskCheckDeps()
  const since = freshSince(deps.now())
  for (const id of due) {
    try {
      await runChecks(id, workspaceId, deps, since)
    } catch (err) {
      logger.warn({ err, taskId: id }, 'Could not run the checks of a task')
    }
  }

  // Judged only after every run, and for every task, so a check added in the meantime counts.
  for (const id of ids) {
    const refusal = judgeDone(id, workspaceId, since)
    if (!refusal) continue
    const detail = {
      checks: listChecks(id, workspaceId).map(c => ({ check_id: c.id, kind: c.kind, result: c.results[0]?.result ?? 'unchecked', reason: c.results[0]?.reason ?? null })),
    }
    record('task_done_refused', id, workspaceId, actor, refusal.error, detail)
    if (options.automatic) comment(id, workspaceId, refusal.error)
    return refusal
  }
  return null
}

/** A task made from a recurring one carries the same checks. */
export function copyChecks(fromTaskId: number, toTaskId: number, workspaceId: number, actor: Actor): void {
  const { changes } = getDatabase().prepare(`
    INSERT INTO task_checks (task_id, workspace_id, kind, target, created_by, created_at)
    SELECT ?, workspace_id, kind, target, created_by, ? FROM task_checks
    WHERE task_id = ? AND workspace_id = ? AND removed_at IS NULL ORDER BY id
  `).run(toTaskId, Date.now(), fromTaskId, workspaceId)
  if (changes) record('task_checks_copied', toTaskId, workspaceId, actor, `Copied ${changes} checks from task ${fromTaskId}`, { from_task_id: fromTaskId, count: changes })
}

/** Deleting a task takes its checks with it, so the audit trail keeps what they were. */
export function auditDeletedChecks(taskId: number, workspaceId: number, actor: Actor): void {
  const checks = listChecks(taskId, workspaceId).map(c => ({ check_id: c.id, kind: c.kind, target: c.target, result: c.results[0]?.result ?? null }))
  if (checks.length === 0) return
  logAuditEvent({ action: 'task_deleted_with_checks', actor: actor.name, actor_id: actor.id, target_type: 'task', target_id: taskId, detail: { checks }, workspace_id: workspaceId })
}
