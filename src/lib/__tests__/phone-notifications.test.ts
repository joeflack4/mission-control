// @vitest-environment node
// The phone notifications routes, against made-up files and a made-up ntfy.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({ role: 'admin', id: 1, agent: null as string | null, strict: false }))
const audit = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ logAuditEvent: audit }))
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

// Odd spacing, a repeated kind of value, escapes and keys the page doesn't know.
const FILE = `{
  "_about": "Made up. \\u00e9 é  stays",
  "phone_push": {
    "_about": "made-up note",
    "finished": false,
    "waiting_on_you": true,
    "reserve_for_voice":   60,
    "topic": "made-up-secret-topic"
  },
  "token": "made-up-secret-token",
  "server_url": "https://made-up.example",
  "numbers": [1.50, 2e3],
  "mac_speech": { "idle_reminder": false }
}
`

let root: string
let file: string
let route: typeof import('@/app/api/phone-notifications/route')
let usageRoute: typeof import('@/app/api/phone-notifications/usage/route')
const ntfy = vi.fn()

beforeEach(async () => {
  Object.assign(state, { role: 'admin', id: 1, agent: null, strict: false })
  audit.mockClear()
  ntfy.mockReset()
  vi.stubGlobal('fetch', ntfy)
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-phone-')))
  file = path.join(root, 'notifications.json')
  fs.writeFileSync(file, FILE, { mode: 0o644 })
  fs.chmodSync(file, 0o644)
  vi.stubEnv('MC_NOTIFICATIONS_FILE', file)
  vi.stubEnv('MC_MACHINE_NAME', 'demo-computer')
  vi.stubEnv('MC_DISABLE_RATE_LIMIT', '1')
  vi.resetModules()
  route = await import('@/app/api/phone-notifications/route')
  usageRoute = await import('@/app/api/phone-notifications/usage/route')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  fs.rmSync(root, { recursive: true, force: true })
})

const URL = 'http://localhost/api/phone-notifications'
const read = () => fs.readFileSync(file, 'utf8')
const get = async () => (await route.GET(new NextRequest(URL))).json()
const put = (body: unknown) => route.PUT(new NextRequest(URL, { method: 'PUT', body: JSON.stringify(body) }))
const change = async (changes: object) => put({ version: (await get()).version, changes })
const usage = async () => (await (await usageRoute.GET(new NextRequest(`${URL}/usage`))).json()).usage
const answer = (body: unknown, ok = true) => new Response(JSON.stringify(body), { status: ok ? 200 : 500 })
describe('who may', () => {
  it.each([
    ['a viewer', { role: 'viewer' }],
    ['an operator', { role: 'operator' }],
    ['the global API key', { id: 0 }],
    ['an agent key', { id: -5, agent: 'demo-agent' }],
    ['anyone in a strict workspace', { strict: true }],
  ])('refuses %s a change', async (_, who) => {
    const { version } = await get()
    Object.assign(state, who)
    expect((await put({ version, changes: { finished: true } })).status).toBe(403)
    expect(read()).toBe(FILE)
    expect(audit).not.toHaveBeenCalled()
  })

  it('lets a viewer read', async () => {
    state.role = 'viewer'
    expect(await get()).toMatchObject({ computer: 'demo-computer', settings: { finished: false } })
  })
})

describe('what leaves', () => {
  it('is only the known values, also after a change and a refusal', async () => {
    const first = await get()
    expect(Object.keys(first).sort()).toEqual(['computer', 'settings', 'version'])
    expect(first.settings).toEqual({ finished: false, waiting_on_you: true, reserve_for_voice: 60, idle_reminder: false })
    const texts = [
      JSON.stringify(first),
      await (await put({ version: first.version, changes: { finished: true } })).text(),
      await (await put({ version: first.version, changes: { finished: true } })).text(),
    ]
    fs.writeFileSync(file, '{"token": made-up-secret-token}')
    texts.push(JSON.stringify(await get()), await (await put({ version: 'x', changes: {} })).text())
    expect(texts.join('')).not.toMatch(/made-up-secret|made-up\.example|made-up note/)
    expect(JSON.stringify(audit.mock.calls)).not.toContain('made-up')
  })
})

describe('a change', () => {
  it('changes those bytes only, keeps the mode, and is put in the audit trail', async () => {
    const response = await change({ finished: true, waiting_on_you: true, reserve_for_voice: 5, idle_reminder: true })
    expect(response.status).toBe(200)
    expect(read()).toBe(FILE
      .replace('"finished": false', '"finished": true')
      .replace('"reserve_for_voice":   60', '"reserve_for_voice":   5')
      .replace('"idle_reminder": false', '"idle_reminder": true'))
    expect(fs.statSync(file).mode & 0o777).toBe(0o644)
    expect(fs.readdirSync(root)).toEqual(['notifications.json'])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'phone_notifications_change', actor: 'demo',
      detail: { changed: { 'phone_push.finished': true, 'phone_push.reserve_for_voice': 5, 'mac_speech.idle_reminder': true } },
    }))
  })

  it('adds nothing and writes nothing when the value is what the hooks already do', async () => {
    fs.writeFileSync(file, '{}')
    await change({ finished: false, waiting_on_you: true, reserve_for_voice: 60, idle_reminder: false })
    expect(read()).toBe('{}')
    expect(audit).not.toHaveBeenCalled()
  })

  it('adds a missing key and section', async () => {
    fs.writeFileSync(file, '\uFEFF{\r\n\t"phone_push": {\r\n\t\t"note": 1\r\n\t}\r\n}\r\n')
    await change({ finished: true, idle_reminder: true })
    expect(read()).toBe('\uFEFF{\r\n\t"phone_push": {\r\n\t\t"note": 1,\r\n\t\t"finished": true\r\n\t},\r\n\t"mac_speech": {\r\n\t\t"idle_reminder": true\r\n\t}\r\n}\r\n')
  })

  it('writes a link’s target and leaves the link', async () => {
    const link = path.join(root, 'link.json')
    fs.symlinkSync(file, link)
    vi.stubEnv('MC_NOTIFICATIONS_FILE', link)
    expect((await change({ finished: true })).status).toBe(200)
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(read()).toContain('"finished": true')
  })

  it('refuses values it does not know', async () => {
    const { version } = await get()
    for (const changes of [{ topic: 'x' }, { finished: 'yes' }, { reserve_for_voice: -1 }, { reserve_for_voice: 1.5 }]) {
      expect((await put({ version, changes })).status).toBe(400)
    }
    expect(read()).toBe(FILE)
  })
})

describe('refusals', () => {
  const refused = async (problem: string, key?: string) => {
    expect(await get()).toEqual({ computer: 'demo-computer', problem, ...(key && { key }) })
    const response = await put({ version: 'any', changes: { finished: true } })
    expect(response.status).toBe(409)
  }

  it('a file that changed since the page was loaded', async () => {
    const { version } = await get()
    const newer = FILE.replace('made-up note', 'edited by hand')
    fs.writeFileSync(file, newer)
    const response = await put({ version, changes: { finished: true } })
    expect([response.status, (await response.json()).problem]).toEqual([409, 'stale'])
    expect(read()).toBe(newer)
    expect(audit).not.toHaveBeenCalled()
  })

  it('a file that another save holds', async () => {
    const { version } = await get()
    fs.mkdirSync(`${file}.mc-lock`)
    fs.writeFileSync(path.join(`${file}.mc-lock`, 'owner'), `${process.pid}\n`)
    expect((await (await put({ version, changes: { finished: true } })).json()).problem).toBe('busy')
    expect(read()).toBe(FILE)
  })

  it.each([
    ['not JSON', '{"phone_push": {', 'invalid', undefined],
    ['a list', '[]', 'invalid', undefined],
    ['not UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), 'invalid', undefined],
    ['text for a switch', '{"phone_push": {"finished": "no"}}', 'wrongType', 'phone_push.finished'],
    ['a section that is no object', '{"mac_speech": true}', 'wrongType', 'mac_speech'],
    ['a negative reserve', '{"phone_push": {"reserve_for_voice": -1}}', 'wrongType', 'phone_push.reserve_for_voice'],
    ['a huge file', `{"a": "${'x'.repeat(300_000)}"}`, 'tooLarge', undefined],
  ])('%s', async (_, content, problem, key) => {
    fs.writeFileSync(file, content)
    await refused(problem, key)
    expect(fs.readFileSync(file)).toEqual(Buffer.from(content as string))
  })

  it('a folder', async () => {
    vi.stubEnv('MC_NOTIFICATIONS_FILE', root)
    await refused('notFile')
  })

  it('a pipe, without hanging', async () => {
    const pipe = path.join(root, 'pipe')
    execFileSync('mkfifo', [pipe])
    vi.stubEnv('MC_NOTIFICATIONS_FILE', pipe)
    await refused('notFile')
  })

  it('a missing file, which is not created', async () => {
    fs.rmSync(file)
    await refused('missing')
    expect(fs.existsSync(file)).toBe(false)
  })

  it('a path that is not set or not full', async () => {
    vi.stubEnv('MC_NOTIFICATIONS_FILE', '')
    await refused('unset')
    vi.stubEnv('MC_NOTIFICATIONS_FILE', 'notifications.json')
    await refused('relative')
  })
})

describe('today on ntfy', () => {
  const account = { topic: 'made-up-secret-topic', limits: { messages: 250 }, stats: { messages: 200, messages_remaining: 50 } }

  it('sends one plain request and takes only the numbers, for 60 seconds', async () => {
    vi.useFakeTimers()
    ntfy.mockImplementation(async () => answer(account))
    state.role = 'viewer'
    expect(await usage()).toEqual({ sent: 200, left: 50, limit: 250 })
    vi.advanceTimersByTime(59_000)
    await usage()
    expect(ntfy).toHaveBeenCalledTimes(1)
    expect(ntfy.mock.calls[0]).toEqual(['https://ntfy.sh/v1/account', { redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal) }])
    vi.advanceTimersByTime(2_000)
    await usage()
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['ntfy is down', () => Promise.reject(new Error('offline'))],
    ['ntfy says no', async () => answer(account, false)],
    ['the answer is far too long', async () => answer({ ...account, more: 'x'.repeat(100_000) })],
    ['the answer has no numbers', async () => answer({ stats: { messages: '1' } })],
  ])('could not be checked when %s', async (_, reply) => {
    ntfy.mockImplementation(reply)
    expect(await usage()).toBeNull()
  })

  it('is not asked when no file is set up', async () => {
    vi.stubEnv('MC_NOTIFICATIONS_FILE', '')
    expect(await usage()).toBeNull()
    expect(ntfy).not.toHaveBeenCalled()
  })
})
