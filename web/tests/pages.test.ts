import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { costColumns, niceMax } from '../src/views/charts.ts'
import { LIVE_MS } from '../src/views/layout.ts'
import { body, claim, projectNeeds, response, session, startApp, usage, type TestApp } from './helpers.ts'

let app: TestApp
let key: string
let cookie: string
beforeEach(async () => {
  app = await startApp()
  ;({ key } = await app.addComputer())
  cookie = await app.cookie()
})
afterEach(() => app.close())

const page = async (path: string) => {
  const reply = await app.ask({ path, cookie })
  expect(reply.status, path).toBe(200)
  return reply.text
}
const text = (html: string) => html.replace(/<title>[^<]*<\/title>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const form = (fields: Record<string, string>) =>
  app.ask({ method: 'POST', path: '/computers', cookie, origin: true, body: new URLSearchParams(fields).toString() })
const HOUR = 3_600_000

describe('text from a computer', () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&'

  it('is only ever text, on every page', async () => {
    const other = await app.addComputer(evil.slice(0, 60))
    const first = await app.update(other.key, body({ sessions: [session('s9', { title: evil, project: '<b>proj', needsInput: true })] }))
    const second = await app.update(key, body({
      sessions: [session('s1', { title: evil, project: '<b>proj' })],
      responses: [response('m1', { skill: '<svg onload=alert(3)>', model: '<i>model</i>' }), response('m2', { model: 'claude-sonnet-5-6', skill: '"><script>x' })],
      claims: [claim('c1', { reason: evil.slice(0, 40), evidenceUrl: 'https://github.com/a/b#"><script>' })],
      projects: projectNeeds({ working: [{ id: 9, title: evil, machine: '<i>model</i>', summary: evil, detail: evil }] }, {
        name: evil, link: 'https://github.com/a/b#"><script>', needs: [{ id: 8, title: evil, detail: evil.repeat(4), link: null, agents: [{ title: evil, machine: '<i>model</i>' }] }],
        issuesForYou: [{ ref: '#1', title: evil, link: null, priority: '<b>proj', body: evil }],
      }),
    }))
    expect([first.status, second.status]).toEqual([200, 200])
    let all = ''
    for (const path of ['/', '/tasks', '/tasks?need=8', '/tasks?work=9', '/cost', '/skills', '/claims', '/computers']) all += await page(path)
    for (const raw of ['<script', '<img', '<b>proj', '<svg onload', '<i>model']) expect(all).not.toContain(raw)
    expect(all).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(all).toContain('&lt;b&gt;proj')
    expect(all).toContain('&lt;svg onload=alert(3)&gt;')
    expect(all).toContain('&lt;i&gt;model&lt;/i&gt;')
    expect(all).not.toMatch(/href="https:\/\/github\.com\/a\/b#">/)
  })
})

describe('the Agent Tasks page', () => {
  it('shows what needs you, the issues in two sets, and what agents do, closed until opened', async () => {
    expect(text(await page('/tasks'))).toContain('Nothing here yet')
    await app.update(key, body({ projects: projectNeeds({ toReview: 2, working: [{ id: 6, title: 'Reading list', machine: 'laptop', summary: null, detail: null }] }) }))
    const html = await page('/tasks')
    const shown = text(html)
    expect(shown).toContain('1 thing needs you, 2 agents working at the last refresh')
    expect(shown).toContain('Tide Tables 1 needs you, 1 working')
    expect(shown).toMatch(/Needs you Choose a map provider The agent suggests A\./)
    expect(shown).toMatch(/Issues that need you #14 Pick a map provider high Issues agents can do on their own #17 Cache tide charts/)
    expect(shown).toContain('Working (1) Tide chart cache laptop Builds the cache.')
    expect(shown).toContain('No project Working (1) Reading list laptop No description yet.')
    expect(shown).toContain('2 agents had said something new')
    expect(html).toContain('<details class="working">')
    expect(html).toContain('<details class="card project" open>')
  })

  it('cuts a long text at 151 characters, with the rest a tap away', async () => {
    const long = 'words'.repeat(60)
    await app.update(key, body({ projects: projectNeeds({}, { needs: [{ id: 1, title: 'x', detail: long, link: null, agents: [] }] }) }))
    const html = await page('/tasks')
    expect(/<span class="short">([^<]*)</.exec(html)![1]).toHaveLength(151)
    expect(html).toContain(`<span class="full">${long}</span>`)
  })

  it('has a page for each need and each piece of work', async () => {
    await app.update(key, body({ projects: projectNeeds() }))
    const need = text(await page('/tasks?need=1'))
    expect(need).toMatch(/Choose a map provider The agent suggests A\. #14 Asked by Tide chart cache laptop/)
    expect(need).toContain('Issues in Tide Tables')
    expect(need).toContain('Two are left.')
    expect(text(await page('/tasks?work=5'))).toMatch(/Tide chart cache Builds the cache\. Tests come next\./)
    for (const gone of ['/tasks?need=99', '/tasks?work=1', '/tasks?need=x']) expect(text(await page(gone))).toContain('no longer on the list')
  })

  it('keeps the list through a restart, replaces it whole, and removes it when told to', async () => {
    await app.update(key, body({ projects: projectNeeds() }))
    await app.restart()
    cookie = await app.cookie()
    expect(text(await page('/tasks'))).toContain('Tide Tables')
    await app.update(key, body())
    expect(text(await page('/tasks'))).toContain('Tide Tables')
    await app.update(key, body({ projects: projectNeeds({}, { name: 'Recipe Box' }) }))
    expect(text(await page('/tasks'))).toContain('Recipe Box')
    expect(text(await page('/tasks'))).not.toContain('Tide Tables')
    await app.update(key, body({ projects: null }))
    expect(text(await page('/tasks'))).toContain('Nothing here yet')
    expect((await app.db.query('SELECT * FROM project_needs')).length).toBe(0)
  })

  it('shows a list that an earlier version stored', async () => {
    const { id } = await app.addComputer('Old')
    await app.db.query('INSERT INTO project_needs (computer_id, report) VALUES ($1, $2)', [id, JSON.stringify({
      machines: [{ name: 'laptop', at: null }], toReview: 0, working: [{ title: 'A', machine: 'laptop' }],
      projects: [{ name: 'Older', main: true, link: null, needs: [{ title: 'Choose', detail: null, link: null }], issuesForYou: [], issuesForAgents: [], working: [] }],
    })])
    await app.restart()
    cookie = await app.cookie()
    expect(text(await page('/tasks'))).toContain('Older')
  })

  it('shows the list of the computer that synced last', async () => {
    const other = await app.addComputer('Demo desktop')
    await app.update(other.key, body({ projects: projectNeeds({}, { name: 'Older list' }) }))
    app.clock.offset = 1000
    await app.update(key, body({ projects: projectNeeds() }))
    expect(text(await page('/tasks'))).not.toContain('Older list')
  })
})

describe('live or "as of"', () => {
  const running = () => body({ sessions: [session('s1', { status: 'running', title: 'Build the thing' })] })

  it('shows a running session of a live computer as running', async () => {
    await app.update(key, running())
    const shown = text(await page('/'))
    expect(shown).toContain('Demo laptop : live, last sync')
    expect(shown).toContain('Running 1')
    expect(shown).not.toContain('Was running')
  })

  it('shows "was running" once the computer has been quiet for 35 minutes', async () => {
    await app.update(key, running())
    app.clock.offset = LIVE_MS - 60_000
    expect(text(await page('/'))).toContain('live, last sync')
    app.clock.offset = LIVE_MS + 60_000
    for (const path of ['/', '/cost', '/skills', '/claims', '/computers']) {
      expect(text(await page(path)), path).toMatch(/Demo laptop : as of [A-Z][a-z]{2} \d+, \d\d:\d\d/)
    }
    const shown = text(await page('/'))
    expect(shown).toContain('Was running')
    expect(shown).toContain('Running 0')
    expect(shown).not.toContain('●')
  })

  it('is never live with a cancelled key', async () => {
    await app.update(key, running())
    await app.store.cancelKey((await app.store.computers())[0].id)
    const shown = text(await page('/'))
    expect(shown).toContain('key cancelled')
    expect(shown).toContain('Was running')
  })

  it('says when nothing has arrived', async () => {
    expect(text(await page('/'))).toContain('Demo laptop : nothing received yet')
  })
})

describe('now', () => {
  it('puts sessions that need you first, then running, then the rest', async () => {
    const now = Date.now()
    await app.update(key, body({
      sessions: [
        session('a', { title: 'Finished earlier', lastActivityAt: now - 2 * HOUR }),
        session('b', { title: 'Busy building', status: 'running', lastActivityAt: now - 1000 }),
        session('c', { title: 'Asked something', needsInput: true, lastActivityAt: now - HOUR, subagents: 3 }),
        session('d', { title: 'Replied to you', unread: true, lastActivityAt: now - 3 * HOUR }),
        session('e', { title: 'Old question', needsInput: true, lastActivityAt: now - 10 * 24 * HOUR }),
        session('f', { title: null, project: null, model: null }),
      ],
    }))
    const shown = text(await page('/'))
    const order = ['Needs you 2', 'Asked something', 'Replied to you', 'Running 1', 'Busy building', 'Recent 3', 'Finished earlier', 'Old question']
    expect(order.map(words => shown.indexOf(words))).toEqual(order.map(words => shown.indexOf(words)).sort((a, b) => a - b))
    expect(order.every(words => shown.includes(words))).toBe(true)
    expect(shown).toContain('Asked you a question')
    expect(shown).toContain('Replied, not answered')
    expect(shown).toContain('Sub-agents 3')
    expect(shown).toContain('Untitled session f')
  })
})

describe('cost, skills and claims', () => {
  it('adds up two computers', async () => {
    const other = await app.addComputer('Demo desktop')
    const each = { ...usage, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }
    await app.update(key, body({ sessions: [session('s1')], responses: [response('m1', { usage: each })] }))
    await app.update(other.key, body({ sessions: [session('s2', { project: 'other-project' })], responses: [response('m2', { sessionId: 's2', usage: each, skill: 'demo-skill' })] }))
    const cost = text(await page('/cost'))
    // 1M input tokens of Sonnet 5.6 is $2.
    expect(cost).toContain('Total cost $4.00')
    expect(cost).toContain('API list prices. A Claude subscription doesn&#39;t bill these amounts.')
    expect(cost).toContain('demo-project')
    expect(cost).toContain('other-project')
    const skills = text(await page('/skills'))
    expect(skills).toContain('demo-skill')
    expect(skills).toContain('No skill')
    const computers = text(await page('/computers'))
    expect(computers).toContain('All computers Sessions 2 Cost $4.00')
  })

  it('lets no computer move another\'s cost to a different skill', async () => {
    const other = await app.addComputer('Demo desktop')
    await app.update(key, body({ responses: [response('m1')] }))
    // The same session ID, marked as a scheduled run of another skill.
    await app.update(other.key, body({ responses: [response('m2', { task: 'nightly', skill: 'taken-over', at: Date.now() - 60_000 })] }))
    const skills = text(await page('/skills'))
    expect(skills).toContain('No skill $0.03 50%')
    expect(skills).toContain('taken-over $0.03 50%')
  })

  it('takes a project only from the same computer\'s session', async () => {
    const other = await app.addComputer('Demo desktop')
    await app.update(key, body({ sessions: [session('s1', { project: 'first-project' })] }))
    await app.update(other.key, body({ responses: [response('m9', { sessionId: 's1' })] }))
    const cost = text(await page('/cost'))
    expect(cost).toContain('No project')
    expect(cost).not.toContain('first-project')
  })

  it('leaves unknown models out and says so', async () => {
    await app.update(key, body({ sessions: [session()], responses: [response('m1', { model: 'claude-new-9' })] }))
    expect(text(await page('/cost'))).toContain('tokens have no known price and are left out: claude-new-9')
  })

  it('keeps to the period, and ignores a made-up one', async () => {
    await app.update(key, body({ sessions: [session()], responses: [response('m1', { at: Date.now() - 10 * 24 * HOUR })] }))
    expect(text(await page('/cost?days=7'))).toContain('No usage in this period')
    expect(text(await page('/cost?days=30'))).toContain('Total cost')
    expect((await app.ask({ path: '/cost?days=5', cookie })).headers.location).toBe('/cost')
  })

  it('shows the score in words, contradicted first', async () => {
    await app.update(key, body({
      sessions: [session()],
      claims: [
        claim('c1'), claim('c2', { result: 'contradicted', reason: 'Still open.', claimedAt: Date.now() - HOUR }),
        claim('c3', { result: null, reason: null, evidenceUrl: null }), claim('c4', { result: 'unchecked' }),
        claim('c5', { dismissed: true, reason: 'Hidden one.' }),
      ],
    }))
    const shown = text(await page('/claims'))
    expect(shown).toContain('1 of 4 claims confirmed')
    expect(shown).toContain('1 contradicted')
    expect(shown.indexOf('Still open.')).toBeLessThan(shown.indexOf('✓ Confirmed'))
    expect(shown.indexOf('✕ Contradicted')).toBeLessThan(shown.indexOf('○ Not checked'))
    expect(shown).not.toContain('Hidden one.')
    expect(shown).toContain('1 marked "Not a claim"')
  })
})

describe('memory', () => {
  it('opens pages again without asking the database, and shows new data as it arrives', async () => {
    await app.update(key, body({ sessions: [session('s1', { title: 'First' })], responses: [response('m1')] }))
    await page('/')
    app.queries.length = 0
    for (const path of ['/', '/cost', '/skills', '/claims', '/computers', '/']) await page(path)
    expect(app.queries).toEqual([])
    await app.update(key, body({ sessions: [session('s2', { title: 'Second' })], responses: [response('m2')] }))
    app.queries.length = 0
    expect(await page('/')).toContain('Second')
    expect(text(await page('/computers'))).toContain('Sessions 2')
    expect(app.queries).toEqual([])
  })

  it('reads everything again after a restart, more than one page of rows too', async () => {
    const many = Array.from({ length: 999 }, (_, i) => response(`m${String(i).padStart(5, '0')}`))
    await app.update(key, body({ sessions: [session()], responses: many }))
    await app.db.query(`
      INSERT INTO responses SELECT id || '-' || n, computer_id, session_id, subagent, at, model, usage, skill, task
      FROM responses, generate_series(1, 25) n`)
    await app.restart()
    expect((await app.store.content()).responses.size).toBe(999 * 26)
  })
})

describe('computers', () => {
  const keyIn = (html: string) => /<textarea id="key"[^>]*>(mcs_[\w-]{43})<\/textarea>/.exec(html)?.[1]

  it('adds one and shows its key once', async () => {
    const added = await form({ action: 'add', name: 'Demo desktop' })
    const shown = keyIn(added.text)!
    expect(added.status).toBe(200)
    expect((await app.update(shown, body())).status).toBe(200)
    expect(await page('/computers')).not.toContain(shown)
    expect(added.text).toContain(app.url)
  })

  it('refuses a name that is taken, empty or too long', async () => {
    for (const [name, status] of [['Demo laptop', 409], ['  ', 400], ['x'.repeat(61), 400], ['a\nb', 400]] as const) {
      expect((await form({ action: 'add', name })).status, name).toBe(status)
    }
    expect((await form({ action: 'nonsense', id: '1' })).status).toBe(400)
    expect((await form({ action: 'cancel', id: '99999999999999999' })).status).toBe(400)
  })

  it('asks before it replaces or cancels a key', async () => {
    const [{ id }] = await app.store.computers()
    expect(text(await page(`/computers?confirm=new_key&id=${id}`))).toContain('The old key stops working')
    expect((await app.update(key, body())).status).toBe(200)
    const next = keyIn((await form({ action: 'new_key', id: String(id) })).text)!
    expect((await app.update(key, body())).status).toBe(401)
    expect((await app.update(next, body())).status).toBe(200)
    expect((await form({ action: 'cancel', id: String(id) })).headers.location).toBe('/computers')
    expect((await app.update(next, body())).status).toBe(401)
    expect((await form({ action: 'cancel', id: String(id) })).status).toBe(404)
  })

  it('does not take a huge form', async () => {
    expect((await form({ action: 'add', name: 'x'.repeat(5000) })).status).toBe(413)
  })
})

describe('charts', () => {
  it('rounds the top of the scale up', () => {
    expect([0, 0.7, 3, 40, 180].map(niceMax)).toEqual([1, 1, 5, 50, 200])
    expect(niceMax(2.3)).toBe(2.5)
  })

  it('makes weeks of a long period, with the same total', () => {
    const days = Array.from({ length: 200 }, (_, i) => ({ date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, cost: 1 }))
    const svg = costColumns(days).text
    expect(svg).toContain('Cost by week')
    expect(svg.match(/class="bar"/g)).toHaveLength(29)
    expect(svg).toContain('$7.00')
  })
})
