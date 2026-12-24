/**
 * The whole app. It receives updates from computers and shows them to one signed-in
 * person. It runs no commands, reads no files and calls no other address; the only
 * thing it connects to is its database.
 *
 * Without a sign-in only these answer: the health check, robots.txt, the sign-in page
 * and its style sheet, and, with a computer key, the routes computers send to.
 */

import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Config } from './config.ts'
import { LOGIN_PER_ADDRESS, LOGIN_WINDOW_MS, addressGroup, rateLimiter } from './limits.ts'
import { SECURITY_HEADERS, clientAddress, readBody, redirect, sameOrigin, send, sendHtml, sendJson } from './http.ts'
import { createPages } from './pages.ts'
import { verifyPassword } from './password.ts'
import { createReceiver } from './receive.ts'
import { endedCookie, makeSession, readCookie, sessionCookie, validSession } from './session.ts'
import type { Store } from './store.ts'
import { errorPage, loginPage, PAGES } from './views/layout.ts'
import { STYLE } from './views/style.ts'

export interface AppOptions {
  config: Pick<Config, 'passwordHash' | 'sessionSecret'>
  store: Store
  /** Only tests replace the clock. */
  now?: () => number
  log?: (line: string) => void
}

const MAX_FORM_BYTES = 4096
/** Each password check takes memory and time, so only a few run at once. */
const MAX_PASSWORD_CHECKS = 4
/** A form is a few bytes, so one that takes longer is only holding a place. */
const FORM_MS = 8_000
const PAGE_PATHS: string[] = PAGES.map(([path]) => path)
/** They answer with a computer key, never a sign-in. */
const SENDER_PATHS = ['/api/sync/updates', '/api/ingest', '/api/heartbeat']

export function createApp({ config, store, now = Date.now, log = console.error }: AppOptions): Server {
  const receive = createReceiver(store, config.sessionSecret, now)
  const pages = createPages(store, now)
  let checking = 0
  /**
   * Tries for each address. In memory only: the password is 192 random bits, so guessing is
   * hopeless anyway, and a stranger must not be able to wake the database or shut Joe out.
   */
  const mayTry = rateLimiter(LOGIN_PER_ADDRESS, LOGIN_WINDOW_MS, now)

  const signedIn = (req: IncomingMessage) => validSession(readCookie(req.headers.cookie), config, now())
  const addressName = (req: IncomingMessage) =>
    createHmac('sha256', config.sessionSecret).update(addressGroup(clientAddress(req))).digest('base64url')
  const ownAddress = (req: IncomingMessage) => {
    const host = String(req.headers.host ?? '')
    const local = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)
    return `${local ? 'http' : 'https'}://${host}`
  }

  const form = async (req: IncomingMessage) => {
    const timer = setTimeout(() => req.destroy(), FORM_MS)
    try {
      const body = await readBody(req, MAX_FORM_BYTES)
      return body === null ? null : new URLSearchParams(body)
    } finally {
      clearTimeout(timer)
    }
  }

  async function signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fields = await form(req)
    if (!fields) return sendHtml(res, 413, errorPage('Too long', 'That was too long.'))
    const password = fields.get('password') ?? ''
    if (checking >= MAX_PASSWORD_CHECKS) return sendHtml(res, 429, loginPage('Busy. Try again in a moment.'))
    checking++
    try {
      // Counted before the password is looked at, so tries sent together can't all get through.
      if (!mayTry(addressName(req))) return sendHtml(res, 429, loginPage('Too many tries. Wait 15 minutes.'))
      if (!await verifyPassword(password, config.passwordHash)) return sendHtml(res, 401, loginPage('That password isn\'t right.'))
      redirect(res, '/', { 'set-cookie': sessionCookie(makeSession(config, now())) })
    } finally {
      checking--
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url ?? '/'
    const split = target.indexOf('?')
    const path = split < 0 ? target : target.slice(0, split)
    const query = new URLSearchParams(split < 0 ? '' : target.slice(split + 1))
    const read = req.method === 'GET' || req.method === 'HEAD'

    // Everything that answers without a sign-in. A GET route answers HEAD too.
    switch (`${read ? 'GET' : req.method} ${path}`) {
      case 'GET /api/health':
        return sendJson(res, 200, { ok: true })
      case 'GET /robots.txt':
        return send(res, 200, 'text/plain; charset=utf-8', 'User-agent: *\nDisallow: /\n')
      case 'GET /static/app.css':
        return send(res, 200, 'text/css; charset=utf-8', STYLE)
      case 'POST /api/sync/updates':
        // These three take a computer key and nothing else.
        return receive.updates(req, res)
      case 'POST /api/ingest':
        return receive.ingest(req, res)
      case 'POST /api/heartbeat':
        return receive.heartbeat(req, res)
      case 'GET /login':
        return signedIn(req) ? redirect(res, '/') : sendHtml(res, 200, loginPage())
      case 'POST /login':
        if (!sameOrigin(req)) return sendHtml(res, 403, errorPage('Refused', 'That request came from somewhere else.'))
        return signIn(req, res)
    }

    if (!signedIn(req)) {
      return path.startsWith('/api/') ? sendJson(res, 401, { error: 'Sign in first' }) : redirect(res, '/login')
    }
    if (!read && !sameOrigin(req)) return sendHtml(res, 403, errorPage('Refused', 'That request came from somewhere else.'))

    if (read && await pages.show(res, path, query, ownAddress(req))) return
    if (req.method === 'POST' && path === '/logout') return redirect(res, '/login', { 'set-cookie': endedCookie() })
    if (req.method === 'POST' && path === '/computers') {
      const fields = await form(req)
      if (!fields) return sendHtml(res, 413, errorPage('Too long', 'That was too long.'))
      return pages.change(res, fields, ownAddress(req))
    }
    const known = PAGE_PATHS.includes(path) || path === '/logout' || SENDER_PATHS.includes(path)
    return known
      ? sendHtml(res, 405, errorPage('Not allowed', 'That can\'t be done here.'))
      : sendHtml(res, 404, errorPage('Not found', 'There is no such page.'))
  }

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    handle(req, res).catch((error: unknown) => {
      // The kind of error only: its message can hold what was sent, or where the database is.
      log(`request failed: ${req.method === 'POST' ? 'POST' : 'GET'} ${describe(error)}`)
      if (res.headersSent) return res.destroy()
      if (SENDER_PATHS.includes(req.url ?? '')) return sendJson(res, 500, { error: 'Failed to store the update' })
      sendHtml(res, 500, errorPage('Something went wrong', 'Try again in a moment.'))
    })
  })
  server.requestTimeout = 60_000
  server.headersTimeout = 15_000
  // Requests Node refuses by itself get the same headers.
  server.on('clientError', (_error, socket) => {
    if (!socket.writable) return socket.destroy()
    const headers = Object.entries(SECURITY_HEADERS).map(([name, value]) => `${name}: ${value}`).join('\r\n')
    socket.end(`HTTP/1.1 400 Bad Request\r\n${headers}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`)
  })
  return server
}

/** A name and a code, never a message. */
export function describe(error: unknown): string {
  if (!(error instanceof Error)) return 'error'
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && /^\w{1,30}$/.test(code) ? `${error.name} ${code}` : error.name
}
