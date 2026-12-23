// Nothing secret in logs, errors or the database; settings; and what the bundle holds.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { beforeAll, describe, expect, it } from 'vitest'
import { describe as nameOf } from '../src/app.ts'
import { databaseUrl, readConfig } from '../src/config.ts'
import { options } from '../scripts/build.mjs'
import { PASSWORD, PASSWORD_HASH, SECRET, body, session, startApp } from './helpers.ts'

const web = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url))

describe('logs and errors', () => {
  it('hold no password, key, cookie, database address or sent text', async () => {
    const app = await startApp()
    const { key } = await app.addComputer()
    const cookie = await app.cookie()
    await app.signIn('a-wrong-password-ZZTYPED')
    await app.update(key, '{"ZZSENT":')
    const refused = await app.update(key, body({ sessions: [session('s1', { ZZFIELD: 'ZZSENT' })] }))
    // The database goes away.
    await app.db.query('DROP TABLE sessions, responses, claims, computers CASCADE')
    const failed = [await app.update(key, body({ sessions: [session('s1', { title: 'ZZSENT' })] })), await app.signIn(), await app.ask({ path: '/', cookie })]
    // Signing in doesn't need the database.
    expect(failed.map(r => r.status)).toEqual([500, 303, 500])
    expect(app.logs.length).toBeGreaterThan(0)
    const everything = [...app.logs, refused.text, ...failed.map(r => r.text)].join('\n')
    const password = new URL(app.databaseUrl).password
    for (const secret of [PASSWORD, PASSWORD_HASH, SECRET, key, cookie.split('=')[1], password || 'ZZNONE', 'ZZTYPED', 'ZZSENT', 'relation', ' at ']) {
      expect(everything).not.toContain(secret)
    }
    await app.close()
  })

  it('name an error, and never give its message', () => {
    const error = Object.assign(new Error('password=hunter2'), { code: '42P01' })
    expect(nameOf(error)).toBe('Error 42P01')
    expect(nameOf('text')).toBe('error')
  })
})

const good = { DATABASE_URL: 'postgres://u:p@db.example.com/x', WEB_PASSWORD_HASH: PASSWORD_HASH, SESSION_SECRET: SECRET }

describe('settings', () => {
  it('are all required, and there is no default password', () => {
    expect(() => readConfig({})).toThrow('Missing settings: DATABASE_URL, WEB_PASSWORD_HASH, SESSION_SECRET')
    for (const name of Object.keys(good)) expect(() => readConfig({ ...good, [name]: '' })).toThrow(name)
    expect(() => readConfig({ ...good, WEB_PASSWORD_HASH: 'letmein' })).toThrow('not a hash')
    expect(() => readConfig({ ...good, SESSION_SECRET: 'short' })).toThrow('shorter than 32')
    expect(readConfig(good)).toMatchObject({ port: 8080, host: '0.0.0.0', maxRowsPerComputer: 300_000 })
  })

  it('reach a database elsewhere only with its certificate checked', () => {
    expect(databaseUrl('postgres://u:p@db.example.com/x?sslmode=disable')).toContain('sslmode=verify-full')
    expect(databaseUrl('postgresql://u:p@db.example.com/x')).toContain('sslmode=verify-full')
    expect(databaseUrl('postgres://u:p@127.0.0.1:5999/x')).not.toContain('sslmode')
    expect(databaseUrl('postgres://u:p@127.0.0.1/x?host=db.example.com')).toContain('sslmode=verify-full')
    expect(() => databaseUrl('nonsense ZZ')).toThrow(/^DATABASE_URL is not a Postgres address$/)
  })
})

describe('the built app', () => {
  let inputs: string[]
  let code: string
  beforeAll(async () => {
    const result = await build({ ...options, write: false, metafile: true })
    inputs = Object.keys(result.metafile!.inputs)
    code = result.outputFiles![0].text
  })

  it('takes only the listed files from the main app', () => {
    const shared = readFileSync(web('shared-files.txt'), 'utf8').trim().split('\n')
    const used = inputs.filter(path => path.startsWith('../')).map(path => path.slice(3))
    expect(used.length).toBeGreaterThan(3)
    expect(used.filter(path => !shared.includes(path))).toEqual([])
    // Everything else is its own code or one of its two packages and what they need.
    for (const path of inputs.filter(p => !p.startsWith('../'))) expect(path).toMatch(/^(src\/|node_modules\/)/)
    const workflow = readFileSync(web('../.github/workflows/web.yml'), 'utf8')
    const covered = (path: string) => workflow.includes(`'${path}'`) || /src\/lib\/(claude-|sync\/)/.test(path)
    expect(shared.filter(path => !covered(path))).toEqual([])
  })

  it('has no way to run commands, and its own code reads no files and calls nowhere', () => {
    expect(code).not.toMatch(/child_process|\beval\(|node:vm|require\("vm"\)|worker_threads/)
    for (const path of inputs.filter(p => !p.startsWith('node_modules/'))) {
      const source = readFileSync(web(path), 'utf8')
      expect(source, path).not.toMatch(/from '(node:)?(fs|child_process|net|tls|dns|http2|https|dgram)(\/promises)?'/)
      expect(source, path).not.toMatch(/\bfetch\(|\brequest\(/)
    }
  })

  it('starts only with its settings, answers the health check without a database, and stops on SIGTERM', async () => {
    const out = web(`dist/test-${randomBytes(4).toString('hex')}.cjs`)
    await build({ ...options, outfile: out })
    const run = (env: Record<string, string>) => {
      const child = spawn(process.execPath, [out], { env: { PATH: process.env.PATH!, ...env } })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { output += chunk })
      const exited = new Promise<number | null>(resolve => child.on('exit', resolve))
      return { child, exited, output: () => output }
    }
    const refused = run({ DATABASE_URL: 'postgres://u:ZZDBPASS@127.0.0.1:1/x', SESSION_SECRET: 'ZZSHORT', WEB_PASSWORD_HASH: PASSWORD_HASH })
    expect(await refused.exited).toBe(1)
    expect(refused.output()).toContain('Not starting. SESSION_SECRET')
    expect(refused.output()).not.toMatch(/ZZ/)

    const port = await new Promise<number>(resolve => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo
        probe.close(() => resolve(port))
      })
    })
    // No database listens on port 1.
    const app = run({ ...good, DATABASE_URL: 'postgres://u:ZZDBPASS@127.0.0.1:1/x', PORT: String(port), HOST: '127.0.0.1' })
    await expect.poll(async () => (await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.status, { timeout: 10_000 }).toBe(200)
    const asked = await fetch(`http://127.0.0.1:${port}/api/sync/updates`, { method: 'POST', headers: { authorization: `Bearer mcs_${'a'.repeat(43)}` } })
    expect(asked.status).toBe(500)
    app.child.kill('SIGTERM')
    expect(await app.exited).toBe(0)
    expect(app.output()).toContain('request failed: POST')
    expect(app.output()).not.toMatch(/ZZ/)
    const { rmSync } = await import('node:fs')
    rmSync(out)
  })
})
