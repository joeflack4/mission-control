/** The app on a free port with a database of its own. All data is made up. */

import { randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { createApp } from '../src/app.ts'
import { createDb, type Db } from '../src/db.ts'
import { hashPassword } from '../src/password.ts'
import { createStore, type Store } from '../src/store.ts'

const ADMIN_URL = process.env.TEST_DATABASE_URL
if (!ADMIN_URL) throw new Error('Set TEST_DATABASE_URL to a Postgres server used only for tests (see README.md).')

export async function makeDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `web_test_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: ADMIN_URL })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  await admin.end()
  const url = new URL(ADMIN_URL!)
  url.pathname = `/${name}`
  return {
    url: url.toString(),
    drop: async () => {
      const client = new pg.Client({ connectionString: ADMIN_URL })
      await client.connect()
      await client.query(`DROP DATABASE ${name} WITH (FORCE)`)
      await client.end()
    },
  }
}

export const PASSWORD = randomBytes(24).toString('base64url')
export const PASSWORD_HASH = await hashPassword(PASSWORD)
export const SECRET = randomBytes(32).toString('base64url')

export interface Reply {
  status: number
  headers: IncomingHttpHeaders
  text: string
}

export interface Ask {
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
  cookie?: string
  /** Send the address's own Origin, as a browser does with a form. */
  origin?: boolean
  key?: string
}

export interface TestApp {
  url: string
  host: string
  databaseUrl: string
  db: Db
  store: Store
  server: Server
  logs: string[]
  /** Statements sent to the database, the ones inside transactions included. */
  queries: string[]
  clock: { offset: number; now: () => number }
  ask: (options: Ask) => Promise<Reply>
  signIn: (password?: string, headers?: Record<string, string>) => Promise<Reply>
  cookie: () => Promise<string>
  addComputer: (name?: string) => Promise<{ id: number; key: string }>
  update: (key: string, body: unknown) => Promise<Reply>
  /** As after Cloud Run stops the app and starts it again: same database, empty memory. */
  restart: () => Promise<void>
  close: () => Promise<void>
}

export async function startApp(
  options: { maxRows?: number; maxBytes?: number; secret?: string; passwordHash?: string; databaseUrl?: string } = {},
): Promise<TestApp> {
  // A database given by the caller, such as a restored one, is the caller's to drop.
  const database = options.databaseUrl ? { url: options.databaseUrl, drop: async () => {} } : await makeDatabase()
  const clock = { offset: 0, now: () => Date.now() + clock.offset }
  const logs: string[] = []
  const queries: string[] = []

  const app = { databaseUrl: database.url, logs, queries, clock } as TestApp

  const start = async () => {
    const inner = createDb(database.url, () => {})
    const db: Db = {
      ...inner,
      query: (text, values) => {
        queries.push(text)
        return inner.query(text, values)
      },
      transaction: work => inner.transaction(query => work((text, values) => {
        queries.push(text)
        return query(text, values)
      })),
    }
    const store = createStore(db, options.maxRows ?? 300_000, clock.now, options.maxBytes)
    const server = createApp({
      config: { passwordHash: options.passwordHash ?? PASSWORD_HASH, sessionSecret: options.secret ?? SECRET },
      store,
      now: clock.now,
      log: line => logs.push(line),
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    app.host = `127.0.0.1:${(server.address() as AddressInfo).port}`
    app.url = `http://${app.host}`
    app.db = db
    app.store = store
    app.server = server
  }

  const stop = async () => {
    app.server.closeAllConnections()
    await new Promise<void>(resolve => app.server.close(() => resolve()))
    await app.db.end()
  }

  app.ask = ({ method = 'GET', path, headers = {}, body, cookie, origin, key }) => new Promise((resolve, reject) => {
    const sent: Record<string, string> = { ...headers }
    if (cookie) sent.cookie = cookie
    if (origin) sent.origin = app.url
    if (key) sent.authorization = `Bearer ${key}`
    if (body !== undefined) sent['content-length'] = String(Buffer.byteLength(body))
    const req = httpRequest(`${app.url}${path}`, { method, headers: sent, agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
  app.signIn = (password = PASSWORD, headers = {}) =>
    app.ask({ method: 'POST', path: '/login', body: new URLSearchParams({ password }).toString(), origin: true, headers })
  app.cookie = async () => {
    const reply = await app.signIn()
    if (reply.status !== 303) throw new Error(`sign-in answered ${reply.status}`)
    return reply.headers['set-cookie']![0].split(';')[0]
  }
  app.addComputer = async (name = 'Demo laptop') => {
    const added = await app.store.addComputer(name)
    if (typeof added === 'string') throw new Error(added)
    return added
  }
  app.update = (key, body) => app.ask({
    method: 'POST', path: '/api/sync/updates', key, body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
  app.restart = async () => {
    await stop()
    queries.length = 0
    await start()
  }
  app.close = async () => {
    await stop()
    await database.drop()
  }

  await start()
  return app
}

// ---------- made-up items ----------

export const usage = { input: 100, output: 2000, cacheRead: 50_000, cacheWrite: 1000, cacheWrite1h: 0, webSearches: 0, fast: false, usOnly: false }
export const response = (id = 'm1', extra: object = {}) => ({
  id, sessionId: 's1', subagent: false, at: Date.now(), model: 'claude-sonnet-5-6', usage, skill: null, task: null, ...extra,
})
export const session = (id = 's1', extra: object = {}) => ({
  id, title: `Title ${id}`, project: 'demo-project', model: 'claude-sonnet-5-6', startedAt: Date.now() - 60_000,
  lastActivityAt: Date.now(), status: 'idle', subagents: 0, needsInput: false, unread: false, ...extra,
})
export const claim = (id = 'c1', extra: object = {}) => ({
  id, sessionId: 's1', kind: 'pr_merged', result: 'confirmed', claimedAt: Date.now(), reason: 'Merged.',
  evidenceUrl: 'https://github.com/demo-lab/app/pull/1', dismissed: false, ...extra,
})
export const projectNeeds = (extra: object = {}, project: object = {}) => ({
  machines: [{ name: 'laptop', at: Date.now() }, { name: 'desktop', at: Date.now() - 5_400_000 }], toReview: 0,
  projects: [{
    name: 'Tide Tables', main: true, link: 'https://github.com/demo-lab/tide-tables',
    needs: [{ id: 1, title: 'Choose a map provider', detail: 'The agent suggests A.', link: 'https://github.com/demo-lab/tide-tables/issues/14', agents: [{ title: 'Tide chart cache', machine: 'laptop' }] }],
    issuesForYou: [{ ref: '#14', title: 'Pick a map provider', link: 'https://github.com/demo-lab/tide-tables/issues/14', priority: 'high', body: 'Two are left.' }],
    issuesForAgents: [{ ref: '#17', title: 'Cache tide charts', link: null, priority: null, body: null }],
    working: [{ id: 5, title: 'Tide chart cache', machine: 'laptop', summary: 'Builds the cache.', detail: 'Tests come next.' }],
    ...project,
  }],
  working: [], ...extra,
})
export const body = (parts: object = {}) => ({ version: 4, responses: [], sessions: [], claims: [], ...parts })
