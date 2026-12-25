// @vitest-environment node
// Who may do what through the off switch's routes, against a made-up Claude home.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({ role: 'admin', id: 1, agent: null as string | null, strict: false }))
const audit = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ getDatabase: vi.fn(), logAuditEvent: audit }))
vi.mock('@/lib/auth', () => ({
  requireRole: (_: unknown, needed: string) => {
    const order = ['viewer', 'operator', 'admin']
    return order.indexOf(state.role) >= order.indexOf(needed)
      ? { user: { id: state.id, username: 'demo', role: state.role, agent_name: state.agent, workspace_id: 1 } }
      : { error: 'Requires more', status: 403 }
  },
}))
vi.mock('@/lib/workspace-isolation', async () => {
  const { NextResponse } = await import('next/server')
  return { denyUnscopedResourceForStrictWorkspace: () => (state.strict ? NextResponse.json({ error: 'no' }, { status: 403 }) : null) }
})

let root: string
let route: typeof import('@/app/api/off-switch/route')
let hook: typeof import('@/app/api/off-switch/hook/route')

beforeEach(async () => {
  Object.assign(state, { role: 'admin', id: 1, agent: null, strict: false })
  audit.mockClear()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-off-routes-'))
  vi.stubEnv('MC_CLAUDE_HOME', path.join(root, 'claude'))
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, 'data'))
  vi.stubEnv('MC_DISABLE_RATE_LIMIT', '1')
  vi.resetModules()
  route = await import('@/app/api/off-switch/route')
  hook = await import('@/app/api/off-switch/hook/route')
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

const URL = 'http://localhost/api/off-switch'
const get = async () => route.GET(new NextRequest(URL))
const post = (body: unknown) => route.POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body) }))
const preview = (action: string) => hook.GET(new NextRequest(`${URL}/hook?action=${action}`))
const change = (body: unknown) => hook.POST(new NextRequest(`${URL}/hook`, { method: 'POST', body: JSON.stringify(body) }))

const everyChange = () => Promise.all([
  post({ action: 'stop', kind: 'all' }),
  post({ action: 'resume', id: 'r-x' }),
  post({ action: 'reset' }),
  preview('install'),
  change({ action: 'install', version: 'absent' }),
  change({ action: 'test' }),
])

describe('who may', () => {
  it.each([
    ['a viewer', { role: 'viewer' }],
    ['an operator', { role: 'operator' }],
    ['the global API key', { id: 0 }],
    ['an agent key', { id: -5, agent: 'demo-agent' }],
    ['anyone in a strict workspace', { strict: true }],
  ])('refuses %s every change', async (_, who) => {
    Object.assign(state, who)
    expect((await everyChange()).map(response => response.status)).toEqual([403, 403, 403, 403, 403, 403])
    expect(fs.existsSync(path.join(root, 'data'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'claude'))).toBe(false)
  })

  it('lets a viewer see', async () => {
    state.role = 'viewer'
    const body = await (await get()).json()
    expect(body).toMatchObject({ hook: { state: 'missing', works: false }, rules: [], broken: false, refusals: [] })
  })
})

describe('changes', () => {
  it('stops and resumes, and records who did', async () => {
    const stopped = await post({ action: 'stop', kind: 'session', value: 'session-a', reason: 'why' })
    const { rule } = await stopped.json()
    expect(rule).toMatchObject({ by: 'demo', kind: 'session', value: 'session-a' })
    expect((await (await get()).json()).rules).toEqual([rule])
    expect((await post({ action: 'resume', id: rule.id })).status).toBe(200)
    expect((await post({ action: 'resume', id: rule.id })).status).toBe(404)
    expect(audit.mock.calls.map(([event]) => [event.action, event.actor])).toEqual([['off_switch_stop', 'demo'], ['off_switch_resume', 'demo']])
  })

  it('previews, installs, tests and removes the hook', async () => {
    const shown = await (await preview('install')).json()
    expect(shown.changed).toBe(true)
    expect((await change({ action: 'install', version: 'stale' })).status).toBe(409)
    expect((await change({ action: 'install', version: shown.version })).status).toBe(200)
    expect(await (await change({ action: 'test' })).json()).toEqual({ ok: true, reason: null })
    expect((await (await get()).json()).hook).toMatchObject({ state: 'installed', works: true })
    const removal = await (await preview('remove')).json()
    expect((await change({ action: 'remove', version: removal.version })).status).toBe(200)
    expect(audit.mock.calls.map(([event]) => event.action)).toEqual(['off_switch_hook_installed', 'off_switch_hook_removed'])
  })

  it.each([null, {}, { action: 'stop' }, { action: 'stop', kind: 'everything' }, { action: 'stop', kind: 'all', extra: 1 }, { action: 'resume' }])(
    'rejects %j', async body => {
      expect((await post(body)).status).toBe(400)
    })

  it('says what is wrong with a value, and rejects an unknown preview', async () => {
    const response = await post({ action: 'stop', kind: 'project', value: 'x' })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toContain('full path')
    expect((await preview('other')).status).toBe(400)
  })

  it.each([
    ['a pipe', (file: string) => execFileSync('mkfifo', [file])],
    ['a folder', (file: string) => fs.mkdirSync(path.join(file, 'inside'), { recursive: true })],
  ])('resets a rules file that is %s', async (_, make) => {
    const dir = path.join(root, 'data', 'off-switch')
    fs.mkdirSync(dir, { recursive: true })
    make(path.join(dir, 'rules.json'))
    expect((await post({ action: 'reset' })).status).toBe(200)
    expect((await (await get()).json()).broken).toBe(false)
    expect(fs.readdirSync(dir).some(name => name.startsWith('rules.json.broken-'))).toBe(true)
  })

  it('reports a broken rules file and resets it when asked', async () => {
    fs.mkdirSync(path.join(root, 'data', 'off-switch'), { recursive: true })
    fs.writeFileSync(path.join(root, 'data', 'off-switch', 'rules.json'), '{')
    expect((await (await get()).json()).broken).toBe(true)
    expect((await post({ action: 'stop', kind: 'all' })).status).toBe(409)
    expect((await post({ action: 'reset' })).status).toBe(200)
    expect((await (await get()).json()).broken).toBe(false)
  })
})
