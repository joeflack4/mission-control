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
const results = (id: number) => listChecks(id, 1).map(c => c.results[0]?.result)

const PR = '/repos/demo/app/pulls/1'
const ISSUE = '/repos/demo/app/issues/2'
const SHA = 'b'.repeat(40)
const RUNS = `/repos/demo/app/commits/${SHA}/check-runs?per_page=100`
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
  const merge = () => { state.github[PR].body.merged_at = '2026-01-01T00:00:00Z' }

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

  it('bulk update: a task that gets a check or an approval while others are checked does not slip through', async () => {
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

    // An approval that arrives during the checks must not count for this batch.
    const checked = await blocked()
    approve(checked)
    merge()
    const unapproved = newTask()
    state.onCall = () => approve(unapproved)
    const batch = await PUT_MANY(request('/api/tasks', 'PUT', { tasks: [{ id: checked, status: 'done' }, { id: unapproved, status: 'done' }] }))
    expect(batch.status).toBe(403)
    expect(status(unapproved)).toBe('review')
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
      if (user.role !== 'admin') expect((await DELETE_TASK(request(`/api/tasks/${id}`, 'DELETE'), params(id))).status).toBe(403)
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
