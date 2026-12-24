// @vitest-environment node
// What gives lasting access, or changes who may sign in, is refused to keys. All data is made up.
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { runMigrations } from '@/lib/migrations'

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast: vi.fn(), on: vi.fn(), emit: vi.fn() } }))
vi.mock('@/lib/security-events', () => ({ logSecurityEvent: vi.fn() }))
vi.mock('@/lib/rate-limit', () => ({
  identitySecurityMutationLimiter: () => null,
  mutationLimiter: () => null,
  osUserProvisionLimiter: () => null,
}))

const GLOBAL_KEY = 'made-up-global-key'
const AGENT_KEY = `mca_${'a'.repeat(48)}`
const REFUSAL = 'Sign in as an admin. API and agent keys cannot do this.'

let db: Database.Database
let users: typeof import('@/app/api/auth/users/route')
let accessRequests: typeof import('@/app/api/auth/access-requests/route')
let rotate: typeof import('@/app/api/tokens/rotate/route')
let agentKeys: typeof import('@/app/api/agents/[id]/keys/route')
let settings: typeof import('@/app/api/settings/route')
let osUsers: typeof import('@/app/api/super/os-users/route')
let admin: Record<string, string>
let otherId: number
let agentId: number

beforeEach(async () => {
  db = new Database(':memory:')
  runMigrations(db)
  state.db = db
  vi.stubEnv('API_KEY', GLOBAL_KEY)
  vi.resetModules()
  const auth = await import('@/lib/auth')
  users = await import('@/app/api/auth/users/route')
  accessRequests = await import('@/app/api/auth/access-requests/route')
  rotate = await import('@/app/api/tokens/rotate/route')
  agentKeys = await import('@/app/api/agents/[id]/keys/route')
  settings = await import('@/app/api/settings/route')
  osUsers = await import('@/app/api/super/os-users/route')

  const boss = auth.createUser('demo-admin', 'made-up-password-1', 'Demo Admin', 'admin')
  admin = { cookie: `mc-session=${auth.createSession(boss.id).token}` }
  otherId = auth.createUser('demo-viewer', 'made-up-password-2', 'Demo Viewer', 'viewer').id
  agentId = Number(db.prepare("INSERT INTO agents (name, role, workspace_id) VALUES ('demo-agent', 'coder', 1)").run().lastInsertRowid)
  db.prepare('INSERT INTO agent_api_keys (agent_id, workspace_id, name, key_hash, key_prefix, scopes) VALUES (?, 1, ?, ?, ?, ?)')
    .run(agentId, 'demo', createHash('sha256').update(AGENT_KEY).digest('hex'), AGENT_KEY.slice(0, 12), '["admin"]')
  db.prepare("INSERT INTO access_requests (id, email, provider_user_id) VALUES (1, 'demo@example.com', 'demo-sub')").run()
})

afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
})

const request = (path: string, method: string, headers: Record<string, string>, body?: unknown) =>
  new NextRequest(`http://localhost${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) })

/** Every change that keys may not make. */
const changes = (who: Record<string, string>) => ({
  'create a user': () => users.POST(request('/api/auth/users', 'POST', who, { username: 'new-one', password: 'made-up-password-3', role: 'admin' })),
  'change a user': () => users.PUT(request('/api/auth/users', 'PUT', who, { id: otherId, role: 'admin', password: 'made-up-password-4' })),
  'delete a user': () => users.DELETE(request('/api/auth/users', 'DELETE', who, { id: otherId })),
  'approve an access request': () => accessRequests.POST(request('/api/auth/access-requests', 'POST', who, { request_id: 1, action: 'approve', role: 'admin' })),
  'reject an access request': () => accessRequests.POST(request('/api/auth/access-requests', 'POST', who, { request_id: 1, action: 'reject' })),
  'rotate the global key': () => rotate.POST(request('/api/tokens/rotate', 'POST', who)),
  'make an agent key': () => agentKeys.POST(request(`/api/agents/${agentId}/keys`, 'POST', who, { scopes: ['admin'] }), { params: Promise.resolve({ id: String(agentId) }) }),
  'set the global key hash': () => settings.PUT(request('/api/settings', 'PUT', who, { settings: { 'general.site_name': 'Demo', 'security.api_key_hash': 'f'.repeat(64) } })),
  'reset the global key hash': () => settings.DELETE(request('/api/settings', 'DELETE', who, { key: 'security.api_key_hash' })),
  'reset it with the key in a list': () => settings.DELETE(request('/api/settings', 'DELETE', who, { key: ['security.api_key_hash'] })),
})

/** The routes that queue, approve and run provisioning jobs. A job can create an OS user. */
const jobRoutes: Array<[string, (who: Record<string, string>) => Promise<Response>]> = [
  ['tenants', async who => (await import('@/app/api/super/tenants/route')).POST(request('/api/super/tenants', 'POST', who, {}))],
  ['provision-jobs', async who => (await import('@/app/api/super/provision-jobs/route')).POST(request('/api/super/provision-jobs', 'POST', who, {}))],
  ['provision-jobs/ID', async who => (await import('@/app/api/super/provision-jobs/[id]/route')).POST(request('/api/super/provision-jobs/999', 'POST', who, { action: 'approve' }), noSuchId)],
  ['provision-jobs/ID/run', async who => (await import('@/app/api/super/provision-jobs/[id]/run/route')).POST(request('/api/super/provision-jobs/999/run', 'POST', who, {}), noSuchId)],
  ['tenants/ID/decommission', async who => (await import('@/app/api/super/tenants/[id]/decommission/route')).POST(request('/api/super/tenants/999/decommission', 'POST', who, {}), noSuchId)],
]
const noSuchId = { params: Promise.resolve({ id: '999' }) }

const snapshot = () => JSON.stringify([
  'SELECT id, username, role, password_hash, is_approved FROM users',
  'SELECT key, value FROM settings',
  'SELECT key_hash, revoked_at FROM agent_api_keys',
  'SELECT status FROM access_requests',
].map(sql => db.prepare(sql).all()))

describe.each([
  ['the global API key', { 'x-api-key': GLOBAL_KEY }],
  ['an agent key with the admin scope', { 'x-api-key': AGENT_KEY }],
])('%s', (_name, key) => {
  it.each(Object.keys(changes({})) as Array<keyof ReturnType<typeof changes>>)('may not %s', async change => {
    const before = snapshot()
    const response = await changes(key)[change]()
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: REFUSAL })
    expect(snapshot()).toBe(before)
  })

  it('may not create an OS user', async () => {
    const response = await osUsers.POST(request('/api/super/os-users', 'POST', key, {}))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: REFUSAL })
  })

  it.each(jobRoutes)('may not use %s', async (_path, post) => {
    const response = await post(key)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: REFUSAL })
  })

  it('may still read', async () => {
    const reads = [
      await users.GET(request('/api/auth/users', 'GET', key)),
      await accessRequests.GET(request('/api/auth/access-requests', 'GET', key)),
      await rotate.GET(request('/api/tokens/rotate', 'GET', key)),
      await agentKeys.GET(request(`/api/agents/${agentId}/keys`, 'GET', key), { params: Promise.resolve({ id: String(agentId) }) }),
      await settings.GET(request('/api/settings', 'GET', key)),
    ]
    expect(reads.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
  })

  it('may still change other settings', async () => {
    const response = await settings.PUT(request('/api/settings', 'PUT', key, { settings: { 'general.site_name': 'Demo' } }))
    expect(response.status).toBe(200)
  })
})

describe('a signed-in admin', () => {
  it('may make each change', async () => {
    for (const change of ['create a user', 'change a user', 'delete a user', 'approve an access request', 'make an agent key',
      'set the global key hash', 'reset the global key hash', 'rotate the global key'] as const) {
      const response = await changes(admin)[change]()
      expect([200, 201], change).toContain(response.status)
    }
  })

  it('gets as far as the input check when creating an OS user', async () => {
    expect((await osUsers.POST(request('/api/super/os-users', 'POST', admin, {}))).status).toBe(400)
  })

  it.each(jobRoutes)('gets past the check on %s', async (_path, post) => {
    expect([400, 404]).toContain((await post(admin)).status)
  })
})
