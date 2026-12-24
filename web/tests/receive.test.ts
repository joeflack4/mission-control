import { connect } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HEARTBEAT_WRITE_MS } from '../src/store.ts'
import { body, claim, projectNeeds, response, session, startApp, usage, type TestApp } from './helpers.ts'

let app: TestApp
let key: string
let id: number
beforeEach(async () => {
  app = await startApp()
  ;({ key, id } = await app.addComputer())
})
afterEach(() => app.close())

const count = async (table: string) => (await app.db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n
const rows = async () => (await count('responses')) + (await count('sessions')) + (await count('claims'))
/** Each row with its version, so that any write to it shows. */
const versions = () => app.db.query(`
  SELECT id, xmin::text, xmax::text FROM responses UNION ALL SELECT id, xmin::text, xmax::text FROM sessions
  UNION ALL SELECT id, xmin::text, xmax::text FROM claims UNION ALL SELECT id::text, xmin::text, xmax::text FROM computers ORDER BY 1`)
const writes = () => app.queries.filter(q => /^\s*(INSERT|UPDATE|DELETE)/i.test(q))
const full = () => body({ sessions: [session()], responses: [response()], claims: [claim()] })

describe('the key', () => {
  it('stores an update, and says what it took', async () => {
    const reply = await app.update(key, full())
    expect([reply.status, JSON.parse(reply.text)]).toEqual([200, { ok: true, version: 4, received: { responses: 1, sessions: 1, claims: 1 } }])
    expect(await rows()).toBe(3)
  })

  it('refuses a missing, wrong, cancelled or replaced key', async () => {
    for (const wrong of ['', 'mc_abc', `mcs_${'a'.repeat(43)}`, `${key}x`]) {
      expect((await app.update(wrong, full())).status).toBe(401)
    }
    const next = await app.store.replaceKey(id)
    expect((await app.update(key, full())).status).toBe(401)
    expect((await app.update(next!, body())).status).toBe(200)
    await app.store.cancelKey(id)
    expect((await app.update(next!, full())).status).toBe(401)
    expect(await rows()).toBe(0)
  })

  it('is stored only as a hash', async () => {
    const stored = JSON.stringify(await app.db.query('SELECT * FROM computers'))
    expect(stored).not.toContain(key)
    expect(stored).not.toContain(key.slice(4))
  })

  it('is checked before the body is read', async () => {
    const [hostname, port] = app.host.split(':')
    // Promises a large body and never sends it.
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => socket.write(
        `POST /api/sync/updates HTTP/1.1\r\nhost: ${app.host}\r\nauthorization: Bearer mcs_${'a'.repeat(43)}\r\ncontent-length: 3000000\r\n\r\n`))
      socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('no answer before the body')) })
      socket.once('data', chunk => { resolve(chunk.toString()); socket.destroy() })
    })
    expect(answer).toContain('401 Unauthorized')
  })

  it('does not wake the database again for wrong keys', async () => {
    await app.update(key, body())
    app.queries.length = 0
    for (let i = 0; i < 5; i++) await app.update(`mcs_${'b'.repeat(43)}`, full())
    expect(app.queries).toEqual([])
  })

  it('slows down many wrong keys from one address, and not the right one', async () => {
    const wrong = `mcs_${'c'.repeat(43)}`
    const statuses = []
    for (let i = 0; i < 22; i++) statuses.push((await app.update(wrong, body())).status)
    expect(statuses.slice(0, 20).every(s => s === 401)).toBe(true)
    expect(statuses.slice(20)).toEqual([429, 429])
    expect((await app.update(key, body())).status).toBe(200)
  })

  it('takes 120 updates a minute from one computer', async () => {
    const statuses = []
    for (let i = 0; i < 121; i++) statuses.push((await app.update(key, body())).status)
    expect(statuses.filter(s => s === 200)).toHaveLength(120)
    expect(statuses[120]).toBe(429)
  })
})

describe('the format', () => {
  const item = { responses: response('m9'), sessions: session('s9'), claims: claim('c9') }
  const privateFields: Array<[keyof typeof item, string, unknown]> = [
    ['responses', 'text', 'a reply'], ['responses', 'prompt', 'a prompt'], ['sessions', 'projectPath', '/Users/demo/x'],
    ['sessions', 'firstPrompt', 'x'], ['claims', 'sentence', 'x'], ['claims', 'cwd', '/tmp/x'],
  ]
  it.each(privateFields)('refuses %s with the field %s', async (list, field, value) => {
    const reply = await app.update(key, body({ responses: [response('m0')], [list]: [{ ...item[list], [field]: value }] }))
    expect(reply.status).toBe(400)
    expect(reply.text).not.toContain(String(value === 'x' ? 'zzz' : value))
    expect(await rows()).toBe(0)
  })

  it.each([
    ['another top-level field', body({ computer: 'x' })],
    ['a field inside usage', body({ responses: [response('m1', { usage: { ...usage, prompt: 'x' } })] })],
    ['a missing list', { version: 4, responses: [], sessions: [] }],
    ['a missing field', body({ sessions: [{ id: 's1' }] })],
    ['a session without needsInput', body({ sessions: [{ ...session(), needsInput: undefined }] })],
    ['unread sent as a number', body({ sessions: [session('s1', { unread: 1 })] })],
    ['a number sent as text', body({ responses: [response('m1', { at: '5' })] })],
    ['negative tokens', body({ responses: [response('m1', { usage: { ...usage, input: -1 } })] })],
    ['too many tokens', body({ responses: [response('m1', { usage: { ...usage, input: 1e11 } })] })],
    ['an ID with a path', body({ responses: [response('/Users/demo/a.jsonl#1')] })],
    ['a model over 120 characters', body({ responses: [response('m1', { model: 'm'.repeat(121) })] })],
    ['a skill over 120 characters', body({ responses: [response('m1', { skill: 's'.repeat(121) })] })],
    ['a skill that is a path', body({ responses: [response('m1', { skill: '/Users/demo/x' })] })],
    ['a task with control characters', body({ responses: [response('m1', { task: 'a\u0000b' })] })],
    ['a project over 120 characters', body({ sessions: [session('s1', { project: 'p'.repeat(121) })] })],
    ['a project that is a path', body({ sessions: [session('s1', { project: 'projects/demo' })] })],
    ['a title over 200 characters', body({ sessions: [session('s1', { title: 't'.repeat(201) })] })],
    ['an unknown status', body({ sessions: [session('s1', { status: 'busy' })] })],
    ['an unknown kind of claim', body({ claims: [claim('c1', { kind: 'x' })] })],
    ['a reason with a path', body({ claims: [claim('c1', { reason: 'No file at /Users/demo/notes.md.' })] })],
    ['a link to another site', body({ claims: [claim('c1', { evidenceUrl: 'https://example.com/x' })] })],
    ['a script link', body({ claims: [claim('c1', { evidenceUrl: 'javascript:alert(1)' })] })],
    ['a link without https', body({ claims: [claim('c1', { evidenceUrl: 'http://github.com/a/b' })] })],
    ['a link with a sign-in part', body({ claims: [claim('c1', { evidenceUrl: 'https://me:pw@github.com/a/b' })] })],
    ['more than 1,000 items', body({ responses: Array.from({ length: 600 }, (_, i) => response(`m${i}`)), claims: Array.from({ length: 401 }, (_, i) => claim(`c${i}`)) })],
    ['a list that is not one', body({ sessions: {} })],
    ['an unlisted field in a project', body({ projects: projectNeeds({}, { cwd: 'x' }) })],
    ['a script link in a project', body({ projects: projectNeeds({}, { link: 'javascript:alert(1)' }) })],
    ['a link with a query in a project', body({ projects: projectNeeds({}, { link: 'https://example.com/?token=x' }) })],
    ['an issue that is not a number', body({ projects: projectNeeds({}, { issuesForYou: [{ ref: 'demo-lab/app#1', title: 'x', link: null, priority: null, body: null }] }) })],
    ['too long a need', body({ projects: projectNeeds({}, { needs: [{ id: 1, title: 'x', detail: 'd'.repeat(601), link: null, agents: [] }] }) })],
    ['too many projects', body({ projects: { ...projectNeeds(), projects: Array(61).fill(projectNeeds().projects[0]) } })],
    ['a body that is not an object', [1]],
    ['null', null],
  ])('refuses %s', async (_what, payload) => {
    expect((await app.update(key, JSON.stringify(payload))).status).toBe(400)
    expect(await rows()).toBe(0)
  })

  it('refuses what is not JSON', async () => {
    expect((await app.update(key, '{"version":4,')).status).toBe(400)
  })

  it.each([1, 3, 5, '4', null])('says when the sender uses version %s', async version => {
    const reply = await app.update(key, { ...full(), version })
    expect(reply.status).toBe(400)
    expect(JSON.parse(reply.text)).toMatchObject({ code: 'version', field: 'version', error: expect.stringContaining('Update the older') })
    expect(await rows()).toBe(0)
  })

  it('refuses over 4 MB', async () => {
    expect((await app.update(key, `{"version":4,"x":"${'a'.repeat(4 * 1024 * 1024)}"}`)).status).toBe(413)
    // Without a stated length too.
    const reply = await new Promise<number>(resolve => {
      import('node:http').then(({ request }) => {
        const req = request(`${app.url}/api/sync/updates`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, agent: false },
          res => { res.resume(); resolve(res.statusCode!) })
        req.on('error', () => {})
        for (let i = 0; i < 6; i++) req.write('a'.repeat(1024 * 1024))
        req.end()
      })
    })
    expect(reply).toBe(413)
  })

  it('takes exactly 1,000 items', async () => {
    expect((await app.update(key, body({ responses: Array.from({ length: 1000 }, (_, i) => response(`m${i}`)) }))).status).toBe(200)
    expect(await count('responses')).toBe(1000)
  })

  it('takes a title cut in the middle of a character', async () => {
    expect((await app.update(key, body({ sessions: [session('s1', { title: 'cut \ud83d' })] }))).status).toBe(200)
    expect((await app.db.query('SELECT title FROM sessions'))[0]).toEqual({ title: 'cut \ufffd' })
  })
})

describe('repeats', () => {
  it('change nothing, and write nothing within the hour', async () => {
    const update = full()
    await app.update(key, update)
    const before = await versions()
    app.queries.length = 0
    for (let i = 0; i < 3; i++) expect((await app.update(key, update)).status).toBe(200)
    expect(await versions()).toEqual(before)
    // The statements run, and match no row.
    expect(app.queries.filter(q => q.includes('UPDATE computers'))).toEqual([])
    expect(await rows()).toBe(3)
  })

  it('takes the last of two items with one ID', async () => {
    await app.update(key, body({ sessions: [session('s1', { title: 'first' }), session('s1', { title: 'second' })] }))
    expect(await app.db.query('SELECT title FROM sessions')).toEqual([{ title: 'second' }])
  })

  it('replaces an older version', async () => {
    await app.update(key, full())
    await app.update(key, body({ sessions: [session('s1', { title: 'New', status: 'asleep' })], claims: [claim('c1', { result: 'contradicted' })] }))
    expect(await app.db.query('SELECT title, status FROM sessions')).toEqual([{ title: 'New', status: 'asleep' }])
    expect(await app.db.query('SELECT result FROM claims')).toEqual([{ result: 'contradicted' }])
    expect((await app.db.query('SELECT items FROM computers'))[0]).toEqual({ items: 3 })
  })

  it('writes an empty update down at most once an hour', async () => {
    await app.update(key, body())
    app.queries.length = 0
    for (let minutes = 15; minutes < 60; minutes += 15) {
      app.clock.offset = minutes * 60_000
      await app.update(key, body())
    }
    // Not even read.
    expect(app.queries).toEqual([])
    app.clock.offset = HEARTBEAT_WRITE_MS + 1000
    await app.update(key, body())
    expect(writes()).toEqual(['UPDATE computers SET last_sync_at = $2 WHERE id = $1'])
    // Memory still knows the newest time.
    const [computer] = await app.store.computers()
    expect(app.store.lastSync(computer)).toBeGreaterThanOrEqual(Date.now() + HEARTBEAT_WRITE_MS)
  })

  it('keeps the newest sync time through a clean stop', async () => {
    await app.update(key, body())
    app.clock.offset = 30 * 60_000
    await app.update(key, body())
    await app.store.flush()
    await app.restart()
    const [computer] = await app.store.computers()
    expect(app.store.lastSync(computer)).toBeGreaterThanOrEqual(Date.now() + 29 * 60_000)
  })
})

describe('two computers', () => {
  it('cannot change each other\'s rows', async () => {
    const other = await app.addComputer('Demo desktop')
    await app.update(key, full())
    const before = await versions()
    const reply = await app.update(other.key, body({
      sessions: [session('s1', { title: 'taken over' })],
      responses: [response('m1', { usage: { ...usage, output: 9 } })],
      claims: [claim('c1', { result: 'contradicted' })],
    }))
    expect(reply.status).toBe(200)
    expect((await versions()).filter(v => v.id !== String(other.id))).toEqual(before.filter(v => v.id !== String(other.id)))
    expect(await app.db.query('SELECT title, computer_id FROM sessions')).toEqual([{ title: 'Title s1', computer_id: id }])
    // Nor in memory.
    expect((await app.store.content()).sessions.get('s1')!.title).toBe('Title s1')
  })

  it('keep their own rows apart', async () => {
    const other = await app.addComputer('Demo desktop')
    await app.update(key, full())
    await app.update(other.key, body({ sessions: [session('s2')], responses: [response('m2', { sessionId: 's2' })] }))
    expect((await app.db.query('SELECT name, items FROM computers ORDER BY name'))).toEqual([{ name: 'Demo desktop', items: 2 }, { name: 'Demo laptop', items: 3 }])
  })
})

describe('the storage limit', () => {
  let small: TestApp
  let smallKey: string
  beforeEach(async () => {
    small = await startApp({ maxRows: 3 })
    smallKey = (await small.addComputer()).key
  })
  afterEach(() => small.close())

  it('refuses a whole update that would pass it, and says why', async () => {
    expect((await small.update(smallKey, full())).status).toBe(200)
    const reply = await small.update(smallKey, body({ sessions: [session('s1', { title: 'changed' })], responses: [response('m2')] }))
    expect(reply.status).toBe(507)
    expect(JSON.parse(reply.text)).toMatchObject({ code: 'storage_full', error: expect.stringContaining('3 rows') })
    expect(await small.db.query('SELECT title FROM sessions')).toEqual([{ title: 'Title s1' }])
    expect(await small.db.query('SELECT COUNT(*) AS n FROM responses')).toEqual([{ n: 1 }])
  })

  it('limits all computers together too', async () => {
    await small.update(smallKey, full())
    const second = await small.addComputer('Demo desktop')
    expect((await small.update(second.key, body({ responses: [response('a'), response('b'), response('c')] }))).status).toBe(200)
    const third = await small.addComputer('Demo tablet')
    const reply = await small.update(third.key, body({ responses: [response('d')] }))
    expect(reply.status).toBe(507)
    expect(JSON.parse(reply.text).error).toContain('The web app has reached its storage limit of 6 rows')
  })

  it('still takes changes to rows it has, and other computers', async () => {
    await small.update(smallKey, full())
    expect((await small.update(smallKey, body({ sessions: [session('s1', { title: 'changed' })] }))).status).toBe(200)
    const other = await small.addComputer('Demo desktop')
    expect((await small.update(other.key, body({ responses: [response('m2')] }))).status).toBe(200)
    // And keeps what it has after a restart.
    await small.restart()
    expect((await small.update(smallKey, body({ responses: [response('m3')] }))).status).toBe(507)
  })
})

describe('a stolen or broken key', () => {
  it('cannot fill the database with long texts', async () => {
    const small = await startApp({ maxBytes: 20_000 })
    try {
      const { key: smallKey } = await small.addComputer()
      const long = (from: number) => Array.from({ length: 20 }, (_, i) => response(`m${from + i}`, { skill: 'x'.repeat(120), task: 'y'.repeat(120) }))
      let reply = await small.update(smallKey, body({ responses: long(0) }))
      for (let i = 1; reply.status === 200 && i < 10; i++) reply = await small.update(smallKey, body({ responses: long(i * 20) }))
      expect(reply.status).toBe(507)
      expect(JSON.parse(reply.text)).toMatchObject({ code: 'storage_full' })
    } finally {
      await small.close()
    }
  })

  it('can be cancelled without loading what it sent', async () => {
    await app.update(key, body({ responses: [response()], sessions: [session()] }))
    const cookie = await app.cookie()
    await app.restart()
    app.queries.length = 0
    expect((await app.ask({ path: '/computers', cookie })).status).toBe(200)
    expect((await app.ask({ path: `/computers?confirm=cancel&id=${id}`, cookie })).text).toContain('Yes, cancel it')
    expect((await app.ask({ method: 'POST', path: '/computers', body: `action=cancel&id=${id}`, cookie, origin: true })).status).toBe(303)
    expect(app.queries.some(text => /FROM (responses|sessions|claims)/.test(text))).toBe(false)
    expect((await app.update(key, body())).status).toBe(401)
  })

  it('stops working when it is cancelled in the database itself', async () => {
    await app.update(key, body({ responses: [response('m1')] }))
    await app.db.query('UPDATE computers SET revoked_at = 1')
    expect((await app.update(key, body({ responses: [response('m2')] }))).status).toBe(401)
    expect(await count('responses')).toBe(1)
    expect((await app.update(key, body())).status).toBe(401)
  })

  it('cannot send times far in the future', async () => {
    const later = Date.now() + 3 * 86_400_000
    for (const parts of [{ responses: [response('m1', { at: later })] }, { sessions: [session('s1', { lastActivityAt: later })] }, { claims: [claim('c1', { claimedAt: later })] }]) {
      expect((await app.update(key, body(parts))).status).toBe(400)
    }
    expect((await app.update(key, body({ responses: [response('m1', { at: Date.now() + 60_000 })] }))).status).toBe(200)
  })

  it('cannot make the Now page huge', async () => {
    await app.update(key, body({ sessions: Array.from({ length: 300 }, (_, i) => session(`s${i}`, { needsInput: true })) }))
    const page = await app.ask({ path: '/', cookie: await app.cookie() })
    expect(page.text.match(/<li class="card">/g)!.length).toBe(100)
    expect(page.text).toContain('200 older sessions not shown')
  })
})
