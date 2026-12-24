// @vitest-environment node
// The real sender against the real receiver, over a real socket on this machine. All data is made up.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { runMigrations } from '@/lib/migrations'

const state = vi.hoisted(() => {
  process.env.MC_SYNC_SECRET_STORE = 'file'
  return { db: null as unknown }
})
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))

let root: string
let home: string
let db: Database.Database
let server: http.Server
let address: string
let key: string
/** Bodies and headers that arrived, and what the server should do instead of receiving. */
let arrived: Array<{ body: string; headers: http.IncomingHttpHeaders }>
let answer: ((n: number, res: http.ServerResponse) => boolean) | null

let send: typeof import('@/lib/sync/send')
let settings: typeof import('@/lib/sync/settings')
let receive: typeof import('@/lib/sync/receive')
let sessions: typeof import('@/lib/claude-sessions')

const listen = (s: http.Server) => new Promise<string>(resolve => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)))
const close = (s: http.Server) => new Promise<void>(resolve => { s.closeAllConnections(); s.close(() => resolve()) })

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-sync-send-'))
  home = path.join(root, 'claude')
  db = new Database(':memory:')
  runMigrations(db)
  state.db = db
  vi.stubEnv('MC_CLAUDE_HOME', home)
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, 'data'))
  vi.stubEnv('MC_SYNC_RECEIVE', '1')
  vi.stubEnv('MC_SYNC_ALLOW_LOCAL_HTTP', '1')
  vi.resetModules()
  send = await import('@/lib/sync/send')
  settings = await import('@/lib/sync/settings')
  receive = await import('@/lib/sync/receive')
  sessions = await import('@/lib/claude-sessions')
  const route = await import('@/app/api/sync/updates/route')

  arrived = []
  answer = null
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8')
      arrived.push({ body, headers: req.headers })
      if (answer?.(arrived.length, res)) return
      const response = await route.POST(new NextRequest(`http://127.0.0.1${req.url}`, {
        method: 'POST', headers: req.headers as Record<string, string>, body,
      }))
      res.writeHead(response.status, { 'content-type': 'application/json' })
      res.end(await response.text())
    })
  })
  address = await listen(server)
  key = receive.addComputer('Demo laptop')!.key
  settings.changeSettings({ address, key })
})

afterEach(async () => {
  await close(server)
  db.close()
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

const demoHome = (...options: string[]) =>
  execFileSync(process.execPath, [path.resolve(__dirname, '../../../scripts/demo/make-claude-home.mjs'), home, ...options])
const sentItems = () => arrived.flatMap(({ body }) => {
  const update = JSON.parse(body)
  return [...update.sessions, ...update.responses, ...update.claims]
})

/** What the local app says, against what the receiving copy says. */
async function expectSameTotals() {
  const local = await sessions.scanClaudeSessions()
  const { total } = receive.listComputers()
  expect(total.sessions).toBe(local.length)
  // Each local session's cost is rounded to a hundredth of a cent.
  expect(Math.abs(total.cost - local.reduce((sum, s) => sum + s.estimatedCost, 0))).toBeLessThan(0.0001 * local.length)
  const claims = db.prepare('SELECT COUNT(*) AS n FROM claude_claims WHERE dismissed = 0').get() as { n: number }
  expect(total.claimsTotal).toBe(claims.n)
  expect(total.cost).toBeGreaterThan(0)
}

describe('sender to receiver', () => {
  it('gives the same totals as the local app', async () => {
    demoHome()
    expect(await send.runSync()).toMatchObject({ lastError: null })
    await expectSameTotals()
    const titles = (db.prepare('SELECT title FROM sync_sessions WHERE title IS NOT NULL').all() as Array<{ title: string }>).map(r => r.title)
    expect(titles).toContain('Weekly meal planner')
    // The session without a title of its own sends none, not its first prompt.
    expect(db.prepare("SELECT COUNT(*) AS n FROM sync_sessions WHERE title IS NULL AND project = 'plant-pal'").get()).toEqual({ n: 1 })
  })

  it('sends nothing again, and nothing changes when everything is sent twice', async () => {
    demoHome()
    await send.runSync()
    const before = receive.listComputers().total
    arrived = []
    // A status can move on between two syncs, so only responses and claims are sure to be done.
    await send.runSync()
    expect(sentItems().filter(item => 'usage' in item || 'kind' in item)).toEqual([])
    expect(arrived).toHaveLength(1)
    settings.changeSettings({ key })
    arrived = []
    const again = await send.runSync()
    expect(again!.lastSent).toBeGreaterThan(20)
    expect(receive.listComputers().total).toEqual(before)
  })

  it('catches up after a sync that stopped half way', async () => {
    demoHome('--bulk', '40')
    answer = (n, res) => {
      if (n < 3) return false
      res.destroy()
      return true
    }
    const broken = await send.runSync({ batchSize: 10 })
    expect(broken).toMatchObject({ lastError: { code: 'unreachable' }, lastSuccessAt: null, lastSent: 20 })
    answer = null
    arrived = []
    const caughtUp = await send.runSync({ batchSize: 10 })
    expect(caughtUp).toMatchObject({ lastError: null })
    await expectSameTotals()
    expect(sentItems()).toHaveLength(caughtUp!.lastSent)
  })

  it('sends everything to a new address', async () => {
    demoHome()
    const first = await send.runSync()
    settings.changeSettings({ address: address.replace('127.0.0.1', 'localhost') })
    // The key was for the old address, so it is gone.
    expect(await send.runSync()).toMatchObject({ lastError: { code: 'not_set_up' }, lastSent: 0 })
    settings.changeSettings({ key })
    expect((await send.runSync())!.lastSent).toBe(first!.lastSent)
  })

  it('does not send over plain http to an address saved while testing was on', async () => {
    demoHome()
    for (const value of ['', '0', 'true']) {
      vi.stubEnv('MC_SYNC_ALLOW_LOCAL_HTTP', value)
      expect(await send.runSync()).toMatchObject({ lastError: { code: 'not_set_up' }, lastSent: 0 })
    }
    expect(arrived).toHaveLength(0)
  })

  it('never follows a redirect', async () => {
    demoHome()
    const elsewhere: string[] = []
    const other = http.createServer((req, res) => { elsewhere.push(req.url!); res.end() })
    const target = await listen(other)
    for (const status of [301, 302, 307, 308]) {
      answer = (_n, res) => { res.writeHead(status, { location: `${target}/api/sync/updates` }); res.end(); return true }
      expect(await send.runSync()).toMatchObject({ lastError: { code: 'redirect', status }, lastSent: 0 })
    }
    expect(elsewhere).toEqual([])
    await close(other)
  })

  it.each([
    [200, 'not_a_copy'], [401, 'refused_key'], [404, 'not_receiving'], [400, 'refused_data'], [500, 'server'],
  ])('marks nothing as sent after an answer of %i', async (status, code) => {
    demoHome()
    answer = (_n, res) => { res.writeHead(status); res.end('<html>Sign in</html>'); return true }
    expect(await send.runSync()).toMatchObject({ lastError: { code }, lastSent: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM sync_sent').get()).toEqual({ n: 0 })
  })

  it.each([
    ['a receiver on an older version', 400, '{"error":"The update was refused","field":"version"}', 'other_version'],
    ['a receiver on a newer version', 200, '{"ok":true,"version":5}', 'other_version'],
    ['a receiver with no room left', 507, '{"error":"full","code":"storage_full"}', 'storage_full'],
  ])('names the problem with %s', async (_what, status, text, code) => {
    demoHome()
    answer = (_n, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(text); return true }
    expect(await send.runSync()).toMatchObject({ lastError: { code, status }, lastSent: 0 })
  })

  it('writes no claim or sent item again when nothing changed', async () => {
    demoHome()
    await send.runSync()
    const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
    const before = changes()
    await send.runSync()
    // A status can move on; the result of this sync is the one row that is always written.
    expect(changes() - before).toBeLessThanOrEqual(3)
  })

  it('sends which sessions need an answer', async () => {
    demoHome()
    await send.runSync()
    const sessionsSent = sentItems().filter(item => 'status' in item)
    expect(sessionsSent.find(s => s.title === 'Offline map tiles')).toMatchObject({ needsInput: true })
    expect(sessionsSent.every(s => typeof s.needsInput === 'boolean' && typeof s.unread === 'boolean')).toBe(true)
    expect(sessionsSent.some(s => s.unread)).toBe(true)
  })

  it('waits when asked to slow down, then carries on', async () => {
    demoHome()
    const waits: number[] = []
    answer = (n, res) => { if (n > 1) return false; res.writeHead(429); res.end(); return true }
    expect(await send.runSync({ wait: async ms => { waits.push(ms) } })).toMatchObject({ lastError: null })
    expect(waits).toEqual([61_000])
  })

  it('runs one sync at a time', async () => {
    demoHome()
    const [first, second] = await Promise.all([send.runSync(), send.runSync()])
    expect(second).toBeNull()
    expect(first).toMatchObject({ lastError: null })
  })

  it('stops when the address changes during a sync, and marks nothing for the new one', async () => {
    demoHome('--bulk', '40')
    answer = n => { if (n === 1) settings.changeSettings({ address: 'https://hub.example.com' }); return false }
    expect(await send.runSync({ batchSize: 10 })).toMatchObject({ lastError: { code: 'settings_changed' } })
    expect(arrived).toHaveLength(1)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sync_sent').get()).toEqual({ n: 0 })
    expect(settings.readLastSync().lastError).toBeNull()
  })

  it('previews without sending', async () => {
    demoHome()
    const preview = await send.previewSync()
    expect(arrived).toEqual([])
    expect(preview.counts.sessions).toEqual({ waiting: 8, all: 8 })
    expect(preview.sample.responses).toHaveLength(3)
    // What the preview shows is what goes.
    await send.runSync()
    const [update] = arrived.map(a => JSON.parse(a.body))
    expect(update.responses.slice(0, 3)).toEqual(preview.sample.responses)
  })

  it('sends the last refresh once, again when it changes, and takes it back when the skill is gone', async () => {
    demoHome('--projects')
    const { saveRefresh, saveOrder } = await import('@/lib/project-needs/store')
    const { toProject } = await import('@/lib/project-needs/skill')
    const project = (name: string) => ({
      ...toProject({ slug: name, name, main: true, board: null, needs: [{ id: 1, title: 'Choose', detail: '', link: '', sessions: [] }], agents: [], issues_joe: [], issues_agents: [] }, new Map()),
      working: [],
    })
    const refresh = (names: string[], at: number) =>
      saveRefresh(at, null, [], () => ({ machines: [{ name: 'laptop', at }], toReview: 0, projects: names.map(project), working: [] }))
    const sentProjects = () => arrived.splice(0).map(a => JSON.parse(a.body).projects)

    // Never refreshed: nothing to say.
    expect((await send.previewSync()).projects).toBe(false)
    refresh(['a', 'b'], 1000)
    const preview = await send.previewSync()
    expect(preview.projects).toBe(true)
    expect((await send.runSync({ batchSize: 40 }))!.lastError).toBeNull()
    const [first, ...rest] = sentProjects()
    expect(first).toEqual(preview.sample.projects)
    expect(first.projects.map((p: { name: string }) => p.name)).toEqual(['a', 'b'])
    expect(rest.length).toBeGreaterThan(0)
    expect(rest.every(p => p === undefined)).toBe(true)

    await send.runSync()
    expect(sentProjects()).toEqual([undefined])
    saveOrder(['b'])
    await send.runSync()
    expect(sentProjects()[0].projects.map((p: { name: string }) => p.name)).toEqual(['b', 'a'])

    fs.rmSync(path.join(home, 'skills/project-needs/needs.py'))
    await send.runSync()
    await send.runSync()
    expect(sentProjects()).toEqual([null, undefined])
  })

  it('sends the service token with the key, and keeps both out of the database', async () => {
    demoHome()
    settings.changeSettings({ serviceToken: { clientId: 'demo.access', clientSecret: 'demo-secret-value' } })
    await send.runSync()
    expect(arrived[0].headers['cf-access-client-id']).toBe('demo.access')
    expect(arrived[0].headers['cf-access-client-secret']).toBe('demo-secret-value')
    const file = path.join(root, 'data', 'sync-secrets.json')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    for (const table of ['sync_state', 'sync_sent', 'sync_computers']) {
      const dump = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())
      expect(dump).not.toContain(key)
      expect(dump).not.toContain('demo-secret-value')
    }
    settings.changeSettings({ address: '' })
    expect(fs.existsSync(file)).toBe(false)
  })

  it('syncs by itself only when due', async () => {
    demoHome()
    expect(send.autoSync().message).toBe('Automatic sync is off')
    settings.changeSettings({ interval: 5 })
    const now = Date.now()
    expect(send.autoSync(now).message).toBe('Sync started')
    await vi.waitFor(() => expect(settings.readLastSync().lastSuccessAt).not.toBeNull(), { timeout: 10_000 })
    expect(send.autoSync(now + 60_000).message).toBe('Not due yet')
    expect(send.autoSync(now + 6 * 60_000).message).toBe('Sync started')
    await vi.waitFor(() => expect(send.syncRunning()).toBe(false), { timeout: 10_000 })
  })
})

describe('private text', () => {
  const M = 'ZZMARKER'
  const main = '11111111-2222-4333-8444-555555555555'
  const lines = (sessionId: string, cwd: string) => {
    const at = '2026-12-01T12:00:00.000Z'
    const base = { sessionId, cwd, timestamp: at, gitBranch: `${M}-branch`, userType: 'external', version: `${M}-env` }
    const usage = { input_tokens: 10, output_tokens: 20 }
    return [
      { ...base, type: 'user', message: { role: 'user', content: `${M}-prompt please fix /Users/${M}-user/x` } },
      { ...base, type: 'assistant', message: { id: 'msg_a', model: 'claude-sonnet-5-6', usage, content: [
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: `${M}-command --token=${M}`, description: `${M}-description` } },
        { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: `/Users/${M}-user/${M}-file.txt` } },
      ] } },
      { ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: `${M}-output` }] } },
      // No message ID: the app makes one from the file's path.
      { ...base, type: 'assistant', message: { model: 'claude-sonnet-5-6', usage, content: [{ type: 'text', text: `${M}-reply` }] } },
      { ...base, type: 'assistant', message: { id: 'msg_c', model: 'claude-sonnet-5-6', stop_reason: 'end_turn', usage, content: [
        { type: 'text', text: `I merged demo-lab/app#5 ${M}-sentence.\nI wrote \`${M}-folder/${M}-notes.md\`.` },
      ] } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n'
  }

  it('never leaves in anything sent or previewed', async () => {
    const project = path.join(home, 'projects', `-Users-${M}-user-work-safe-project`)
    fs.mkdirSync(path.join(project, main, 'subagents'), { recursive: true })
    fs.writeFileSync(path.join(project, `${main}.jsonl`), lines(main, `/Users/${M}-user/${M}-folder/safe-project`))
    fs.writeFileSync(path.join(project, main, 'subagents', 'agent-abc.jsonl'), lines(main, `/Users/${M}-user/work`).replaceAll('msg_', 'msg_sub_'))
    fs.writeFileSync(path.join(project, main, 'subagents', 'agent-abc.meta.json'), JSON.stringify({ description: `${M}-agent-description` }))
    // A file named by hand, in a session that ran in the home folder.
    fs.writeFileSync(path.join(project, `${M}-file-name.jsonl`), lines(`${M}-file-name`, `/Users/${M}-user`).replaceAll('msg_', 'msg_named_'))

    const claims = await import('@/lib/claims')
    await claims.syncClaims()
    // As if a check had put a path in its reason.
    db.prepare("UPDATE claude_claims SET result = 'unchecked', reason = ?, evidence_url = ?").run(`No file at /Users/${M}-user/notes.md.`, `https://${M}.example.com/x`)

    const preview = await send.previewSync()
    expect(await send.runSync()).toMatchObject({ lastError: null })
    const everything = JSON.stringify(preview.sample) + arrived.map(a => a.body).join('') + JSON.stringify(arrived.map(a => a.headers))
    expect(everything).not.toContain(M)
    // And it did send something of each kind.
    expect(sentItems().filter(i => 'usage' in i).length).toBeGreaterThanOrEqual(9)
    expect(sentItems().filter(i => 'kind' in i).length).toBeGreaterThan(0)
    expect(sentItems().filter(i => 'status' in i).map(i => i.project).sort()).toEqual([null, 'safe-project'])
  })

  it('sends a command of one word as its skill, and no command line, path or address', async () => {
    const dir = path.join(home, 'projects', 'demo')
    fs.mkdirSync(dir, { recursive: true })
    const skills = ['/tidy', `/Users/${M}-user/notes`, `/commit fix login for ${M}`, `see://${M}`]
    fs.writeFileSync(path.join(dir, `${main}.jsonl`), skills.map((attributionSkill, i) => JSON.stringify({
      sessionId: main, type: 'assistant', timestamp: '2026-12-01T12:00:00.000Z', attributionSkill,
      message: { id: `msg_${i}`, model: 'claude-sonnet-5-6', usage: { input_tokens: 10, output_tokens: 20 }, content: [] },
    })).join('\n') + '\n')
    await send.runSync()
    expect(sentItems().filter(i => 'usage' in i).map(i => i.skill)).toEqual(['tidy', null, null, null])
  })

  it('takes paths and secrets out of a title someone set', async () => {
    const dir = path.join(home, 'projects', 'demo')
    fs.mkdirSync(path.join(dir, main), { recursive: true })
    fs.writeFileSync(path.join(dir, `${main}.jsonl`), lines(main, '/Users/demo/demo-app'))
    const secret = `ghp_${'a1'.repeat(20)}`
    fs.writeFileSync(path.join(dir, main, 'custom-title.json'), JSON.stringify({ customTitle: `Fix /Users/demo/private/x.ts and ~/notes with ${secret}` }))
    await send.runSync()
    const { title } = db.prepare('SELECT title FROM sync_sessions').get() as { title: string }
    expect(title).toContain('Fix [path] and [path] with')
    expect(title).not.toContain(secret)
    expect(title).not.toContain('private')
  })
})

describe('address rules', () => {
  it.each([
    ['https://hub.example.com', 'https://hub.example.com'],
    [' https://hub.example.com:8443/ ', 'https://hub.example.com:8443'],
    ['http://127.0.0.1:3223', 'http://127.0.0.1:3223'],
    ['http://localhost:3223', 'http://localhost:3223'],
  ])('takes %s', (raw, origin) => {
    expect(settings.parseAddress(raw)).toBe(origin)
  })

  it.each([
    'http://hub.example.com', 'http://192.168.1.5:3000', 'http://127.0.0.2', 'http://localhost.example.com', 'http://127.0.0.1.example.com',
    'ftp://hub.example.com', 'file:///etc/passwd', 'hub.example.com', 'https://me:pw@hub.example.com', 'https://hub.example.com/path',
    'https://hub.example.com/?q=1', 'https://hub.example.com/#x', 'http://127.0.0.1@hub.example.com', '',
  ])('refuses %j', raw => {
    expect(settings.parseAddress(raw)).toBeNull()
  })

  it.each(['http://127.0.0.1:3223', 'http://localhost:3223'])('takes %s only with the testing switch', raw => {
    vi.stubEnv('MC_SYNC_ALLOW_LOCAL_HTTP', '')
    expect(settings.parseAddress(raw)).toBeNull()
    expect(settings.parseAddress('https://hub.example.com')).toBe('https://hub.example.com')
  })
})
