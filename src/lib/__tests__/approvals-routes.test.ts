// @vitest-environment node
// Who may do what through the approvals routes, against made-up folders.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({ role: 'admin', id: 1, agent: null as string | null, strict: false, db: null as unknown }))
const audit = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: audit }))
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
let db: Database.Database
let route: typeof import('@/app/api/approvals/route')
let testing: typeof import('@/app/api/approvals/test/route')

beforeEach(async () => {
  Object.assign(state, { role: 'admin', id: 1, agent: null, strict: false })
  audit.mockClear()
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-approve-routes-')))
  vi.stubEnv('MC_CLAUDE_HOME', path.join(root, 'claude'))
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, 'data'))
  vi.stubEnv('MC_DISABLE_RATE_LIMIT', '1')
  vi.resetModules()
  db = new Database(':memory:')
  const { runMigrations } = await import('@/lib/migrations')
  runMigrations(db)
  state.db = db
  route = await import('@/app/api/approvals/route')
  testing = await import('@/app/api/approvals/test/route')
})
afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

const URL = 'http://localhost/api/approvals'
const get = async () => (await route.GET(new NextRequest(URL))).json()
const post = (body: unknown) => route.POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify(body) }))
const tryOut = (body: unknown) => testing.POST(new NextRequest(`${URL}/test`, { method: 'POST', body: JSON.stringify(body) }))
const file = () => path.join(root, 'data', 'off-switch', 'approvals.json')

describe('who may', () => {
  it.each([
    ['a viewer', { role: 'viewer' }],
    ['an operator', { role: 'operator' }],
    ['the global API key', { id: 0 }],
    ['an agent key', { id: -5, agent: 'demo-agent' }],
    ['anyone in a strict workspace', { strict: true }],
  ])('refuses %s every change', async (_, who) => {
    Object.assign(state, who)
    for (const body of [{ action: 'all', effect: 'off' }, { action: 'add', kind: null, type: 'tool', value: 'Bash' }, { action: 'reset' }]) {
      expect((await post(body)).status).toBe(403)
    }
    expect(fs.existsSync(path.join(root, 'data'))).toBe(false)
    expect(audit).not.toHaveBeenCalled()
  })

  it('lets a viewer see and test, with everything off to begin with', async () => {
    state.role = 'viewer'
    const body = await get()
    expect(body).toMatchObject({ hook: 'notWorking', settings: { version: 1, kinds: {}, own: [] }, records: [] })
    expect(body.numbers.map((each: { days: number }) => each.days)).toEqual([7, 30])
    const { matches } = await (await tryOut({ type: 'command', value: 'npm publish' })).json()
    expect(matches).toMatchObject([{ rule: 'npm-publish', kind: 'publish', effect: 'off' }])
    expect(fs.existsSync(file())).toBe(false)
  })
})

describe('changes', () => {
  it('sets effects, turns patterns off and on, adds and removes rules, and records who did', async () => {
    const changes = [
      { action: 'effect', kind: 'publish', effect: 'ask' },
      { action: 'pattern', kind: 'publish', pattern: 'npm-publish', on: false },
      { action: 'add', kind: 'send', type: 'tool', value: 'mcp__chat__*' },
      { action: 'add', kind: null, type: 'command', value: 'make release', effect: 'refuse' },
    ]
    for (const change of changes) expect((await post(change)).status).toBe(200)
    let { settings } = await get()
    expect(settings.kinds.publish).toEqual({ effect: 'ask', off: ['npm-publish'], add: [] })
    expect(settings.kinds.send.add).toMatchObject([{ type: 'tool', value: 'mcp__chat' }])
    expect(settings.own).toMatchObject([{ value: 'make release', effect: 'refuse' }])

    const [own] = settings.own
    await post({ action: 'ownEffect', id: own.id, effect: 'record' })
    await post({ action: 'remove', id: settings.kinds.send.add[0].id })
    await post({ action: 'pattern', kind: 'publish', pattern: 'npm-publish', on: true })
    ;({ settings } = await get())
    expect(settings.kinds.send.add).toEqual([])
    expect(settings.kinds.publish.off).toEqual([])
    expect(settings.own[0].effect).toBe('record')
    await post({ action: 'all', effect: 'record' })
    expect(Object.values((await get()).settings.kinds).map((kind: any) => kind.effect)).toEqual(Array(6).fill('record'))
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'approvals_change', actor: 'demo', detail: changes[0] })
  })

  it('does not lose a change made by someone else in between', async () => {
    await get()
    await Promise.all([post({ action: 'effect', kind: 'publish', effect: 'ask' }), post({ action: 'effect', kind: 'spend', effect: 'refuse' })])
    const { settings } = await get()
    expect(settings.kinds).toMatchObject({ publish: { effect: 'ask' }, spend: { effect: 'refuse' } })
  })

  it.each([
    null, {}, { action: 'effect', kind: 'publish', effect: 'allow' }, { action: 'effect', kind: 'x', effect: 'ask' },
    { action: 'pattern', kind: 'publish', pattern: 'nothing', on: false }, { action: 'add', kind: null, type: 'tool', value: 'two words' },
    { action: 'add', kind: null, type: 'command', value: '  ' }, { action: 'remove', id: 'a-none' }, { action: 'all', effect: 'ask', extra: 1 },
  ])('rejects %j', async body => {
    expect((await post(body)).status).toBe(400)
  })

  it('shows a broken approvals file, changes nothing over it, and starts again when asked', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), '{')
    expect((await get()).settings).toBeNull()
    expect((await post({ action: 'all', effect: 'ask' })).status).toBe(409)
    expect((await tryOut({ type: 'tool', value: 'Bash' })).status).toBe(409)
    expect(fs.readFileSync(file(), 'utf8')).toBe('{')
    expect((await post({ action: 'reset' })).status).toBe(200)
    expect((await get()).settings).toEqual({ version: 1, kinds: {}, own: [] })
    expect(fs.readFileSync(`${file()}.broken`, 'utf8')).toBe('{')
  })

  it('writes a file the hook accepts', async () => {
    await post({ action: 'all', effect: 'ask' })
    await post({ action: 'add', kind: null, type: 'command', value: 'make release' })
    const { matches } = await (await tryOut({ type: 'command', value: 'make release' })).json()
    expect(matches).toMatchObject([{ kind: 'own', effect: 'record' }])
  })
})

describe('the hook', () => {
  it('says whether the installed script reads the rules', async () => {
    const off = await import('@/lib/off-switch/install')
    off.applyHook('install', off.previewHook('install').version)
    expect((await get()).hook).toBe('ready')
    const script = path.join(root, 'data', 'off-switch', 'off-switch.mjs')
    fs.appendFileSync(script, '\n// older or newer\n')
    expect((await get()).hook).toBe('outdated')
    // As before this feature: the old script never mentions the approvals file.
    fs.writeFileSync(script, '// the old hook\n')
    expect((await get()).hook).toBe('oldScript')
  })

  it('an install leaves the settings entry as it was', async () => {
    const off = await import('@/lib/off-switch/install')
    off.applyHook('install', off.previewHook('install').version)
    const settings = fs.readFileSync(path.join(root, 'claude', 'settings.json'), 'utf8')
    fs.writeFileSync(path.join(root, 'data', 'off-switch', 'off-switch.mjs'), '// the old hook\n')
    expect(off.previewHook('install').changed).toBe(false)
    off.applyHook('install', off.previewHook('install').version)
    expect(fs.readFileSync(path.join(root, 'claude', 'settings.json'), 'utf8')).toBe(settings)
    expect((await get()).hook).toBe('ready')
  })
})
