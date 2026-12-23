import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashPassword, isPasswordHash, verifyPassword } from '../src/password.ts'
import { SESSION_SECONDS, makeSession, validSession } from '../src/session.ts'
import { addressGroup } from '../src/limits.ts'
import { PASSWORD, PASSWORD_HASH, SECRET, body, startApp, type TestApp } from './helpers.ts'

let app: TestApp
beforeEach(async () => { app = await startApp() })
afterEach(() => app.close())

const from = (address: string) => ({ 'x-forwarded-for': address })
const signedIn = async (cookie: string) => (await app.ask({ path: '/', cookie })).status === 200
const WRONG = 'not-the-password'

describe('the password', () => {
  it('is stored as a salted scrypt hash', async () => {
    const [a, b] = [await hashPassword('one two three'), await hashPassword('one two three')]
    expect(isPasswordHash(a)).toBe(true)
    expect(a).not.toBe(b)
    expect(a).not.toContain('one')
    expect(await verifyPassword('one two three', a)).toBe(true)
    expect(await verifyPassword('one two thre', a)).toBe(false)
    expect(await verifyPassword('x', 'plain')).toBe(false)
  })

  it('signs in with the right one only', async () => {
    for (const wrong of [WRONG, '', `${PASSWORD} `]) {
      const reply = await app.signIn(wrong)
      expect(reply.status).toBe(401)
      expect(reply.headers['set-cookie']).toBeUndefined()
    }
    const reply = await app.signIn()
    expect([reply.status, reply.headers.location]).toEqual([303, '/'])
    expect(reply.headers['set-cookie']![0]).toMatch(
      new RegExp(`^__Host-mc_web=[\\w.-]+; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}$`))
  })

  it('takes no sign-in from the address line', async () => {
    const reply = await app.ask({ path: `/login?password=${PASSWORD}` })
    expect(reply.headers['set-cookie']).toBeUndefined()
  })
})

describe('wrong passwords', () => {
  it('are limited for each address, even for the right password after them', async () => {
    for (let i = 0; i < 5; i++) expect((await app.signIn(WRONG, from('203.0.113.1'))).status).toBe(401)
    expect((await app.signIn(WRONG, from('203.0.113.1'))).status).toBe(429)
    expect((await app.signIn(PASSWORD, from('203.0.113.1'))).status).toBe(429)
    expect((await app.signIn(PASSWORD, from('203.0.113.2'))).status).toBe(303)
  })

  it('counts the last address in X-Forwarded-For, which the caller cannot make up', async () => {
    for (let i = 0; i < 5; i++) await app.signIn(WRONG, from(`198.51.100.${i}, 203.0.113.9`))
    expect((await app.signIn(WRONG, from('192.0.2.1, 203.0.113.9'))).status).toBe(429)
  })

  it('from strangers cannot shut the owner out', async () => {
    for (let i = 0; i < 60; i++) await app.signIn(WRONG, from(`203.0.113.${i}`))
    expect((await app.signIn(PASSWORD, from('198.51.100.200'))).status).toBe(303)
  })

  it('count one IPv6 network as one address', async () => {
    for (let i = 0; i < 5; i++) await app.signIn(WRONG, from(`2001:db8:1:2::${i + 1}`))
    expect((await app.signIn(PASSWORD, from('2001:db8:1:2:ffff::9'))).status).toBe(429)
    expect((await app.signIn(PASSWORD, from('2001:db8:1:3::1'))).status).toBe(303)
    expect(addressGroup('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(addressGroup('2001:DB8:0001::1')).toBe(addressGroup('2001:db8:1:0:5::'))
  })

  it('cannot get through by arriving together', async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, () => app.signIn(WRONG, from('203.0.113.3'))))
    expect(replies.filter(r => r.status === 401).length).toBeLessThanOrEqual(5)
    expect(replies.every(r => r.status === 401 || r.status === 429)).toBe(true)
  })

  it('are forgotten after 15 minutes', async () => {
    for (let i = 0; i < 5; i++) await app.signIn(WRONG, from('203.0.113.4'))
    expect((await app.signIn(PASSWORD, from('203.0.113.4'))).status).toBe(429)
    app.clock.offset = 16 * 60_000
    expect((await app.signIn(PASSWORD, from('203.0.113.4'))).status).toBe(303)
  })
})

describe('the database', () => {
  it('is not touched by anyone who is not signed in, also right after a start', async () => {
    await app.restart()
    app.queries.length = 0
    await app.signIn(WRONG, from('203.0.113.5'))
    await app.signIn('', from('203.0.113.6'))
    for (const path of ['/', '/login', '/cost', '/robots.txt', '/api/health', '/static/app.css', '/nothing']) await app.ask({ path })
    await app.update('not-a-key', body())
    expect(app.queries).toEqual([])
  })
})

describe('the session cookie', () => {
  it('signs in, and nothing changed in it does', async () => {
    const cookie = await app.cookie()
    expect(await signedIn(cookie)).toBe(true)
    const [name, value] = cookie.split('=')
    const [expires, nonce, signature] = value.split('.')
    for (const changed of [
      `${Number(expires) + 1}.${nonce}.${signature}`,
      `${expires}.${'A'.repeat(16)}.${signature}`,
      `${expires}.${nonce}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
      `${expires}.${nonce}`, '', `${value}.x`,
    ]) expect(await signedIn(`${name}=${changed}`)).toBe(false)
    expect(await signedIn(`mc_web=${value}`)).toBe(false)
  })

  it('ends after 30 days', async () => {
    const cookie = await app.cookie()
    app.clock.offset = (SESSION_SECONDS - 60) * 1000
    expect(await signedIn(cookie)).toBe(true)
    app.clock.offset = (SESSION_SECONDS + 1) * 1000
    expect(await signedIn(cookie)).toBe(false)
  })

  it('ends everywhere when the session secret or the password changes', async () => {
    const keys = { sessionSecret: SECRET, passwordHash: PASSWORD_HASH }
    const value = makeSession(keys, Date.now())
    expect(validSession(value, keys, Date.now())).toBe(true)
    expect(validSession(value, { ...keys, sessionSecret: `${SECRET}x` }, Date.now())).toBe(false)
    expect(validSession(value, { ...keys, passwordHash: await hashPassword('other') }, Date.now())).toBe(false)
  })

  it('is removed by signing out', async () => {
    const cookie = await app.cookie()
    const reply = await app.ask({ method: 'POST', path: '/logout', cookie, origin: true })
    expect([reply.status, reply.headers.location]).toEqual([303, '/login'])
    expect(reply.headers['set-cookie']![0]).toContain('__Host-mc_web=; ')
    expect(reply.headers['set-cookie']![0]).toContain('Max-Age=0')
  })

  it('keeps working after a restart', async () => {
    const cookie = await app.cookie()
    await app.restart()
    expect(await signedIn(cookie)).toBe(true)
  })
})

describe('posts from another site', () => {
  const others = () => ['https://example.com', 'null', `https://${app.host}.example.com`, 'http://evil.localhost', `ftp://${app.host}`]

  it('are refused, signing in included', async () => {
    const cookie = await app.cookie()
    for (const origin of [undefined, ...others()]) {
      for (const [path, form] of [['/login', `password=${PASSWORD}`], ['/computers', 'action=add&name=Sneaky'], ['/logout', '']]) {
        const reply = await app.ask({ method: 'POST', path, body: form, cookie: path === '/login' ? undefined : cookie, headers: origin ? { origin } : {} })
        expect(reply.status, `${path} from ${origin}`).toBe(403)
        expect(reply.headers['set-cookie']).toBeUndefined()
      }
    }
    expect(await app.store.computers()).toEqual([])
  })

  it('take only https, except for this computer itself', async () => {
    const cookie = await app.cookie()
    const post = (host: string, origin: string) => app.ask({ method: 'POST', path: '/logout', cookie, headers: { host, origin } })
    expect((await post('web.example.com', 'http://web.example.com')).status).toBe(403)
    expect((await post('web.example.com', 'https://web.example.com')).status).toBe(303)
  })
})
