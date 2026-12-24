// Every route, without a sign-in and with only a computer key.
import { connect } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { collectorKey } from '../src/collector.ts'
import { SECURITY_HEADERS } from '../src/http.ts'
import { PAGES } from '../src/views/layout.ts'
import { body, claim, response, session, startApp, type Reply, type TestApp } from './helpers.ts'

const MARK = 'ZZPRIVATE'
let app: TestApp
let key: string

beforeAll(async () => {
  app = await startApp()
  key = (await app.addComputer(`${MARK} computer`)).key
  const stored = await app.update(key, body({
    sessions: [session('s1', { title: `${MARK} title`, project: `${MARK}-project` })],
    responses: [response('m1', { skill: `${MARK}-skill`, model: `claude-${MARK}` })],
    claims: [claim('c1', { reason: `${MARK} reason` })],
  }))
  expect(stored.status).toBe(200)
})
afterAll(() => app.close())

const expectHeaders = (reply: Reply) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(reply.headers[name]).toBe(value)
  expect(reply.headers['x-powered-by']).toBeUndefined()
  expect(reply.headers.server).toBeUndefined()
}

const PRIVATE_PATHS = [
  ...PAGES.map(([path]) => path), '/cost?days=0', '/skills?days=0&runs=label', '/claims?days=0', '/computers?confirm=cancel&id=1',
  '/logout', '/api/sync', '/api/sync/computers', '/api/sync/settings', '/api/sync/preview', '/api/usage', '/static/', '/static/other.css',
  '/static/../cost', '//cost', '/COST', '/cost/', '/nothing', '/.env', '/api/health/x',
]
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

describe.each([
  ['without a sign-in', () => ({})],
  ['with a computer key', () => ({ key })],
  ['with a made-up cookie', () => ({ cookie: '__Host-mc_web=9999999999.aaaaaaaaaaaaaaaa.' + 'a'.repeat(43) })],
])('%s', (_who, credentials) => {
  it('nothing private answers', async () => {
    for (const path of PRIVATE_PATHS) {
      for (const method of METHODS) {
        const reply = await app.ask({ method, path, origin: true, body: method === 'GET' || method === 'HEAD' ? undefined : 'action=add&name=x', ...credentials() })
        expect([303, 401, 403], `${method} ${path}`).toContain(reply.status)
        if (reply.status === 303) expect(reply.headers.location).toBe('/login')
        expect(reply.text).not.toContain(MARK)
        expectHeaders(reply)
      }
    }
    expect(await app.store.computers()).toHaveLength(1)
  })
})

describe('without a sign-in, only these answer', () => {
  it('the health check, without touching the database', async () => {
    app.queries.length = 0
    const reply = await app.ask({ path: '/api/health' })
    expect([reply.status, JSON.parse(reply.text)]).toEqual([200, { ok: true }])
    expect(app.queries).toEqual([])
    expectHeaders(reply)
  })

  it('robots.txt, which turns everything away', async () => {
    const reply = await app.ask({ path: '/robots.txt' })
    expect([reply.status, reply.text]).toEqual([200, 'User-agent: *\nDisallow: /\n'])
    expectHeaders(reply)
  })

  it('the sign-in page and its style sheet, with nothing private in them', async () => {
    for (const path of ['/login', '/static/app.css']) {
      const reply = await app.ask({ path })
      expect(reply.status).toBe(200)
      expect(reply.text).not.toContain(MARK)
      expect(reply.text).not.toContain('<script')
      expectHeaders(reply)
    }
  })

  it.each(['/api/sync/updates', '/api/ingest', '/api/heartbeat'])('%s, only with POST and a key', async path => {
    for (const method of METHODS.filter(m => m !== 'POST')) {
      expect((await app.ask({ method, path, key })).status).toBe(401)
      expect((await app.ask({ method, path, key: collectorKey(key) })).status).toBe(401)
    }
    expect((await app.ask({ method: 'POST', path, body: '{}' })).status).toBe(401)
    const cookie = await app.cookie()
    expect((await app.ask({ method: 'POST', path, body: '{}', cookie, origin: true })).status).toBe(401)
  })

  it('has no inline script or style on any page', async () => {
    const cookie = await app.cookie()
    for (const path of PRIVATE_PATHS.slice(0, 9)) {
      const reply = await app.ask({ path, cookie })
      expect(reply.status, path).toBe(200)
      expect(reply.text).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i)
      expectHeaders(reply)
    }
  })

  it('sends the headers with answers Node makes itself', async () => {
    const [hostname, port] = app.host.split(':')
    const answer = await new Promise<string>(resolve => {
      const socket = connect(Number(port), hostname, () => socket.write('NONSENSE\r\n\r\n'))
      let text = ''
      socket.on('data', chunk => { text += chunk })
      socket.on('close', () => resolve(text))
    })
    expect(answer).toContain('400 Bad Request')
    expect(answer).toContain(`content-security-policy: ${SECURITY_HEADERS['content-security-policy']}`)
    expect(answer).toContain('x-robots-tag: noindex, nofollow')
  })

  it('answers 404 and 405 only when signed in', async () => {
    const cookie = await app.cookie()
    expect((await app.ask({ path: '/nothing', cookie })).status).toBe(404)
    expect((await app.ask({ method: 'DELETE', path: '/cost', cookie, origin: true })).status).toBe(405)
    expect((await app.ask({ path: '/logout', cookie })).status).toBe(405)
  })
})
