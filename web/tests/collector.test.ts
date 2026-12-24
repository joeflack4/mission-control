/**
 * What the skill-costs collector sends, as collector/skill_costs.py writes it. All data is
 * made up. The collector's own code runs against this app in collector-parity.test.ts.
 */
import { connect } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sessionIdOf } from '@/lib/sync/clean'
import { collectorKey } from '../src/collector.ts'
import { body, response, session, startApp, type TestApp } from './helpers.ts'

let app: TestApp
let key: string
let id: number
let token: string
beforeEach(async () => {
  app = await startApp()
  ;({ key, id } = await app.addComputer('Demo PC'))
  token = collectorKey(key)
})
afterEach(() => app.close())

const post = (path: string, payload: unknown, auth = token) => app.ask({
  method: 'POST', path, key: auth, body: typeof payload === 'string' ? payload : JSON.stringify(payload),
})
const ingest = (payload: unknown, auth?: string) => post('/api/ingest', payload, auth)

const run = (session_id = 's1', extra: object = {}) => ({
  session_id, title: null, scheduled_task: null, started_at: new Date(Date.now() - 60_000).toISOString(), claude_total: null, ...extra,
})
const request = (message_id = 'm1', extra: object = {}) => ({
  message_id, session_id: 's1', agent_id: null, ts: new Date(Date.now() - 1000).toISOString(), model: 'claude-sonnet-5-6',
  input_tokens: 1_000_000, cache_write_1h: 0, cache_write_5m: 0, cache_read: 0, output_tokens: 0, web_searches: 0,
  speed: 'standard', us_only: false, skill: null, label_source: 'none', ...extra,
})
const batch = (requests = [request()], sessions = [run()]) => ({ sessions, requests })

const stored = () => app.db.query('SELECT id, computer_id, session_id, subagent, model, usage, skill, task FROM responses ORDER BY id')
const rows = async () => (await app.db.query<{ n: number }>(
  'SELECT (SELECT COUNT(*) FROM responses) + (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM claims) AS n'))[0].n
const text = async (path: string) => (await app.ask({ path, cookie: await app.cookie() })).text
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

describe('the collector', () => {
  it('is answered as skill-costs answers it, and only numbers and names are kept', async () => {
    const reply = await ingest(batch(
      [request('m1', { agent_id: 'agent-a', cache_write_5m: 10, cache_write_1h: 20, speed: 'fast', us_only: true, web_searches: 2, skill: 'b:mail', label_source: 'subagent_call' })],
      [run('s1', { title: 'private-title-orchestrator', claude_total: 1.5, scheduled_task: 'nightly' })],
    ))
    expect([reply.status, JSON.parse(reply.text)]).toEqual([200, { sessions: 1, requests: 1 }])
    expect(await stored()).toEqual([{
      id: 'm1', computer_id: id, session_id: sessionIdOf('s1'), subagent: true, model: 'claude-sonnet-5-6', skill: 'b:mail', task: 'nightly',
      usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 30, cacheWrite1h: 20, webSearches: 2, fast: true, usOnly: true },
    }])
    expect(await app.db.query('SELECT * FROM sessions')).toEqual([])
    expect(JSON.stringify(await app.db.query('SELECT * FROM responses'))).not.toContain('private-title')
  })

  it('shows up as live after a heartbeat', async () => {
    const reply = await post('/api/heartbeat', {})
    expect([reply.status, reply.text]).toEqual([200, '{}'])
    expect(await text('/computers')).toContain('Live')
    expect((await post('/api/heartbeat', { note: 'x' })).status).toBe(400)
  })

  it('takes a batch of 1,000 requests', async () => {
    expect((await ingest(batch(Array.from({ length: 1000 }, (_, i) => request(`m${i}`))))).status).toBe(200)
    expect(await rows()).toBe(1000)
  })

  it('stores no name that looks like a path, and keeps the rest', async () => {
    expect((await ingest(batch([request('m1', { skill: '/tidy' }), request('m2', { skill: '/Users/demo/x', model: 'C:\\demo' })]))).status).toBe(200)
    expect((await stored()).map(r => [r.skill, r.model])).toEqual([['tidy', 'claude-sonnet-5-6'], [null, null]])
  })

  it('blanks a secret in a name, and keeps no name that holds an address', async () => {
    const secret = `ghp_${'a1'.repeat(20)}`
    const reply = await ingest(batch(
      [request('m1', { skill: `use ${secret}`, model: 'https://example.com/m' }), request('m2', { skill: 'see://demo' })],
      [run('s1', { scheduled_task: `nightly ${secret}` })],
    ))
    expect(reply.status).toBe(200)
    const kept = await stored()
    expect(JSON.stringify(kept)).not.toContain(secret)
    expect(kept.map(r => [r.skill, r.model])).toEqual([['use ghp_a1***REDACTED***1a1', null], [null, 'claude-sonnet-5-6']])
    expect(kept[0].task).toBe('nightly ghp_a1***REDACTED***1a1')
  })

  it('takes a command of one word as its skill, and no command line', async () => {
    expect((await ingest(batch([
      request('m1', { skill: '/tidy' }), request('m2', { skill: '/commit fix login for Acme Corp' }), request('m3', { skill: '/a\u007fb' }),
    ]))).status).toBe(200)
    expect((await stored()).map(r => r.skill)).toEqual(['tidy', null, null])
  })

  // It would stop at any of these for good.
  it('corrects an odd value it can really send, instead of refusing it', async () => {
    const before = Date.now()
    const reply = await ingest(batch([
      request('m1', { skill: 'ti\u007fdy', ts: new Date(before + 3 * 86_400_000).toISOString(), agent_id: 'agent of \u00e9 (2)', speed: 'very fast' }),
      request('m2', { ts: 'yesterday', input_tokens: -1, cache_read: 1e11, output_tokens: 1.5, web_searches: 2e6 }),
    ], [run('s1', { started_at: '2026-01-01 10:00:00', claude_total: -1, title: 'a\u007fb' })]))
    expect(reply.status).toBe(200)
    const [first, second] = await app.db.query<{ at: number; skill: string; subagent: boolean; usage: Record<string, unknown> }>(
      'SELECT at, skill, subagent, usage FROM responses ORDER BY id')
    expect([first.skill, first.subagent, first.usage.fast]).toEqual(['ti dy', true, false])
    expect(first.at).toBeGreaterThanOrEqual(before)
    expect(first.at).toBeLessThanOrEqual(Date.now())
    expect(second.at).toBe(0)
    expect(second.usage).toMatchObject({ input: 0, cacheRead: 10_000_000_000, output: 1, webSearches: 1_000_000 })
  })

  it('keeps a time that is a little ahead, so that sending it again changes nothing', async () => {
    const ts = new Date(Date.now() + 2 * 3_600_000).toISOString()
    const counted = async () => (await app.db.query('SELECT * FROM computers'))[0]
    await ingest(batch([request('m1', { ts })]))
    const [first] = await app.db.query<{ at: string }>('SELECT at FROM responses')
    expect(Number(first.at)).toBe(Date.parse(ts))
    const { bytes } = await counted() as { bytes: unknown }
    await ingest(batch([request('m1', { ts })]))
    expect((await counted() as { bytes: unknown }).bytes).toEqual(bytes)
  })

  it('hashes a session ID that is no UUID, as the dashboard does', async () => {
    const uuid = '00000000-0000-4000-8000-000000000001'
    await ingest(batch([request('m1', { session_id: 'agent-demo' }), request('m2', { session_id: uuid })]))
    expect((await stored()).map(r => r.session_id)).toEqual([sessionIdOf('agent-demo'), uuid])
    expect(sessionIdOf('agent-demo')).toMatch(/^h-[0-9a-f]{32}$/)
  })

  it('gives a model marked with its context size a price', async () => {
    await ingest(batch([request('m1', { model: 'claude-sonnet-5-6[200k]' }), request('m2', { model: 'claude-sonnet-5-6[1m]-20261001' })]))
    expect((await stored()).map(r => r.model)).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-6-20261001'])
    expect(await text('/cost')).toContain('Total cost $4.00')
  })

  it('counts the length of a name by characters, as the collector cuts it', async () => {
    expect((await ingest(batch([request('m1', { skill: '\u{1F332}'.repeat(120) })]))).status).toBe(200)
    expect((await ingest(batch([request('m2', { skill: '\u{1F332}'.repeat(121) })]))).status).toBe(400)
  })
})

describe('what is refused', () => {
  const secret = 'private words'
  it.each([
    ['another top-level field', { ...batch(), [secret]: 1 }],
    ['a prompt on a request', batch([request('m1', { prompt: secret })])],
    ['a reply on a request', batch([request('m1', { content: secret })])],
    ['a folder on a session', batch([request()], [run('s1', { cwd: secret })])],
    ['a missing list', { requests: [] }],
    ['a missing field', batch([{ ...request(), output_tokens: undefined } as never])],
    ['a number sent as text', batch([request('m1', { input_tokens: '5' })])],
    ['a time that is a number', batch([request('m1', { ts: 5 })])],
    ['a time that is too long', batch([request('m1', { ts: secret.repeat(10) })])],
    ['an ID with a path', batch([request(`/Users/demo/${secret}`)])],
    ['an unknown source of a label', batch([request('m1', { label_source: secret })])],
    ['a skill that is too long', batch([request('m1', { skill: secret.repeat(20) })])],
    ['a task with control characters', batch([request()], [run('s1', { scheduled_task: `${secret}\u0000` })])],
    ['a title that is too long', batch([request()], [run('s1', { title: secret.repeat(20) })])],
    ['more than 1,000 requests', batch(Array.from({ length: 1001 }, (_, i) => request(`m${i}`)))],
    ['a body that is not an object', [secret]],
  ])('%s, without repeating it', async (_what, payload) => {
    const reply = await ingest(payload)
    expect(reply.status).toBe(400)
    expect(reply.text).not.toContain('private')
    expect(await rows()).toBe(0)
    expect(app.logs.join()).not.toContain('private')
  })

  it('what is not JSON, and over 4 MB', async () => {
    expect((await ingest('{"sessions":')).status).toBe(400)
    expect((await ingest(`{"x":"${'a'.repeat(4 * 1024 * 1024)}"}`)).status).toBe(413)
  })

  it('a wrong or cancelled key, on both routes', async () => {
    for (const path of ['/api/ingest', '/api/heartbeat']) {
      // A dashboard's spelling of the key is not the collector's.
      for (const wrong of ['', key, `sc_web_${'a'.repeat(43)}`, `sc_abc_${key.slice(4)}`, `${token}x`]) {
        expect((await post(path, batch(), wrong)).status).toBe(401)
      }
    }
    // Nor the other way round.
    expect((await app.update(token, body())).status).toBe(401)
    await app.store.cancelKey(id)
    expect((await ingest(batch())).status).toBe(401)
    expect(await rows()).toBe(0)
  })

  it('a wrong key before the body is read', async () => {
    const [hostname, port] = app.host.split(':')
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => socket.write(
        `POST /api/ingest HTTP/1.1\r\nhost: ${app.host}\r\nauthorization: Bearer sc_web_${'a'.repeat(43)}\r\ncontent-length: 3000000\r\n\r\n`))
      socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('no answer before the body')) })
      socket.once('data', chunk => { resolve(chunk.toString()); socket.destroy() })
    })
    expect(answer).toContain('401 Unauthorized')
  })

  it('more than 120 requests a minute, shared with the other routes', async () => {
    for (let i = 0; i < 119; i++) await post('/api/heartbeat', {})
    expect((await app.update(key, body())).status).toBe(200)
    expect((await ingest(batch())).status).toBe(429)
  })

  it('more than a computer may store', async () => {
    const small = await startApp({ maxRows: 1 })
    try {
      const other = collectorKey((await small.addComputer()).key)
      const reply = await small.ask({ method: 'POST', path: '/api/ingest', key: other, body: JSON.stringify(batch([request('a'), request('b')])) })
      expect(reply.status).toBe(507)
      expect(await small.db.query('SELECT COUNT(*) AS n FROM responses')).toEqual([{ n: 0 }])
    } finally {
      await small.close()
    }
  })
})

describe('a response that two computers report', () => {
  const same = request('msg_1', { skill: 'demo-skill' })
  const fromDashboard = () => body({
    sessions: [session('s1')],
    responses: [response('msg_1', { skill: 'demo-skill', usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, webSearches: 0, fast: false, usOnly: false } })],
  })

  it.each(['the dashboard', 'the collector'])('counts once, for the one that sent it first: %s', async first => {
    const laptop = await app.addComputer('Demo laptop')
    const sends = [() => app.update(laptop.key, fromDashboard()), () => ingest(batch([same]))]
    if (first === 'the collector') sends.reverse()
    for (const send of [...sends, ...sends]) expect((await send()).status).toBe(200)
    expect((await stored()).map(r => [r.id, r.computer_id])).toEqual([['msg_1', first === 'the collector' ? id : laptop.id]])
    // 1M input tokens of Sonnet 5.6 is $2.
    expect(await text('/cost')).toContain('Total cost $2.00')
    expect(await text('/skills')).toContain(`$2.00 demo-skill $2.00 100% · 1 response`)
  })

  it('stays with its session when a fork of it arrives later', async () => {
    await ingest(batch([request('m1')], [run('s1', { scheduled_task: 'nightly' })]))
    await ingest(batch([request('m1', { session_id: 's2' }), request('m2', { session_id: 's2' })], [run('s2')]))
    expect((await stored()).map(r => [r.id, r.session_id, r.task]))
      .toEqual([['m1', sessionIdOf('s1'), 'nightly'], ['m2', sessionIdOf('s2'), null]])
    // In memory too.
    expect((await app.store.content()).responses.get('m1')!.sessionId).toBe(sessionIdOf('s1'))
  })

  it('takes a later change from the same computer and session', async () => {
    await ingest(batch([request('m1')]))
    await app.store.content()
    await ingest(batch([request('m1', { skill: 'later-label' })]))
    expect((await stored())[0].skill).toBe('later-label')
    expect((await app.store.content()).responses.get('m1')!.skill).toBe('later-label')
  })
})

describe('the Skills page', () => {
  it('splits each skill by computer, and the parts add up', async () => {
    const laptop = await app.addComputer('Demo laptop')
    await ingest(batch([request('m1', { skill: 'demo-skill' }), request('m2', { skill: 'demo-skill' })]))
    await app.update(laptop.key, body({ responses: [response('m3', { skill: 'demo-skill' })] }))
    const page = await text('/skills')
    // m1 and m2 are $2.00 each. m3 (the helpers' usage) is $0.0277.
    expect(page).toContain('demo-skill $4.03 100% · 3 responses')
    expect(page).toContain('Demo PC $4.00 Demo laptop $0.03')
    expect(page).toContain('counts once, for the one that sent it first')
  })

  it('has nothing to split with one computer', async () => {
    await ingest(batch([request('m1', { skill: 'demo-skill' })]))
    const page = await app.ask({ path: '/skills', cookie: await app.cookie() })
    expect(page.text).not.toContain('class="parts"')
  })

  it('has both spellings of a new key', async () => {
    const cookie = await app.cookie()
    const reply = await app.ask({ method: 'POST', path: '/computers', cookie, origin: true, body: 'action=add&name=Demo+tablet' })
    const [own, collector] = [...reply.text.matchAll(/<textarea[^>]*>([^<]+)<\/textarea>/g)].map(match => match[1])
    expect(collector).toBe(collectorKey(own))
    // The form the collector itself insists on.
    expect(collector).toMatch(/^sc_[A-Za-z0-9-]+_[A-Za-z0-9_-]{43}$/)
    expect((await post('/api/heartbeat', {}, collector)).status).toBe(200)
  })
})
