// @vitest-environment node
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { runMigrations } from '@/lib/migrations'

const state = vi.hoisted(() => {
  process.env.MC_SYNC_SECRET_STORE = 'file'
  process.env.MISSION_CONTROL_DATA_DIR = `${process.env.TMPDIR || '/tmp'}/mc-sync-receive-${process.pid}`
  return { db: null as unknown, audit: [] as unknown[] }
})
vi.mock('@/lib/db', () => ({
  getDatabase: () => state.db,
  logAuditEvent: (event: unknown) => state.audit.push(event),
}))

const GLOBAL_KEY = 'test-global-key'
let db: Database.Database
let updates: typeof import('@/app/api/sync/updates/route')
let computers: typeof import('@/app/api/sync/computers/route')
let settingsRoute: typeof import('@/app/api/sync/settings/route')
let runRoute: typeof import('@/app/api/sync/run/route')
let previewRoute: typeof import('@/app/api/sync/preview/route')
let receive: typeof import('@/lib/sync/receive')
let auth: typeof import('@/lib/auth')

beforeEach(async () => {
  db = new Database(':memory:')
  runMigrations(db)
  state.db = db
  state.audit = []
  vi.stubEnv('MC_SYNC_RECEIVE', '1')
  vi.stubEnv('API_KEY', GLOBAL_KEY)
  // Rate limits live in the modules, so each test gets its own.
  vi.resetModules()
  updates = await import('@/app/api/sync/updates/route')
  computers = await import('@/app/api/sync/computers/route')
  settingsRoute = await import('@/app/api/sync/settings/route')
  runRoute = await import('@/app/api/sync/run/route')
  previewRoute = await import('@/app/api/sync/preview/route')
  receive = await import('@/lib/sync/receive')
  auth = await import('@/lib/auth')
})

afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
})

const usage = { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 100, cacheWrite1h: 0, webSearches: 0, fast: false, usOnly: false }
const response = (id: string, extra: object = {}) =>
  ({ id, sessionId: 's1', subagent: false, at: 1_790_000_000_000, model: 'claude-sonnet-5-6', usage, skill: null, task: null, ...extra })
const session = (id = 's1', extra: object = {}) => ({
  id, title: 'Made-up title', project: 'demo-app', model: 'claude-sonnet-5-6',
  startedAt: 1, lastActivityAt: 2, status: 'idle', subagents: 0, needsInput: false, unread: false, ...extra,
})
const claim = (id = 'c1', extra: object = {}) => ({
  id, sessionId: 's1', kind: 'pr_merged', result: 'confirmed', claimedAt: 3, reason: 'GitHub shows it was merged.',
  evidenceUrl: 'https://github.com/demo-lab/app/pull/1', dismissed: false, ...extra,
})
const body = (parts: { responses?: unknown[]; sessions?: unknown[]; claims?: unknown[] } & Record<string, unknown> = {}) =>
  ({ version: 4, responses: [], sessions: [], claims: [], ...parts })

const send = (key: string | null, payload: unknown, headers: Record<string, string> = {}) =>
  updates.POST(new NextRequest('http://127.0.0.1/api/sync/updates', {
    method: 'POST',
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  }))

const add = (name = 'Demo laptop') => receive.addComputer(name)!
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
const rows = () => ['sync_responses', 'sync_sessions', 'sync_claims'].map(t => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all())

describe('receiving is off unless asked for', () => {
  it.each(['', '0', 'true'])('answers 404 with MC_SYNC_RECEIVE=%j, even to a good key', async value => {
    const { key } = add()
    vi.stubEnv('MC_SYNC_RECEIVE', value)
    expect((await send(key, body())).status).toBe(404)
  })
})

describe('what is accepted', () => {
  it('stores a full update', async () => {
    const { key } = add()
    const res = await send(key, body({ responses: [response('m1')], sessions: [session()], claims: [claim()] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, version: 4, received: { responses: 1, sessions: 1, claims: 1 } })
    expect(receive.listComputers().total).toMatchObject({ sessions: 1, claimsConfirmed: 1, claimsTotal: 1 })
  })

  const privateFields: Array<[string, string, string]> = [
    ...['prompt', 'reply', 'content', 'command', 'fileContents', 'cwd', 'path', 'userName', 'env', 'cost', 'gitBranch']
      .map(field => ['responses', field, 'x'] as [string, string, string]),
    ...['lastUserPrompt', 'projectPath', 'cwd', 'gitBranch', 'filePath', 'user', 'cost'].map(field => ['sessions', field, 'x'] as [string, string, string]),
    ...['sentence', 'cwd', 'target', 'path', 'mentionedRepos'].map(field => ['claims', field, 'x'] as [string, string, string]),
  ]
  const item = { responses: response('m1'), sessions: session(), claims: claim() } as Record<string, object>

  it.each(privateFields)('refuses %s with the field %s', async (list, field, value) => {
    const { key } = add()
    const res = await send(key, body({ responses: [response('m0')], [list]: [{ ...item[list], [field]: value }] }))
    expect(res.status).toBe(400)
    expect(count('sync_responses') + count('sync_sessions') + count('sync_claims')).toBe(0)
  })

  it.each([
    ['another top-level field', body({ computer: 'x' })],
    ['a field inside usage', body({ responses: [response('m1', { usage: { ...usage, prompt: 'x' } })] })],
    ['another version', { ...body(), version: 5 }],
    ['a missing list', { version: 4, responses: [], sessions: [] }],
    ['a missing field', body({ sessions: [{ id: 's1' }] })],
    ['a number sent as text', body({ responses: [response('m1', { at: '5' })] })],
    ['negative tokens', body({ responses: [response('m1', { usage: { ...usage, input: -1 } })] })],
    ['an ID with a path', body({ responses: [response('/Users/demo/a.jsonl#1')] })],
    ['a model over 120 characters', body({ responses: [response('m1', { model: 'm'.repeat(121) })] })],
    ['a skill over 120 characters', body({ responses: [response('m1', { skill: 's'.repeat(121) })] })],
    ['a skill that is a path', body({ responses: [response('m1', { skill: '/Users/demo/x' })] })],
    ['a project over 120 characters', body({ sessions: [session('s1', { project: 'p'.repeat(121) })] })],
    ['a project that is a path', body({ sessions: [session('s1', { project: 'projects/demo' })] })],
    ['a title over 200 characters', body({ sessions: [session('s1', { title: 't'.repeat(201) })] })],
    ['an unknown status', body({ sessions: [session('s1', { status: 'busy' })] })],
    ['a reason with a path', body({ claims: [claim('c1', { reason: 'No file at /Users/demo/notes.md.' })] })],
    ['a link to another site', body({ claims: [claim('c1', { evidenceUrl: 'https://example.com/x' })] })],
    ['a link without https', body({ claims: [claim('c1', { evidenceUrl: 'http://github.com/a/b' })] })],
    ['a link with a sign-in part', body({ claims: [claim('c1', { evidenceUrl: 'https://me:pw@github.com/a/b' })] })],
    ['more than 1,000 items', body({ responses: Array.from({ length: 600 }, (_, i) => response(`m${i}`)), claims: Array.from({ length: 401 }, (_, i) => claim(`c${i}`)) })],
  ])('refuses %s', async (_what, payload) => {
    const { key } = add()
    expect((await send(key, payload)).status).toBe(400)
    expect(count('sync_responses') + count('sync_sessions') + count('sync_claims')).toBe(0)
  })

  it('says when the sender uses another version of the format', async () => {
    const { key } = add()
    const res = await send(key, { ...body(), version: 1 })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'version', field: 'version', error: expect.stringContaining('Update the older') })
  })

  it('takes exactly 1,000 items', async () => {
    const { key } = add()
    expect((await send(key, body({ responses: Array.from({ length: 1000 }, (_, i) => response(`m${i}`)) }))).status).toBe(200)
  })

  it('does not echo what was sent', async () => {
    const { key } = add()
    const res = await send(key, body({ claims: [claim('c1', { sentence: 'private words' })] }))
    expect(await res.text()).not.toContain('private words')
  })

  it('refuses a body over 4 MB, with or without a length header', async () => {
    const { key } = add()
    const big = JSON.stringify(body()) + ' '.repeat(4 * 1024 * 1024)
    expect((await send(key, big)).status).toBe(413)
    expect((await send(key, '{}', { 'content-length': String(5 * 1024 * 1024) })).status).toBe(413)
  })

  it('refuses a body that is not JSON', async () => {
    const { key } = add()
    expect((await send(key, 'hello')).status).toBe(400)
  })

  it('limits requests for each computer on its own', async () => {
    const first = add('One')
    const second = add('Two')
    for (let i = 0; i < 120; i++) expect((await send(first.key, body())).status).toBe(200)
    expect((await send(first.key, body())).status).toBe(429)
    expect((await send(second.key, body())).status).toBe(200)
  })

  it('limits wrong keys without slowing right ones', async () => {
    const { key } = add()
    const wrong = `mcs_${'a'.repeat(43)}`
    for (let i = 0; i < 20; i++) expect((await send(wrong, body())).status).toBe(401)
    expect((await send(wrong, body())).status).toBe(429)
    expect((await send(key, body())).status).toBe(200)
  })

  it('stores nothing when one part fails', async () => {
    const { id, key } = add()
    db.exec("CREATE TRIGGER fail_claims BEFORE INSERT ON sync_claims BEGIN SELECT RAISE(ABORT, 'test'); END")
    const res = await send(key, body({ responses: [response('m1')], sessions: [session()], claims: [claim()] }))
    expect(res.status).toBe(500)
    expect(count('sync_responses') + count('sync_sessions')).toBe(0)
    expect(db.prepare('SELECT last_sync_at FROM sync_computers WHERE id = ?').get(id)).toEqual({ last_sync_at: null })
  })
})

describe('one row for each ID', () => {
  const full = () => body({ responses: [response('m1')], sessions: [session()], claims: [claim()] })

  it('changes nothing when the same thing is sent twice', async () => {
    const { key } = add()
    await send(key, full())
    const before = [rows(), receive.listComputers().total]
    await send(key, full())
    expect([rows(), receive.listComputers().total]).toEqual(before)
  })

  it('counts a response from two computers once, for the first', async () => {
    const first = add('One')
    const second = add('Two')
    await send(first.key, body({ responses: [response('m1')] }))
    await send(second.key, body({ responses: [response('m1'), response('m2')] }))
    const { computers: list, total } = receive.listComputers()
    // Sonnet 5.6: 1000 in at $2, 500 out at $10, 2000 cache read at $0.10, 100 cache write at $2.50 per million.
    const one = (1000 * 2 + 500 * 10 + 2000 * 0.1 + 100 * 2.5) / 1_000_000
    expect(list.map(c => c.cost)).toEqual([expect.closeTo(one, 12), expect.closeTo(one, 12)])
    expect(total.cost).toBeCloseTo(2 * one, 12)
  })

  it("does not let a computer change another computer's rows", async () => {
    const first = add('One')
    const second = add('Two')
    await send(first.key, full())
    const before = rows()
    await send(second.key, body({
      responses: [response('m1', { model: 'claude-opus-5-6', sessionId: 's9' })],
      sessions: [session('s1', { title: 'Taken over' })],
      claims: [claim('c1', { result: 'contradicted' })],
    }))
    expect(rows()).toEqual(before)
  })

  it('replaces an older version from the same computer', async () => {
    const { key } = add()
    await send(key, full())
    await send(key, body({
      responses: [response('m1', { usage: { ...usage, output: 900 } })],
      sessions: [session('s1', { title: 'New title', status: 'asleep' })],
      claims: [claim('c1', { result: 'contradicted' })],
    }))
    expect(db.prepare('SELECT title, status FROM sync_sessions').get()).toEqual({ title: 'New title', status: 'asleep' })
    expect(receive.listComputers().total).toMatchObject({ claimsConfirmed: 0, claimsTotal: 1, sessions: 1 })
    expect(count('sync_responses')).toBe(1)
  })

  it('leaves claims marked "Not a claim" out of the count', async () => {
    const { key } = add()
    await send(key, body({ claims: [claim('c1'), claim('c2', { dismissed: true })] }))
    expect(receive.listComputers().total).toMatchObject({ claimsConfirmed: 1, claimsTotal: 1 })
  })
})

describe('keys', () => {
  it('are long, random and stored only as a hash', () => {
    const first = add('One')
    const second = add('Two')
    expect(first.key).toMatch(/^mcs_[A-Za-z0-9_-]{43}$/)
    expect(first.key).not.toBe(second.key)
    expect(JSON.stringify(db.prepare('SELECT * FROM sync_computers').all())).not.toContain(first.key.slice(4))
    expect(receive.addComputer('One')).toBeNull()
  })

  it('stop working when cancelled, one at a time', async () => {
    const first = add('One')
    const second = add('Two')
    expect(receive.cancelKey(first.id)).toBe(true)
    expect(receive.cancelKey(first.id)).toBe(false)
    expect((await send(first.key, body())).status).toBe(401)
    expect((await send(second.key, body())).status).toBe(200)
  })

  it('can be replaced, keeping what the computer sent', async () => {
    const { id, key } = add()
    await send(key, body({ sessions: [session()] }))
    const next = receive.replaceKey(id)!
    expect((await send(key, body())).status).toBe(401)
    expect((await send(next, body())).status).toBe(200)
    expect(receive.listComputers().computers[0].sessions).toBe(1)
  })

  it('of other kinds and sessions are refused on the receiving route', async () => {
    add()
    const user = auth.createUser('demo-admin', 'a-long-made-up-password', 'Demo', 'admin')
    const { token } = auth.createSession(user.id)
    db.prepare("INSERT INTO agents (name, role, workspace_id) VALUES ('demo-agent', 'worker', 1)").run()
    const agentKey = `mca_${'ab'.repeat(24)}`
    db.prepare('INSERT INTO agent_api_keys (agent_id, workspace_id, name, key_hash, key_prefix, scopes) VALUES (1, 1, ?, ?, ?, ?)')
      .run('k', auth.hashApiKey(agentKey), 'mca_abab', '["admin"]')
    // Each of these does sign in elsewhere.
    expect(auth.getUserFromRequest(new Request('http://x', { headers: { 'x-api-key': agentKey } }))).not.toBeNull()

    expect((await send(GLOBAL_KEY, body())).status).toBe(401)
    expect((await send(agentKey, body())).status).toBe(401)
    expect((await send(null, body(), { 'x-api-key': GLOBAL_KEY })).status).toBe(401)
    expect((await send(null, body(), { cookie: `mc-session=${token}` })).status).toBe(401)
    expect((await send(null, body(), { cookie: `__Host-mc-session=${token}` })).status).toBe(401)
  })

  it('of a computer are refused everywhere else', async () => {
    const { key } = add()
    const { proxy } = await import('@/proxy')
    const through = (path: string, headers: Record<string, string>) =>
      proxy(new NextRequest(`http://127.0.0.1${path}`, { method: 'POST', headers: { host: '127.0.0.1', ...headers } })).status

    for (const path of ['/api/claude/claims', '/api/settings', '/api/sync/computers', '/api/sync/settings', '/api/sync/run', '/api/sync/updates/x', '/api/sync/updatesx', '/api/tasks']) {
      expect(through(path, { authorization: `Bearer ${key}` }), path).toBe(401)
      expect(through(path, { 'x-api-key': key }), path).toBe(401)
    }
    expect(through('/api/sync/updates', { authorization: `Bearer ${key}` })).toBe(200)
    // And route auth doesn't know it either, whatever the proxy does.
    expect(auth.getUserFromRequest(new Request('http://x', { headers: { authorization: `Bearer ${key}` } }))).toBeNull()
    expect(auth.getUserFromRequest(new Request('http://x', { headers: { 'x-api-key': key } }))).toBeNull()
  })
})

describe('who can manage computers and settings', () => {
  const request = (path: string, method: string, headers: Record<string, string>, payload?: unknown) =>
    new NextRequest(`http://127.0.0.1${path}`, { method, headers, ...(payload ? { body: JSON.stringify(payload) } : {}) })
  const signIn = (role: 'admin' | 'viewer' | 'operator') => {
    const user = auth.createUser(`demo-${role}`, 'a-long-made-up-password', 'Demo', role)
    return { cookie: `mc-session=${auth.createSession(user.id).token}` }
  }

  it('lets a signed-in admin add a computer and cancel its key, and logs both without the key', async () => {
    const admin = signIn('admin')
    const res = await computers.POST(request('/api/sync/computers', 'POST', admin, { action: 'add', name: 'Demo desktop' }))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const { id, key } = await res.json()
    expect((await computers.POST(request('/api/sync/computers', 'POST', admin, { action: 'add', name: 'Demo desktop' }))).status).toBe(409)
    expect((await computers.POST(request('/api/sync/computers', 'POST', admin, { action: 'cancel', id }))).status).toBe(200)
    expect(state.audit.map(e => (e as { action: string }).action)).toEqual(['sync_computer_added', 'sync_computer_key_cancelled'])
    expect(JSON.stringify(state.audit)).not.toContain(key.slice(4))
    const list = await computers.GET(request('/api/sync/computers', 'GET', admin))
    expect(await list.text()).not.toContain('mcs_')
  })

  it('refuses viewers, operators, agent keys and the global key', async () => {
    const who: Array<[string, Record<string, string>, number]> = [
      ['nobody', {}, 401],
      ['viewer', signIn('viewer'), 403],
      ['operator', signIn('operator'), 403],
      ['global key', { 'x-api-key': GLOBAL_KEY }, 403],
      ['admin session acting for an agent', { ...signIn('admin'), 'x-agent-name': 'demo-agent' }, 403],
    ]
    for (const [name, headers, status] of who) {
      const results = [
        await computers.POST(request('/api/sync/computers', 'POST', headers, { action: 'add', name: 'x' })),
        await settingsRoute.GET(request('/api/sync/settings', 'GET', headers)),
        await settingsRoute.PUT(request('/api/sync/settings', 'PUT', headers, { address: 'https://example.com' })),
        await runRoute.POST(request('/api/sync/run', 'POST', headers)),
        await previewRoute.GET(request('/api/sync/preview', 'GET', headers)),
      ]
      expect(results.map(r => r.status), name).toEqual([status, status, status, status, status])
    }
    expect(count('sync_computers')).toBe(0)
    expect(count('sync_state')).toBe(0)
  })

  it('lets a viewer see the computers', async () => {
    add()
    const res = await computers.GET(request('/api/sync/computers', 'GET', signIn('viewer')))
    expect((await res.json()).computers).toHaveLength(1)
  })

  it('has no computer management when receiving is off', async () => {
    vi.stubEnv('MC_SYNC_RECEIVE', '')
    const admin = signIn('admin')
    expect(await (await computers.GET(request('/api/sync/computers', 'GET', admin))).json()).toEqual({ receiving: false })
    expect((await computers.POST(request('/api/sync/computers', 'POST', admin, { action: 'add', name: 'x' }))).status).toBe(404)
  })

  it('saves settings, never answers with the key, and logs a new address', async () => {
    const admin = signIn('admin')
    const key = `mcs_${'k'.repeat(43)}`
    const put = (payload: unknown) => settingsRoute.PUT(request('/api/sync/settings', 'PUT', admin, payload))
    const saved = await put({ address: 'https://hub.example.com/', key, intervalMinutes: 15, serviceToken: { clientId: 'demo.access', clientSecret: 'demo-secret' } })
    const answer = await saved.text()
    expect(JSON.parse(answer)).toMatchObject({ address: 'https://hub.example.com', intervalMinutes: 15, keySet: true, serviceTokenSet: true })
    expect(answer).not.toContain(key)
    expect(answer).not.toContain('demo-secret')
    expect(state.audit).toEqual([expect.objectContaining({ action: 'sync_address_changed', detail: { address: 'https://hub.example.com' } })])
    expect(JSON.stringify(db.prepare('SELECT * FROM sync_state').all())).not.toContain(key)

    for (const bad of [{ address: 'http://hub.example.com' }, { address: 'http://127.0.0.1:3232' }, { key: 'mc_abc' }, { intervalMinutes: 1 }, { extra: 1 },
      { serviceToken: { clientId: 'a b', clientSecret: 'x' } }, { serviceToken: { Authorization: 'x' } }]) {
      expect((await put(bad)).status, JSON.stringify(bad)).toBe(400)
    }

    // A new address must not be sent the key made for the old one.
    expect(await (await put({ address: 'https://other.example.com' })).json()).toMatchObject({ keySet: false, serviceTokenSet: false })
  })
})
