/**
 * @vitest-environment node
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from '@/lib/migrations'

const state = vi.hoisted(() => ({
  db: null as any,
  user: null as any,
  /** Stand-ins for GitHub and the web. Nothing here touches the network. */
  github: {} as Record<string, { status: number; body: any }>,
  pages: {} as Record<string, { status: number; body?: string; complete?: boolean }>,
  calls: [] as string[],
  onCall: null as (() => void) | null,
  issues: [] as any[],
  verdict: 'VERDICT: APPROVED\nNOTES: looks fine',
}))

vi.mock('@/lib/db', () => ({
  getDatabase: () => state.db,
  db_helpers: {
    logActivity: (type: string, entity: string, id: number, actor: string, description: string, data: unknown, workspaceId: number) =>
      state.db.prepare('INSERT INTO activities (type, entity_type, entity_id, actor, description, data, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(type, entity, id, actor, description, JSON.stringify(data), workspaceId),
    createNotification: vi.fn(),
    ensureTaskSubscription: vi.fn(),
  },
  logAuditEvent: (event: any) => state.db.prepare('INSERT INTO audit_log (action, actor, target_type, target_id, detail, workspace_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(event.action, event.actor, event.target_type, event.target_id, JSON.stringify(event.detail), event.workspace_id ?? 1),
}))
vi.mock('@/lib/claims/check', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/claims/check')>(),
  defaultDeps: () => ({
    github: async (apiPath: string) => {
      state.calls.push(apiPath)
      state.onCall?.()
      const reply = state.github[apiPath]
      if (!reply) throw new Error('offline')
      return reply
    },
    page: async (url: string) => {
      state.calls.push(url)
      const reply = state.pages[url]
      if (!reply) throw new Error('offline')
      return { finalUrl: url, ...reply }
    },
    fileExists: async () => false,
    now: () => Date.now(),
  }),
}))
vi.mock('@/lib/auth', () => ({
  requireRole: (_request: unknown, needed: 'viewer' | 'operator') => {
    if (!state.user) return { error: 'Authentication required', status: 401 }
    if (needed === 'operator' && state.user.role === 'viewer') return { error: 'Requires operator role', status: 403 }
    return { user: state.user }
  },
}))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast: vi.fn(), on: vi.fn(), emit: vi.fn(), setMaxListeners: vi.fn() } }))
vi.mock('@/lib/openclaw-gateway', () => ({ callOpenClawGateway: async () => ({ result: { payloads: [{ text: state.verdict }] } }) }))
vi.mock('@/lib/github', () => ({
  fetchIssues: async () => state.issues,
  fetchIssue: vi.fn(async () => { throw new Error('offline') }),
  updateIssue: vi.fn(),
  createIssue: vi.fn(),
  ensureLabels: vi.fn(),
  getGitHubToken: async () => null,
  githubFetch: vi.fn(),
}))

import { DELETE as REMOVE, GET as LIST, POST as CHANGE } from '@/app/api/tasks/[id]/checks/route'
import { DELETE as DELETE_TASK, PUT as PUT_ONE } from '@/app/api/tasks/[id]/route'
import { PUT as PUT_MANY } from '@/app/api/tasks/route'
import { GET as COUNTS } from '@/app/api/tasks/checks/route'
import { POST as REVIEW } from '@/app/api/quality-review/route'
import { pullFromGitHub } from '@/lib/github-sync-engine'
import { runAegisReviews } from '@/lib/task-dispatch'
import { pushTaskToGitHub } from '@/lib/github-sync-engine'
import { spawnRecurringTasks } from '@/lib/recurring-tasks'
import { fetchIssue, updateIssue } from '@/lib/github'
import { listChecks } from '.'
import type { NewCheck } from './schema'

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-task-checks-'))
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }))

const person = { id: 7, username: 'demo', role: 'admin', workspace_id: 1, tenant_id: 1, agent_name: null }
const operator = { ...person, role: 'operator' }
const apiKey = { ...person, id: 0, username: 'api' }
const agent = { id: -3, username: 'agent:bot', role: 'operator', workspace_id: 1, tenant_id: 1, agent_name: 'bot', agent_id: 3 }

const request = (url: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://localhost${url}`, { method, body: body === undefined ? undefined : JSON.stringify(body) })
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) })

function newTask(status = 'review', extra: Record<string, unknown> = {}): number {
  const row = { title: 'Demo task', status, assigned_to: 'bot', workspace_id: 1, ...extra }
  const keys = Object.keys(row)
  return Number(state.db.prepare(`INSERT INTO tasks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid)
}
const status = (id: number) => state.db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status
const approve = (id: number) => state.db.prepare("INSERT INTO quality_reviews (task_id, reviewer, status, workspace_id) VALUES (?, 'aegis', 'approved', 1)").run(id)
const add = (id: number, check: unknown) => CHANGE(request(`/api/tasks/${id}/checks`, 'POST', { action: 'add', check }), params(id))
const run = (id: number) => CHANGE(request(`/api/tasks/${id}/checks`, 'POST', { action: 'run' }), params(id))
const finish = (id: number) => PUT_ONE(request(`/api/tasks/${id}`, 'PUT', { status: 'done' }), params(id))
/** As if the last results were fetched a while ago. */
const age = () => state.db.prepare('UPDATE task_check_results SET checked_at = checked_at - 20000').run()
const results = (id: number) => listChecks(id, 1).map(c => c.results[0]?.result)

const PR = '/repos/demo/app/pulls/1'
const ISSUE = '/repos/demo/app/issues/2'
const SHA = 'b'.repeat(40)
const RUNS = `/repos/demo/app/commits/${SHA}/check-runs?per_page=100`
const STATUS = `/repos/demo/app/commits/${SHA}/status?per_page=100`
const statusReply = (...states: string[]) => ({ status: 200, body: { total_count: states.length, statuses: states.map(s => ({ state: s })) } })
const URL_ = 'https://demo.example.com/'
const file = () => path.join(folder, 'report.txt')

const kinds = {
  pr_merged: { check: { kind: 'pr_merged', repo: 'demo/app', number: 1 } },
  issue_closed: { check: { kind: 'issue_closed', repo: 'demo/app', number: 2 } },
  checks_passed: { check: { kind: 'checks_passed', repo: 'demo/app', number: 1 } },
  page_loads: { check: { kind: 'page_loads', url: URL_, text: 'Version 2' } },
} as const

const runsReply = (conclusion: string | null) => ({
  status: 200,
  body: { total_count: 1, check_runs: [{ status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: '2026-01-01T00:00:00Z', completed_at: conclusion ? '2026-01-01T00:01:00Z' : null }] },
})

/** What the stand-ins say when the agent really did it. */
function allTrue() {
  state.github = {
    [PR]: { status: 200, body: { merged_at: '2026-01-01T00:00:00Z', head: { sha: SHA } } },
    [ISSUE]: { status: 200, body: { state: 'closed', closed_at: '2026-01-01T00:00:00Z' } },
    [RUNS]: runsReply('success'),
    [STATUS]: statusReply(),
  }
  state.pages = { [URL_]: { status: 200, body: '<h1>Version 2</h1>', complete: true } }
  fs.writeFileSync(file(), 'made up')
}

beforeEach(() => {
  state.db = new Database(':memory:')
  state.db.pragma('foreign_keys = ON')
  runMigrations(state.db)
  // A healthy gateway, so the reviewer asks the stand-in above and no local model.
  state.db.exec("CREATE TABLE IF NOT EXISTS gateways (status TEXT); INSERT INTO gateways VALUES ('healthy')")
  state.user = person
  state.calls = []
  state.onCall = null
  state.issues = []
  state.verdict = 'VERDICT: APPROVED\nNOTES: looks fine'
  allTrue()
  fs.rmSync(file())
})

describe('each kind of check, when the task says done but is not', () => {
  const falsely: Array<[string, unknown, () => void]> = [
    ['an open pull request', kinds.pr_merged.check, () => { state.github[PR].body.merged_at = null }],
    ['an open issue', kinds.issue_closed.check, () => { state.github[ISSUE].body = { state: 'open', closed_at: null } }],
    ['a reopened issue that was closed once', kinds.issue_closed.check, () => { state.github[ISSUE].body = { state: 'open', closed_at: '2026-01-01T00:00:00Z' } }],
    ['a pull request given as an issue', kinds.issue_closed.check, () => { state.github[ISSUE].body = { state: 'closed', pull_request: {} } }],
    ['failed checks', kinds.checks_passed.check, () => { state.github[RUNS] = runsReply('failure') }],
    ['a missing page', kinds.page_loads.check, () => { state.pages[URL_] = { status: 404 } }],
    ['a page without the text', kinds.page_loads.check, () => { state.pages[URL_] = { status: 200, body: 'Version 1', complete: true } }],
    ['a missing file', 'file', () => {}],
    ['a folder where a file should be', 'folder', () => {}],
  ]

  it.each(falsely)('%s is contradicted and the task stays', async (_name, check, make) => {
    make()
    const id = newTask()
    approve(id)
    await add(id, check === 'file' ? { kind: 'file_exists', path: file() } : check === 'folder' ? { kind: 'file_exists', path: folder } : check)
    const response = await finish(id)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'task_checks_failed', confirmed: 0, total: 1 })
    expect(results(id)).toEqual(['contradicted'])
    expect(status(id)).toBe('review')
  })

  it.each([
    ['GitHub is unreachable', kinds.pr_merged.check, () => { state.github = {} }],
    ['GitHub answers with an error', kinds.issue_closed.check, () => { state.github[ISSUE] = { status: 500, body: null } }],
    ['checks are still running', kinds.checks_passed.check, () => { state.github[RUNS] = runsReply(null) }],
    ['the page is unreachable', kinds.page_loads.check, () => { state.pages = {} }],
    ['the page is too long to search', kinds.page_loads.check, () => { state.pages[URL_] = { status: 200, body: 'start', complete: false } }],
  ] as Array<[string, unknown, () => void]>)('"couldn\'t check" never passes: %s', async (_name, check, make) => {
    make()
    const id = newTask()
    approve(id)
    await add(id, check)
    expect((await finish(id)).status).toBe(409)
    expect(results(id)).toEqual(['unchecked'])
    expect(status(id)).toBe('review')
  })

  it('lets the task finish when every one is true', async () => {
    fs.writeFileSync(file(), 'made up')
    const id = newTask()
    approve(id)
    for (const { check } of Object.values(kinds)) await add(id, check)
    await add(id, { kind: 'file_exists', path: file() })
    expect((await finish(id)).status).toBe(200)
    expect(results(id)).toEqual(Array(5).fill('confirmed'))
    expect(status(id)).toBe('done')
  })
})

describe('every way to done', () => {
  async function blocked(taskStatus = 'review', extra: Record<string, unknown> = {}) {
    const id = newTask(taskStatus, extra)
    state.github[PR].body.merged_at = null
    await add(id, kinds.pr_merged.check)
    return id
  }
  /** The pull request gets merged, some time after the last look. */
  const merge = () => {
    state.github[PR].body.merged_at = '2026-01-01T00:00:00Z'
    age()
  }

  it('single update: refused, then allowed', async () => {
    const id = await blocked()
    approve(id)
    expect((await finish(id)).status).toBe(409)
    merge()
    expect((await finish(id)).status).toBe(200)
    expect(status(id)).toBe('done')
  })

  it('single update: nothing else in the same request is written', async () => {
    const id = await blocked()
    approve(id)
    await PUT_ONE(request(`/api/tasks/${id}`, 'PUT', { status: 'done', title: 'Changed' }), params(id))
    expect(state.db.prepare('SELECT title FROM tasks WHERE id = ?').get(id).title).toBe('Demo task')
  })

  it('bulk update: one refusal stops the batch', async () => {
    const plain = newTask()
    const id = await blocked()
    approve(plain)
    approve(id)
    const move = () => PUT_MANY(request('/api/tasks', 'PUT', { tasks: [{ id: plain, status: 'done' }, { id, status: 'done' }] }))
    expect((await move()).status).toBe(409)
    expect([status(plain), status(id)]).toEqual(['review', 'review'])
    merge()
    expect((await move()).status).toBe(200)
    expect([status(plain), status(id)]).toEqual(['done', 'done'])
  })

  it('bulk update: judges every task again when the batch is written', async () => {
    const id = await blocked()
    const late = newTask()
    approve(id)
    approve(late)
    merge()
    const move = () => PUT_MANY(request('/api/tasks', 'PUT', { tasks: [{ id, status: 'done' }, { id: late, status: 'done' }] }))
    const moving = move()
    state.db.prepare("INSERT INTO task_checks (task_id, workspace_id, kind, target, created_by, created_at) VALUES (?, 1, 'issue_closed', '{}', 'demo', 1)").run(late)
    expect((await moving).status).toBe(409)
    expect([status(id), status(late)]).toEqual(['review', 'review'])

    // An approval that arrives during the checks does not stand in for the task's own checks.
    const checked = await blocked()
    approve(checked)
    merge()
    const unapproved = newTask()
    await add(unapproved, kinds.issue_closed.check)
    state.onCall = () => approve(unapproved)
    const batch = await PUT_MANY(request('/api/tasks', 'PUT', { tasks: [{ id: checked, status: 'done' }, { id: unapproved, status: 'done' }] }))
    expect(batch.status).toBe(409)
    expect([status(checked), status(unapproved)]).toEqual(['review', 'review'])
  })

  it('a submitted review is kept but does not finish the task', async () => {
    const id = await blocked()
    const submit = () => REVIEW(request('/api/quality-review', 'POST', { taskId: id, reviewer: 'aegis', status: 'approved', notes: 'ok' }))
    expect(await (await submit()).json()).toMatchObject({ success: true, done: false, refusal: { total: 1 } })
    expect(status(id)).toBe('review')
    expect(state.db.prepare('SELECT COUNT(*) AS n FROM quality_reviews WHERE task_id = ?').get(id).n).toBe(1)
    merge()
    expect(await (await submit()).json()).not.toHaveProperty('refusal')
    expect(status(id)).toBe('done')
  })

  it("the reviewer's own approval leaves the task, says why, and does not run again", async () => {
    const id = await blocked('review')
    await runAegisReviews()
    expect(status(id)).toBe('quality_review')
    const comment = state.db.prepare("SELECT content FROM comments WHERE task_id = ? AND author = 'checks'").get(id)
    expect(comment.content).toContain('0 of 1')
    const calls = state.calls.length
    await runAegisReviews()
    await runAegisReviews()
    expect(state.calls).toHaveLength(calls)
    expect(status(id)).toBe('quality_review')
  })

  it("the reviewer's approval finishes a task whose checks pass", async () => {
    const id = newTask('review')
    await add(id, kinds.pr_merged.check)
    await runAegisReviews()
    expect(status(id)).toBe('done')
  })

  it('a closed issue on GitHub does not finish it, and is not checked again until it changes', async () => {
    state.db.prepare("INSERT INTO projects (workspace_id, name, slug, ticket_prefix, github_repo, github_sync_enabled) VALUES (1, 'App', 'app', 'APP', 'demo/app', 1)").run()
    const id = await blocked('in_progress', { github_repo: 'demo/app', github_issue_number: 2, updated_at: 1 })
    const project = { id: 1, github_repo: 'demo/app', github_sync_enabled: 1 }
    const issue = { number: 2, state: 'closed', title: 'New title', body: '', labels: [], updated_at: new Date(Date.now() - 60_000).toISOString() }
    state.issues = [issue]
    await pullFromGitHub(project, 1)
    expect(status(id)).toBe('in_progress')
    expect(state.db.prepare('SELECT title FROM tasks WHERE id = ?').get(id).title).toBe('New title')
    expect(state.calls).toHaveLength(1)
    await pullFromGitHub(project, 1)
    expect(state.calls).toHaveLength(1)

    merge()
    state.issues = [{ ...issue, updated_at: new Date(Date.now() + 60_000).toISOString() }]
    await pullFromGitHub(project, 1)
    expect(status(id)).toBe('done')
  })

  it('reuses a fresh confirmed result, but not a failed one', async () => {
    const id = newTask()
    approve(id)
    await add(id, kinds.pr_merged.check)
    await run(id)
    state.github = {}
    expect((await finish(id)).status).toBe(200)

    const stale = newTask()
    approve(stale)
    allTrue()
    await add(stale, kinds.pr_merged.check)
    await run(stale)
    state.db.prepare('UPDATE task_check_results SET checked_at = ?').run(Date.now() - 120_000)
    state.github[PR].body.merged_at = null
    expect((await finish(stale)).status).toBe(409)
  })

  it('does not count a check that was added while the others ran', async () => {
    const id = newTask()
    approve(id)
    await add(id, kinds.pr_merged.check)
    const moving = finish(id)
    state.db.prepare("INSERT INTO task_checks (task_id, workspace_id, kind, target, created_by, created_at) VALUES (?, 1, 'issue_closed', '{}', 'demo', 1)").run(id)
    expect((await moving).status).toBe(409)
  })

  it('refuses in a strict workspace', async () => {
    const id = newTask()
    approve(id)
    await add(id, kinds.pr_merged.check)
    state.db.prepare("UPDATE workspaces SET isolation = 'strict' WHERE id = 1").run()
    expect((await (await finish(id)).json()).error).toContain('strict workspace')
    expect((await run(id)).status).toBe(403)
  })
})

describe('bulk update with other ids in the batch', () => {
  const move = (...ids: number[]) => PUT_MANY(request('/api/tasks', 'PUT', { tasks: ids.map(id => ({ id, status: 'done' })) }))
  async function failing() {
    const id = newTask()
    approve(id)
    state.github[PR].body.merged_at = null
    await add(id, kinds.pr_merged.check)
    return id
  }

  it.each(['missing', 'from another workspace'])('still checks the real task next to one %s', async which => {
    const id = await failing()
    const other = which === 'missing' ? 999_999 : newTask('review', { workspace_id: 2 })
    expect((await move(other, id)).status).toBe(409)
    expect((await move(id, other)).status).toBe(409)
    expect(status(id)).toBe('review')
  })

  it('asks again for a done task that the same batch takes back first', async () => {
    const id = await failing()
    state.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id)
    const response = await PUT_MANY(request('/api/tasks', 'PUT', { tasks: [{ id, status: 'review' }, { id, status: 'done' }] }))
    expect(response.status).toBe(409)
    expect(status(id)).toBe('done')
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE type = 'task_updated'").get().n).toBe(0)
  })
})

describe('a review that waited for the checks', () => {
  const review = (id: number, verdict: string) => REVIEW(request('/api/quality-review', 'POST', { taskId: id, reviewer: 'aegis', status: verdict, notes: 'x' }))
  async function checked(taskStatus = 'review') {
    const id = newTask(taskStatus)
    await add(id, kinds.pr_merged.check)
    return id
  }
  const later = (id: number) => state.db.prepare("INSERT INTO quality_reviews (task_id, reviewer, status, workspace_id) VALUES (?, 'aegis', 'rejected', 1)").run(id)
  const moved = (id: number) => state.db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(id)

  it.each([['a newer review', later], ['a move', moved]])('a submitted approval gives way to %s', async (_name, meanwhile) => {
    const id = await checked()
    state.onCall = () => meanwhile(id)
    expect(await (await review(id, 'approved')).json()).toMatchObject({ success: true, done: false })
    expect(status(id)).not.toBe('done')
  })

  it('a submitted approval gives way to a rejection sent during the checks', async () => {
    const id = await checked()
    let rejection: Promise<unknown> | undefined
    state.onCall = () => {
      state.onCall = null
      rejection = review(id, 'rejected')
    }
    await review(id, 'approved')
    await rejection
    expect(status(id)).toBe('in_progress')
  })

  it.each([['a newer review', later], ['a move', moved]])("the reviewer's approval gives way to %s", async (_name, meanwhile) => {
    const id = await checked()
    state.onCall = () => meanwhile(id)
    await runAegisReviews()
    expect(status(id)).not.toBe('done')
  })
})

describe('recurring tasks', () => {
  it('give each new task the checks of the template', async () => {
    const template = newTask('inbox', { title: 'Weekly report', metadata: JSON.stringify({ recurrence: { enabled: true, cron_expr: '* * * * *', last_spawned_at: null, parent_task_id: null } }) })
    await add(template, kinds.pr_merged.check)
    await add(template, kinds.issue_closed.check)
    await REMOVE(request(`/api/tasks/${template}/checks?checkId=${listChecks(template, 1)[1]!.id}`, 'DELETE'), params(template))
    await spawnRecurringTasks()
    const child = state.db.prepare('SELECT id FROM tasks WHERE id != ?').get(template).id
    expect(listChecks(child, 1)).toMatchObject([{ kind: 'pr_merged', target: { repo: 'demo/app', number: 1 }, results: [] }])
  })
})

describe('after GitHub sync could not finish a task', () => {
  const project = { id: 1, github_repo: 'demo/app', github_sync_enabled: 1 }
  const task = (id: number) => state.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)

  it('a push leaves the issue closed, until the task has been done', async () => {
    state.db.prepare("INSERT INTO projects (workspace_id, name, slug, ticket_prefix, github_repo, github_sync_enabled) VALUES (1, 'App', 'app', 'APP', 'demo/app', 1)").run()
    const id = newTask('review', { github_repo: 'demo/app', github_issue_number: 2, updated_at: 1 })
    approve(id)
    state.github[PR].body.merged_at = null
    await add(id, kinds.pr_merged.check)
    state.issues = [{ number: 2, state: 'closed', title: 'T', body: '', labels: [], updated_at: new Date(Date.now() - 60_000).toISOString() }]
    await pullFromGitHub(project, 1)
    vi.mocked(fetchIssue).mockResolvedValue({ state: 'closed', labels: [] } as never)

    vi.mocked(updateIssue).mockClear()
    await pushTaskToGitHub(task(id), project)
    expect(vi.mocked(updateIssue).mock.calls[0]![2]).not.toHaveProperty('state')

    state.github[PR].body.merged_at = '2026-01-01T00:00:00Z'
    age()
    await finish(id)
    state.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(id)
    vi.mocked(updateIssue).mockClear()
    await pushTaskToGitHub(task(id), project)
    expect(vi.mocked(updateIssue).mock.calls[0]![2]).toHaveProperty('state', 'open')
  })
})

describe('load', () => {
  it('reuses a failed result for a moment, but "Check now" does not', async () => {
    const id = newTask()
    approve(id)
    state.github[PR].body.merged_at = null
    await add(id, kinds.pr_merged.check)
    await finish(id)
    await finish(id)
    expect(state.calls).toHaveLength(1)
    await run(id)
    expect(state.calls).toHaveLength(2)
    age()
    await finish(id)
    expect(state.calls).toHaveLength(3)
  })

  it('does not repeat the same comment', async () => {
    const id = newTask()
    state.github[PR].body.merged_at = null
    await add(id, kinds.pr_merged.check)
    const submit = () => REVIEW(request('/api/quality-review', 'POST', { taskId: id, reviewer: 'aegis', status: 'approved', notes: 'ok' }))
    const comments = () => state.db.prepare("SELECT COUNT(*) AS n FROM comments WHERE task_id = ? AND author = 'checks'").get(id).n
    await submit()
    await submit()
    expect(comments()).toBe(1)
    state.github = {}
    age()
    await submit()
    expect(comments()).toBe(2)
  })
})

describe('deleting a task that has checks', () => {
  const remove = (id: number) => DELETE_TASK(request(`/api/tasks/${id}`, 'DELETE'), params(id))

  it('takes a signed-in person, and the audit trail keeps the checks', async () => {
    const id = newTask()
    await add(id, kinds.pr_merged.check)
    state.user = apiKey
    expect((await remove(id)).status).toBe(403)
    expect(listChecks(id, 1)).toHaveLength(1)
    state.user = operator
    expect((await remove(id)).status).toBe(200)
    const entry = state.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'task_deleted_with_checks'").get()
    expect(entry.actor).toBe('demo')
    expect(JSON.parse(entry.detail).checks).toMatchObject([{ kind: 'pr_merged', target: { repo: 'demo/app', number: 1 } }])
  })

  it('leaves tasks without checks as before', async () => {
    state.user = apiKey
    expect((await remove(newTask())).status).toBe(200)
  })
})

describe('the checks on a pull request, as they are now', () => {
  const entry = (status: string, conclusion: string | null) => ({ status, conclusion, started_at: null, completed_at: null })
  async function outcome(runs: unknown[], ...statuses: string[]) {
    state.github[RUNS] = { status: 200, body: { total_count: runs.length, check_runs: runs } }
    state.github[STATUS] = statusReply(...statuses)
    const id = newTask()
    await add(id, kinds.checks_passed.check)
    await run(id)
    return listChecks(id, 1)[0]!.results[0]!
  }
  const ok = entry('completed', 'success')

  it.each([
    ['only skipped and neutral runs', [entry('completed', 'skipped'), entry('completed', 'neutral')], [], 'unchecked'],
    ['a failing commit status', [ok], ['failure'], 'contradicted'],
    ['a commit status in error', [ok], ['error'], 'contradicted'],
    ['a pending commit status', [ok], ['pending'], 'unchecked'],
    ['only a commit status, no check run', [], ['success'], 'unchecked'],
    ['a queued run', [ok, entry('queued', null)], [], 'unchecked'],
    ['a success without a start time', [ok], ['success'], 'confirmed'],
    ['no checks at all', [], [], 'contradicted'],
  ] as Array<[string, unknown[], string[], string]>)('%s', async (_name, runs, statuses, expected) => {
    const last = await outcome(runs, ...statuses)
    expect(last.result).toBe(expected)
    expect(last.reason).not.toContain('ran again')
  })

  it('is "couldn\'t check" when the commit status cannot be read', async () => {
    const id = newTask()
    delete state.github[STATUS]
    await add(id, kinds.checks_passed.check)
    await run(id)
    expect(results(id)).toEqual(['unchecked'])
  })
})

describe('a page that leads elsewhere', () => {
  async function outcome(finalUrl: string) {
    state.pages[URL_] = { status: 200, body: 'Version 2', complete: true, finalUrl } as never
    const id = newTask()
    await add(id, kinds.page_loads.check)
    await run(id)
    return listChecks(id, 1)[0]!.results[0]!
  }

  it.each(['https://demo.example.com/sign-in', 'https://other.example.com/', 'https://demo.example.com/?next=%2F'])('is "couldn\'t check", without saying where: %s', async finalUrl => {
    const last = await outcome(finalUrl)
    expect(last).toMatchObject({ result: 'unchecked', reason: 'It led to another page. Give the address it ends at.', evidenceUrl: URL_ })
  })

  it.each(['https://demo.example.com', 'https://www.demo.example.com/', 'https://DEMO.example.com/'])('is fine for a small difference: %s', async finalUrl => {
    expect((await outcome(finalUrl)).result).toBe('confirmed')
  })
})

describe('tasks without checks', () => {
  it('finish as before, without contacting anything', async () => {
    const [one, two, three] = [newTask(), newTask(), newTask()]
    approve(one)
    approve(two)
    expect((await finish(one)).status).toBe(200)
    expect((await PUT_MANY(request('/api/tasks', 'PUT', { tasks: [{ id: two, status: 'done' }] }))).status).toBe(200)
    await runAegisReviews()
    expect([status(one), status(two), status(three)]).toEqual(['done', 'done', 'done'])
    expect(state.calls).toEqual([])
  })

  it('still need the Aegis approval, and so do tasks with passing checks', async () => {
    const plain = newTask()
    const checked = newTask()
    await add(checked, kinds.pr_merged.check)
    await run(checked)
    for (const id of [plain, checked]) expect((await finish(id)).status).toBe(403)
  })
})

describe('who may do what', () => {
  const remove = (id: number, checkId: number) => REMOVE(request(`/api/tasks/${id}/checks?checkId=${checkId}`, 'DELETE'), params(id))

  it.each([['an agent key', agent], ['a key acting as an agent', { ...apiKey, agent_name: 'bot' }], ['a person header naming an agent', { ...person, agent_name: 'bot' }]])(
    '%s cannot add, run, remove, or delete the task', async (_name, user) => {
      const id = newTask()
      await add(id, kinds.pr_merged.check)
      const check = listChecks(id, 1)[0]!
      state.user = user
      expect((await add(id, kinds.issue_closed.check)).status).toBe(403)
      expect((await run(id)).status).toBe(403)
      expect((await remove(id, check.id)).status).toBe(403)
      expect((await DELETE_TASK(request(`/api/tasks/${id}`, 'DELETE'), params(id))).status).toBe(403)
      expect(listChecks(id, 1)).toHaveLength(1)
    })

  it('an admin-scoped agent key cannot delete a task with checks either', async () => {
    const id = newTask()
    await add(id, kinds.pr_merged.check)
    state.user = { ...agent, role: 'admin' }
    expect((await DELETE_TASK(request(`/api/tasks/${id}`, 'DELETE'), params(id))).status).toBe(403)
  })

  it('an agent can read the checks of its own task only', async () => {
    const mine = newTask()
    const theirs = newTask('review', { assigned_to: 'other' })
    await add(mine, kinds.pr_merged.check)
    await add(theirs, kinds.pr_merged.check)
    state.user = agent
    expect((await LIST(request(`/api/tasks/${mine}/checks`), params(mine))).status).toBe(200)
    expect((await LIST(request(`/api/tasks/${theirs}/checks`), params(theirs))).status).toBe(403)
    const counts = await (await COUNTS(request(`/api/tasks/checks?taskIds=${mine},${theirs},x`))).json()
    expect(counts).toEqual({ counts: { [mine]: { total: 1, confirmed: 0 } } })
  })

  it('the global key can add a check but not remove one, and a viewer can do neither', async () => {
    const id = newTask()
    state.user = apiKey
    expect((await add(id, kinds.pr_merged.check)).status).toBe(200)
    const check = listChecks(id, 1)[0]!
    expect((await remove(id, check.id)).status).toBe(403)
    state.user = { ...person, role: 'viewer' }
    expect((await add(id, kinds.pr_merged.check)).status).toBe(403)
    expect((await remove(id, check.id)).status).toBe(403)
    state.user = operator
    expect((await remove(id, check.id)).status).toBe(200)
  })

  it('only a signed-in admin can add a file check', async () => {
    const id = newTask()
    for (const user of [operator, apiKey, agent]) {
      state.user = user
      expect((await add(id, { kind: 'file_exists', path: '/tmp/demo' })).status).toBe(403)
    }
    expect(listChecks(id, 1)).toEqual([])
  })

  it("does not reach another workspace's task", async () => {
    const id = newTask('review', { workspace_id: 2 })
    expect((await add(id, kinds.pr_merged.check)).status).toBe(404)
  })

  it.each([
    { kind: 'command', command: 'true' },
    { kind: 'pr_merged', repo: '../..', number: 1 },
    { kind: 'pr_merged', repo: 'demo/..', number: 1 },
    { kind: 'page_loads', url: 'http://demo.example.com/' },
    { kind: 'page_loads', url: 'https://127.0.0.1/' },
    { kind: 'page_loads', url: 'https://[::1]/' },
    { kind: 'page_loads', url: 'https://localhost/' },
    { kind: 'page_loads', url: 'https://name:word@demo.example.com/' },
    { kind: 'page_loads', url: 'https://demo.example.com/?a=1' },
    { kind: 'file_exists', path: 'relative/file' },
    { kind: 'file_exists', path: '/tmp/x', extra: true },
  ])('refuses %o', async check => {
    expect((await add(newTask(), check)).status).toBe(400)
  })

  it('takes at most 10 checks', async () => {
    const id = newTask()
    for (let i = 0; i < 10; i++) expect((await add(id, kinds.pr_merged.check as NewCheck)).status).toBe(200)
    expect((await add(id, kinds.pr_merged.check)).status).toBe(400)
  })
})

describe('what is kept', () => {
  it('keeps earlier results with their time, up to 50, and the audit trail', async () => {
    const id = newTask()
    await add(id, kinds.pr_merged.check)
    for (let i = 0; i < 52; i++) await run(id)
    const count = () => state.db.prepare('SELECT COUNT(*) AS n FROM task_check_results').get().n
    expect(count()).toBe(50)
    const check = listChecks(id, 1)[0]!
    expect(check.results).toHaveLength(10)
    expect(check.results[0].checkedAt).toBeGreaterThan(0)

    await REMOVE(request(`/api/tasks/${id}/checks?checkId=${check.id}`, 'DELETE'), params(id))
    expect(count()).toBe(50)
    const actions = state.db.prepare('SELECT action FROM audit_log WHERE target_id = ? ORDER BY id').all(id).map((r: any) => r.action)
    expect(actions).toEqual(['task_check_added', 'task_check_removed'])
  })

  it('records a refused move and goes with a deleted task', async () => {
    const id = newTask()
    approve(id)
    await add(id, kinds.pr_merged.check)
    state.github = {}
    await finish(id)
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE type = 'task_done_refused'").get().n).toBe(1)
    await DELETE_TASK(request(`/api/tasks/${id}`, 'DELETE'), params(id))
    expect(state.db.prepare('SELECT COUNT(*) AS n FROM task_checks').get().n).toBe(0)
    expect(state.db.prepare('SELECT COUNT(*) AS n FROM task_check_results').get().n).toBe(0)
  })
})
