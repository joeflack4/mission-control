// @vitest-environment node
// The Agent Tasks page's data, from stand-ins for the skill and for Claude. All data is made up.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { runMigrations } from '@/lib/migrations'
import { clip, inOrder, type ProjectReport } from '@/lib/project-needs/types'
import { issueNumber } from '@/lib/sync/schema'

const state = vi.hoisted(() => ({ role: 'admin', strict: false, db: null as unknown }))
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireRole: (_: unknown, needed: string) => {
    const order = ['none', 'viewer', 'operator', 'admin']
    return order.indexOf(state.role) >= order.indexOf(needed) ? { user: { id: 1, role: state.role } } : { error: 'Requires more', status: 403 }
  },
}))
vi.mock('@/lib/workspace-isolation', async () => {
  const { NextResponse } = await import('next/server')
  return { denyUnscopedResourceForStrictWorkspace: () => (state.strict ? NextResponse.json({ error: 'no' }, { status: 403 }) : null) }
})

let root: string
let dir: string
let db: Database.Database
let lib: typeof import('@/lib/project-needs')
let route: typeof import('@/app/api/claude/projects/route')

const issue = (n: number, extra: object = {}) => ({ repo: 'demo-lab/app', ref: `#${n}`, number: n, title: `Issue ${n}`, url: `https://github.com/demo-lab/app/issues/${n}`, judged: true, why: 'x', body: 'The text', priority: 'mid', ...extra })
const agent = (id: string, title: string, running: number) => ({ id, machine: 'mac', title, status: '', remote_id: 'cse_x', last_activity: 1, running })
const need = (id: number, extra: object = {}) => ({ id, title: `Need ${id}`, detail: 'Why', link: '', sessions: [], ...extra })
const project = (slug: string, extra: object = {}) => ({ slug, name: slug.toUpperCase(), main: true, repo: 'demo-lab/app', board: 'https://github.com/demo-lab/app', needs: [], agents: [], issues_joe: [], issues_agents: [], ...extra })
const report = (projects: object[], extra: object = {}) => ({ projects, unmapped: [], scanned: { mac: 1_766_000_000 }, to_review: 0, ...extra })
const review = (id: string, extra: object = {}) => ({ id, machine: 'mac', title: 'A', project: 'app', status: 'blocked', needs: 'Pick', detail: '', ask: 'Which?', last_activity: 'x', ...extra })
const said = (extra: object = {}) => ({ needs: [], done: [], issues: [], running: [], ...extra })

const write = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8')
const calls = () => read('calls').trim().split('\n')

/** A skill that notes its commands and answers from files, and a Claude that notes its question. */
function install(files: { report: object; review?: object[]; judge?: string; claude?: object }, skillExtra = '') {
  fs.mkdirSync(dir, { recursive: true })
  write('report.json', files.report)
  write('review.json', files.review ?? [])
  write('judge.txt', files.judge ?? '')
  write('claude.json', { is_error: false, total_cost_usd: 0.05, structured_output: files.claude ?? said() })
  write('needs.py', `
import os, sys
here = os.path.dirname(os.path.abspath(__file__)) + '/'
command = sys.argv[1]
open(here + 'calls', 'a').write(' '.join(sys.argv[1:]) + '\\n')
open(here + 'env', 'w').write('\\n'.join(os.environ))
${skillExtra}
if command == 'report': print(open(here + 'report.json').read())
if command == 'review': print(open(here + 'review.json').read())
if command == 'issues-to-judge': print(open(here + 'judge.txt').read())
if command == 'apply': open(here + 'applied.json', 'w').write(sys.stdin.read())
`)
  write('claude', `#!/bin/sh\ncat > "${dir}/question.json"\nprintf '%s\\n' "$@" > "${dir}/claude-args"\npwd > "${dir}/claude-pwd"\necho claude >> "${dir}/calls"\ncat "${dir}/claude.json"\n`)
  fs.chmodSync(path.join(dir, 'claude'), 0o755)
}
async function refresh() {
  expect(lib.startRefresh()).toBe(true)
  await vi.waitFor(() => expect(lib.currentTasks().refreshing).toBeNull(), { timeout: 10_000, interval: 20 })
  return lib.currentTasks()
}
const request = (method: string, at = '', body?: object) =>
  new NextRequest(`http://localhost/api/claude/projects${at}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-projects-'))
  dir = path.join(root, 'claude/skills/project-needs')
  db = new Database(':memory:')
  runMigrations(db)
  Object.assign(state, { role: 'admin', strict: false, db })
  vi.stubEnv('MC_CLAUDE_HOME', path.join(root, 'claude'))
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, 'data'))
  vi.stubEnv('PROJECT_NEEDS_SESSIONS', path.join(root, 'records'))
  vi.stubEnv('MC_CLAUDE_BIN', path.join(dir, 'claude'))
  vi.stubEnv('MC_DISABLE_RATE_LIMIT', '1')
  vi.resetModules()
  delete (globalThis as Record<string, unknown>).__mcProjectNeeds
  lib = await import('@/lib/project-needs')
  route = await import('@/app/api/claude/projects/route')
})
afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('refreshing', () => {
  it('happens only when asked: looking runs nothing', async () => {
    install({ report: report([project('app')]) })
    expect(await (await route.GET(request('GET'))).json()).toMatchObject({ installed: true, report: null, refreshing: null })
    expect(lib.projectsToSend()).toBeUndefined()
    expect(fs.existsSync(path.join(dir, 'calls'))).toBe(false)

    const started = await route.POST(request('POST'))
    expect([started.status, (await started.json()).refreshing]).toEqual([202, 'reading'])
    // A second press while it runs starts nothing.
    expect(lib.startRefresh()).toBe(false)
    await vi.waitFor(() => expect(lib.currentTasks().refreshing).toBeNull(), { timeout: 10_000 })
    const after = calls().length
    expect(calls().filter(c => c === 'scan')).toHaveLength(1)
    expect(lib.currentTasks().report!.projects[0].name).toBe('APP')
    expect(lib.projectsToSend()!.projects[0].name).toBe('APP')
    expect(calls()).toHaveLength(after)
  })

  it('spends nothing on Claude when nothing is new', async () => {
    install({ report: report([project('app')]) })
    expect(await refresh()).toMatchObject({ costUsd: null, error: null })
    expect(calls()).not.toContain('claude')
  })

  it('gives Claude no tools and no settings, an empty folder, and none of this app\'s secrets', async () => {
    vi.stubEnv('SOME_API_KEY', 'x')
    const key = `ghp_${'a'.repeat(36)}`
    install({ report: report([project('app')]), review: [review('local_1', { ask: `Use ${key}?` })] })
    expect(await refresh()).toMatchObject({ costUsd: 0.05, error: null })
    const args = read('claude-args').split('\n')
    for (const flag of ['--tools', '--setting-sources']) expect(args[args.indexOf(flag) + 1]).toBe('')
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']))
    expect(fs.existsSync(read('claude-pwd').trim())).toBe(false)
    expect(read('question.json')).not.toContain(key)
    expect(read('env').split('\n')).not.toContain('SOME_API_KEY')
  })

  it('keeps everything Claude did not mention, and uses nothing it made up', async () => {
    install({
      report: report([
        project('app', { needs: [need(1), need(2, { link: 'https://github.com/demo-lab/app/issues/2', sessions: ['local_0'] }), need(3)] }),
        project('other', { needs: [need(4)] }),
      ]),
      review: [review('local_1', { ask: 'See https://github.com/demo-lab/app/pull/9' })],
      judge: 'demo-lab/app#5 [high] Pick a colour | text\ndemo-lab/app#6 [low] Rename | text',
      claude: said({
        needs: [
          { project: 'app', id: 2, title: 'Need two, changed', detail: '', link: '', sessions: ['local_1', 'local_nobody'] },
          { project: 'app', id: null, title: 'Review the pull request', detail: 'It is small.', link: 'https://github.com/demo-lab/app/pull/9', sessions: ['local_1'] },
          { project: 'app', id: null, title: 'Click this', detail: '', link: 'https://evil.example/', sessions: [] },
          { project: 'nowhere', id: null, title: 'Lost', detail: '', link: '', sessions: [] },
        ],
        done: [3, 4000],
        issues: [
          { repo: 'demo-lab/app', number: 5, needs_owner: true, why: 'Taste' }, { repo: 'demo-lab/app', number: 6, needs_owner: false, why: '' },
          { repo: 'demo-lab/app', number: 77, needs_owner: true, why: '' },
        ],
      }),
    })
    expect((await refresh()).error).toBeNull()
    const applied = JSON.parse(read('applied.json'))
    expect(Object.keys(applied.projects)).toEqual(['app'])
    expect(applied.projects.app).toEqual([
      { title: 'Review the pull request', detail: 'It is small.', link: 'https://github.com/demo-lab/app/pull/9', sessions: ['local_1'] },
      { title: 'Click this', detail: '', link: '', sessions: [] },
      { id: 1, title: 'Need 1', detail: 'Why', link: '', sessions: [] },
      { id: 2, title: 'Need two, changed', detail: '', link: 'https://github.com/demo-lab/app/issues/2', sessions: ['local_0', 'local_1'] },
    ])
    expect(applied.reviewed).toEqual(['local_1'])
    expect(applied.issues.map((i: { number: number; needs_joe: boolean }) => [i.number, i.needs_joe])).toEqual([[5, true], [6, false]])
  })

  it('still shows what was read when Claude fails, and changes no list', async () => {
    install({ report: report([project('app', { needs: [need(1)] })]), review: [review('local_1')] })
    write('claude.json', 'not JSON: secret text')
    const now = await refresh()
    expect(now).toMatchObject({ error: 'claude', costUsd: null })
    expect(now.report!.projects[0].needs[0].title).toBe('Need 1')
    expect(calls().some(c => c.startsWith('apply'))).toBe(false)
  })

  it('works without GitHub, and keeps the last refresh when the skill itself fails', async () => {
    install({ report: report([project('app')]) }, "if command in ('issues', 'pull'): sys.exit(1)")
    expect((await refresh()).error).toBeNull()
    write('needs.py', "import sys; print('secret text', file=sys.stderr); sys.exit(1)")
    const now = await refresh()
    expect(now.error).toBe('skill')
    expect(now.report!.projects[0].name).toBe('APP')
  })

  it('counts what is new without asking Claude', async () => {
    install({ report: report([project('app')]), review: [review('local_1'), review('local_2')] })
    const { GET } = await import('@/app/api/claude/projects/new/route')
    expect(await (await GET(request('GET', '/new'))).json()).toEqual({ count: 2 })
    expect(calls()).toEqual(['scan', 'review --json'])
  })
})

describe('what is kept', () => {
  const working = (summary: string, detail = '') => said({ running: [{ id: 'local_1', summary, detail }, { id: 'local_9', summary: 'Not running', detail: '' }] })
  const busy = (running = 1) => report([project('app', { agents: [agent('local_1', 'Cache', running), agent('local_2', 'Quiet', 0)] })])

  it('one row for each piece of work, for good', async () => {
    const { findWork } = await import('@/lib/project-needs/store')
    install({ report: busy(), claude: working('Builds the cache.', 'Tests come next.') })
    const [first] = (await refresh()).report!.projects[0].working
    expect(first).toMatchObject({ title: 'Cache', machine: 'mac', summary: 'Builds the cache.' })

    await refresh()
    expect(JSON.parse(read('question.json')).running[0].before).toBe('Builds the cache.')
    expect((await refresh()).report!.projects[0].working[0].id).toBe(first.id)

    install({ report: busy(), claude: working('Writes the docs.') })
    const [second] = (await refresh()).report!.projects[0].working
    expect(second.id).not.toBe(first.id)
    expect(findWork(first.id)).toMatchObject({ running: true, project: 'APP', entry: { summary: 'Builds the cache.', detail: 'Tests come next.' } })
    expect(findWork(second.id)!.history.map(h => h.summary)).toEqual(['Writes the docs.', 'Builds the cache.'])

    install({ report: busy(0) })
    expect((await refresh()).report!.projects[0].working).toEqual([])
    expect(findWork(second.id)).toMatchObject({ running: false, entry: { summary: 'Writes the docs.' } })
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_reports').get()).toEqual({ n: 5 })
  })

  it('a need keeps its page after it is gone from the list', async () => {
    const { GET } = await import('@/app/api/claude/projects/needs/[id]/route')
    const ask = async (id: string) => GET(request('GET', `/needs/${id}`), { params: Promise.resolve({ id }) })
    install({ report: report([project('app', { needs: [need(7, { sessions: ['local_1'] })], agents: [agent('local_1', 'Asker', 0)], issues_joe: [issue(1)] })]) })
    await refresh()
    expect(await (await ask('7')).json()).toMatchObject({
      open: true, need: { title: 'Need 7', agents: [{ title: 'Asker', machine: 'mac' }] }, project: { name: 'APP', issuesForYou: [{ ref: '#1', body: 'The text' }] },
    })
    install({ report: report([project('app')]) })
    await refresh()
    expect(await (await ask('7')).json()).toMatchObject({ open: false, need: { title: 'Need 7' } })
    expect([(await ask('8')).status, (await ask('7 OR 1=1')).status]).toEqual([404, 404])
  })

  it('reads what a running agent was asked and said from its transcript', async () => {
    const { readExcerpts } = await import('@/lib/project-needs/excerpts')
    fs.mkdirSync(path.join(root, 'records/a/b'), { recursive: true })
    fs.writeFileSync(path.join(root, 'records/a/b/local_1.json'), JSON.stringify({ cliSessionId: 'abc-1' }))
    fs.mkdirSync(path.join(root, 'claude/projects/-demo'), { recursive: true })
    const line = (type: string, content: unknown, extra = {}) => JSON.stringify({ type, message: { content }, ...extra })
    fs.writeFileSync(path.join(root, 'claude/projects/-demo/abc-1.jsonl'), [
      line('user', 'Old question'), line('user', '<system-reminder>hidden</system-reminder> Build the cache'),
      line('user', [{ type: 'tool_result', content: 'tool output' }]), line('assistant', [{ type: 'text', text: 'Started.' }]),
      line('assistant', [{ type: 'text', text: 'From a helper' }], { isSidechain: true }), '{"cut',
    ].join('\n'))
    expect(readExcerpts(['local_1', 'local_2'])).toEqual(new Map([['local_1', { asked: 'Build the cache', said: 'Started.' }]]))
  })

  it('the order of the projects', async () => {
    const { PUT } = await import('@/app/api/claude/projects/order/route')
    expect((await PUT(request('PUT', '/order', { order: ['b', 'a', 'b'] }))).status).toBe(200)
    expect(lib.currentTasks().order).toEqual(['b', 'a'])
    expect((await PUT(request('PUT', '/order', { order: [1] }))).status).toBe(400)
    expect(inOrder([{ id: 'a' }, { id: 'x' }, { id: 'b' }, { id: 'y' }], ['b', 'gone', 'a']).map(p => p.id)).toEqual(['b', 'a', 'x', 'y'])
  })
})

describe('the text', () => {
  it('names an issue by its number only', () => {
    expect(issueNumber('https://github.com/demo-lab/app/issues/12')).toBe('#12')
    expect(issueNumber('https://github.com/demo-lab/app/pull/7#issuecomment-1')).toBe('#7')
    for (const other of ['https://github.com/demo-lab/app', 'https://github.com/demo-lab/app/blob/main/a.md', 'https://example.com/a/b/issues/1']) {
      expect(issueNumber(other)).toBeNull()
    }
  })

  it('is cut at 151 characters', () => {
    expect(clip('x'.repeat(151))).toBe('x'.repeat(151))
    expect([...clip('🙂'.repeat(152))]).toHaveLength(151)
    expect(clip('🙂'.repeat(152)).endsWith('🙂…')).toBe(true)
  })

  it('has no keys, paths, control characters, or links that are not plain https', async () => {
    const key = `ghp_${'a'.repeat(36)}`
    install({ report: report([project('app', {
      board: 'javascript:alert(1)',
      needs: [
        need(1, { title: `Use ${key}\nnow`, detail: 'See /Users/demo/private/notes.md and https://github.com/demo-lab/app/pull/3', link: 'https://example.com/?token=abc' }),
        need(2, { title: 'x'.repeat(2000), detail: 'y'.repeat(5000), link: 'http://example.com/' }),
      ],
    })]) })
    const [made] = (await refresh()).report!.projects
    const all = JSON.stringify(db.prepare('SELECT * FROM project_reports, project_needs_seen').all())
    for (const hidden of [key, '/Users/', 'token=']) expect(all).not.toContain(hidden)
    expect(made.link).toBeNull()
    expect(made.needs[0].detail).toBe('See [path] and https://github.com/demo-lab/app/pull/3')
    expect(made.needs[1]).toMatchObject({ title: 'x'.repeat(300), detail: 'y'.repeat(600), link: null })
  })

  it('fits the sync\'s limits, and leaves out projects off the main list first', () => {
    const big = (id: string, main: boolean): ProjectReport['projects'][number] => ({
      id, name: id, main, link: null, issuesForYou: [], issuesForAgents: [], working: [],
      needs: Array.from({ length: 20 }, (_, i) => ({ id: i, title: 'n'.repeat(300), detail: 'd'.repeat(600), link: null, agents: [] })),
    })
    const made = lib.toProjectNeeds({ machines: [], toReview: 0, working: [], projects: [...Array.from({ length: 50 }, (_, i) => big(`Side ${i}`, false)), big('Main', true)] }, ['Side 3'])
    expect(JSON.stringify(made).length).toBeLessThanOrEqual(400_000)
    expect([made.projects[0].name, made.projects.at(-1)!.name]).toEqual(['Side 3', 'Main'])
  })
})

describe('who may ask', () => {
  it('lets a viewer look but not refresh, and nobody in a strict workspace', async () => {
    install({ report: report([project('app')]) })
    state.role = 'viewer'
    expect((await route.GET(request('GET'))).status).toBe(200)
    expect((await route.POST(request('POST'))).status).toBe(403)
    state.role = 'none'
    expect((await route.GET(request('GET'))).status).toBe(403)
    Object.assign(state, { role: 'admin', strict: true })
    expect((await route.GET(request('GET'))).status).toBe(403)
    expect((await route.POST(request('POST'))).status).toBe(403)
    expect(fs.existsSync(path.join(dir, 'calls'))).toBe(false)
  })

  it('says when the skill is missing', async () => {
    expect((await route.POST(request('POST'))).status).toBe(409)
    expect(lib.currentTasks().installed).toBe(false)
    expect(lib.projectsToSend()).toBeNull()
  })
})
