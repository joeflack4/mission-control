// Backup and restore, really done with pg_dump and pg_restore on throwaway databases with
// made-up data. Only gcloud is a stand-in: nothing real is touched.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { backup } from '../scripts/backup.ts'
import { connection, pgTool, run, withDatabase, type Tools } from '../scripts/pg.ts'
import { restore } from '../scripts/restore.ts'
import { SECRETS } from '../scripts/set-secrets.ts'
import { body, claim, makeDatabase, projectNeeds, response, session, startApp, type TestApp } from './helpers.ts'

const PROJECT = ['--project', 'demo-project-1']
const PASSWORD_MARK = 'ZZSECRETPW'

/** A test server that asks for no password still gets one in the address, to look for. */
function withPassword(url: string): string {
  const next = new URL(url)
  next.password ||= PASSWORD_MARK
  return next.toString()
}

function fake(address: string, extra: Partial<Tools> = {}) {
  const commands: string[] = []
  const printed: string[] = []
  const environments: NodeJS.ProcessEnv[] = []
  const tools: Tools = {
    platform: process.platform,
    env: process.env,
    askHidden: async () => address,
    print: line => printed.push(line),
    run: async (command, args, options) => {
      commands.push([command, ...args].join(' '))
      if (command === 'gcloud') return { status: 0, stdout: `${address}\n`, stderr: '' }
      if (options?.env) environments.push(options.env)
      return run(command, args, options)
    },
    ...extra,
  }
  return { tools, commands, printed, environments, shown: () => [...commands, ...printed].join('\n') }
}

/** Nothing that was shown holds the address or its password. */
function expectNoSecrets(shown: string, address: string): void {
  const { password } = new URL(address)
  expect(shown).not.toContain(address)
  expect(shown).not.toContain(PASSWORD_MARK)
  if (password !== 'test') expect(shown).not.toContain(password)
  expect(shown).not.toMatch(/postgres(ql)?:\/\/[^\s]*@/)
}

const sql = async (url: string, text: string) => {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return (await client.query(text)).rows
  } finally {
    await client.end()
  }
}

let folder: string
const cleanups: Array<() => Promise<void>> = []
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'mc-web-backup-test-')) })
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  rmSync(folder, { recursive: true, force: true })
})
const emptyDatabase = async () => {
  const database = await makeDatabase()
  cleanups.push(database.drop)
  return withPassword(database.url)
}
const backups = (dir = join(folder, 'backups')) => readdirSync(dir).sort()

/** An app with made-up data: one computer in use and one whose key was cancelled. */
let source: TestApp
let sourceUrl: string
let key: string
let cancelled: string
let file: string
beforeAll(async () => {
  source = await startApp()
  sourceUrl = withPassword(source.databaseUrl)
  ;({ key } = await source.addComputer('Demo laptop'))
  const other = await source.addComputer('Demo desktop')
  cancelled = other.key
  const sent = await source.update(key, body({
    sessions: [session('s1', { title: 'Tide chart \\. and "quotes"' }), session('s2', { needsInput: true })],
    responses: [response('m1', { skill: 'demo-skill' }), response('m2'), response('m3', { sessionId: 's2' })],
    claims: [claim()],
    projects: projectNeeds(),
  }))
  expect(sent.status, sent.text).toBe(200)
  expect((await source.update(cancelled, body({ sessions: [session('s3')] }))).status).toBe(200)
  await source.store.cancelKey(other.id)
  // Line breaks, and the mark that ends a table in the file, must not upset the row count.
  await source.db.query("UPDATE claims SET reason = E'Merged.\\n\\\\.\\nDone.\\u2028Twice.\\u2029'")
  await source.restart()
})
afterAll(() => source.close())

const EXPECTED = ['  claims: 1', '  computers: 2', '  project_needs: 1', '  responses: 3', '  sessions: 3', '  web_schema: 2']

async function makeBackup(): Promise<string> {
  const made = fake(sourceUrl)
  const dir = join(folder, 'backups')
  expect(await backup([...PROJECT, '--dir', dir], made.tools), made.shown()).toBe(0)
  return join(dir, backups()[0])
}

const pages = async (app: TestApp) => {
  const cookie = await app.cookie()
  const all: string[] = []
  for (const path of ['/', '/tasks', '/cost', '/skills', '/claims', '/computers']) {
    all.push((await app.ask({ path, cookie })).text)
  }
  return all
}

describe('backup', () => {
  it('writes a file for the owner only, says what it holds and shows no secret', async () => {
    const made = fake(sourceUrl)
    const dir = join(folder, 'backups')
    expect(await backup([...PROJECT, '--dir', dir], made.tools), made.shown()).toBe(0)
    const [name] = backups()
    expect(name).toMatch(/^mission-control-web-\d{8}T\d{9}Z\.dump$/)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
    expect(made.printed).toEqual(expect.arrayContaining(EXPECTED))
    expect(made.commands[1]).toBe(`gcloud secrets versions access latest --secret=${SECRETS.databaseUrl} --project demo-project-1`)
    expectNoSecrets(made.shown(), sourceUrl)
    const dump = made.environments.find(env => env.PGPASSWORD)!
    expect(dump.PGPASSWORD).toBe(decodeURIComponent(new URL(sourceUrl).password))
  })

  it('keeps the newest ones and touches no other file', async () => {
    const dir = join(folder, 'backups')
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'notes.txt'), 'mine')
    for (let day = 1; day <= 4; day++) {
      const made = fake(sourceUrl)
      expect(await backup([...PROJECT, '--dir', dir, '--keep', '2'], made.tools, () => new Date(Date.UTC(2026, 0, day)))).toBe(0)
    }
    expect(backups()).toEqual(['mission-control-web-20260103T000000000Z.dump', 'mission-control-web-20260104T000000000Z.dump', 'notes.txt'])
  })

  it('removes nothing older when the database holds no computers', async () => {
    const good = await makeBackup()
    const empty = await emptyDatabase()
    const app = await startApp({ databaseUrl: empty })
    await app.db.ready()
    await app.close()
    const made = fake(empty)
    expect(await backup([...PROJECT, '--dir', join(folder, 'backups'), '--keep', '1'], made.tools), made.shown()).toBe(0)
    expect(backups()).toHaveLength(2)
    expect(existsSync(good)).toBe(true)
  })

  it('leaves no file and removes nothing when it fails', async () => {
    const good = await makeBackup()
    const dir = join(folder, 'backups')
    const unreachable = 'postgresql://owner:ZZSECRETPW@127.0.0.1:1/web'
    const wrong = new URL(sourceUrl)
    wrong.pathname = '/no_such_database'
    const failing = [
      fake(unreachable),
      fake(wrong.toString()),
      fake('ZZSECRETPW is not an address'),
      fake('postgresql://owner:ZZSECRETPW@db.invalid/web'),
      // The server has no encryption, so an address that isn't this computer's name is refused.
      fake(sourceUrl.replace('127.0.0.1', '0.0.0.0').replace('localhost', '0.0.0.0')),
      fake(sourceUrl, { run: async () => ({ status: 1, stdout: 'ZZSECRETPW', stderr: 'ZZSECRETPW' }) }),
    ]
    // pg_dump itself failing, with the address in what it says.
    const dumpFails = fake(sourceUrl)
    const real = dumpFails.tools.run
    dumpFails.tools.run = async (command, args, options) => args.some(arg => arg.startsWith('--file='))
      ? { status: 1, stdout: '', stderr: sourceUrl }
      : real(command, args, options)
    for (const made of [...failing, dumpFails]) {
      expect(await backup([...PROJECT, '--dir', dir, '--keep', '1'], made.tools), made.shown()).toBe(1)
      expectNoSecrets(made.shown(), sourceUrl)
      expect(backups()).toEqual([good.slice(dir.length + 1)])
    }
  })

  it('says plainly when pg_dump is older than the database', async () => {
    const made = fake(sourceUrl)
    const real = made.tools.run
    made.tools.run = async (command, args, options) => args[0] === '--version'
      ? { status: 0, stdout: 'pg_dump (PostgreSQL) 9.6.1\n', stderr: '' }
      : real(command, args, options)
    expect(await backup([...PROJECT, '--dir', join(folder, 'backups')], made.tools)).toBe(1)
    expect(made.printed.join()).toMatch(/pg_dump is version 9, but the database is Postgres \d\d\. Install Postgres/)
    expect(backups()).toEqual([])
  })

  it('refuses a folder in a repository or open to others, and arguments it does not know', async () => {
    const repo = fileURLToPath(new URL('../backups-test', import.meta.url))
    const open = join(folder, 'open')
    mkdirSync(open)
    chmodSync(open, 0o755)
    for (const args of [['--dir', repo], ['--dir', open], ['--keep', '0'], ['--url', sourceUrl], [sourceUrl]]) {
      const made = fake(sourceUrl)
      expect(await backup([...PROJECT, ...args], made.tools), args.join(' ')).toBe(1)
      expect(made.commands).toEqual([])
      expectNoSecrets(made.shown(), sourceUrl)
    }
    expect(existsSync(repo)).toBe(false)
  })
})

describe('restore', () => {
  beforeEach(async () => { file = await makeBackup() })

  it('brings everything back: same pages, same keys', async () => {
    const target = await emptyDatabase()
    const made = fake(target)
    expect(await restore([file], made.tools), made.shown()).toBe(0)
    expect(made.printed).toEqual(expect.arrayContaining([...EXPECTED, 'Every table has as many rows as the backup.']))
    expectNoSecrets(made.shown(), target)

    const app = await startApp({ databaseUrl: target })
    cleanups.push(app.close)
    const before = await pages(source)
    expect(await pages(app)).toEqual(before)
    expect(before[2]).toContain('$')
    expect((await app.update(key, body({ sessions: [session('s4')] }))).status).toBe(200)
    expect((await app.update(cancelled, body())).status).toBe(401)
    // The identity column goes on from where it was.
    expect((await app.addComputer('Demo tablet')).id).toBe(3)
  })

  it('takes a database the app has set up but not filled', async () => {
    const target = await emptyDatabase()
    const app = await startApp({ databaseUrl: target })
    await app.db.ready()
    await app.close()
    const made = fake(target)
    expect(await restore([file], made.tools), made.shown()).toBe(0)
  })

  it('refuses a database with data, unless told to replace it', async () => {
    const target = await emptyDatabase()
    expect(await restore([file], fake(target).tools)).toBe(0)
    await sql(target, "DELETE FROM claims; UPDATE computers SET name = 'Changed' WHERE id = 1")
    const refused = fake(target)
    expect(await restore([file], refused.tools)).toBe(1)
    expect(refused.printed.join()).toContain('already has data')
    expect(await sql(target, 'SELECT name FROM computers WHERE id = 1')).toEqual([{ name: 'Changed' }])

    const replaced = fake(target)
    expect(await restore([file, '--replace'], replaced.tools), replaced.shown()).toBe(0)
    expect(await sql(target, 'SELECT name FROM computers WHERE id = 1')).toEqual([{ name: 'Demo laptop' }])
    expect(await sql(target, 'SELECT id FROM claims')).toEqual([{ id: 'c1' }])
  })

  it('refuses a database with other tables, even with --replace', async () => {
    const target = await emptyDatabase()
    await sql(target, 'CREATE TABLE someone_else (id integer)')
    const made = fake(target)
    expect(await restore([file, '--replace'], made.tools)).toBe(1)
    expect(made.printed.join()).toContain('has tables that the backup does not')
  })

  it('changes nothing when pg_restore fails', async () => {
    const target = await emptyDatabase()
    // A view in the way of one table: it isn't a table, so the check doesn't see it.
    await sql(target, 'CREATE VIEW sessions AS SELECT 1 AS id')
    const made = fake(target)
    expect(await restore([file], made.tools)).toBe(1)
    expect(made.printed.join()).toContain('The database was not changed')
    expect(await sql(target, "SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).toEqual([])
    expectNoSecrets(made.shown(), target)
  })

  it('refuses a broken file before it asks for a database', async () => {
    const whole = readFileSync(file)
    const flipped = Buffer.from(whole)
    flipped.fill(0x5a, Math.floor(whole.length * 0.7), Math.floor(whole.length * 0.7) + 40)
    const broken: Record<string, Buffer> = {
      empty: Buffer.alloc(0),
      text: Buffer.from('not a backup'),
      half: whole.subarray(0, whole.length / 2),
      short: whole.subarray(0, whole.length - 20),
      flipped,
    }
    for (const [name, bytes] of Object.entries(broken)) {
      const path = join(folder, name)
      writeFileSync(path, bytes)
      let asked = false
      const made = fake('', { askHidden: async () => { asked = true; return '' } })
      expect(await restore([path], made.tools), name).toBe(1)
      expect(made.printed.join(), name).toMatch(/can't be read|no tables of this web app/)
      expect(asked, name).toBe(false)
    }
  })

  it('never repeats an address, given as an argument or wrong', async () => {
    const address = 'postgresql://owner:ZZSECRETPW@127.0.0.1:1/web'
    for (const [args, given] of [[[file, address], address], [[address], address], [[file], address], [[file], 'ZZSECRETPW']] as const) {
      const made = fake(given)
      expect(await restore([...args], made.tools)).toBe(1)
      expectNoSecrets(made.shown(), address)
    }
  })
})

describe('how the address reaches the tools', () => {
  it('uses the direct Neon address, encrypted and with the certificate checked', async () => {
    const target = connection('postgresql://owner:p%40ss@ep-demo-1-pooler.eu.aws.neon.tech/web?sslmode=require&channel_binding=require')
    expect(target.env).toEqual({
      PGHOST: 'ep-demo-1.eu.aws.neon.tech', PGUSER: 'owner', PGPASSWORD: 'p@ss', PGDATABASE: 'web',
      PGSSLMODE: 'verify-full', PGCHANNELBINDING: 'require',
    })
    const seen: NodeJS.ProcessEnv[] = []
    let roots = ''
    await withDatabase({
      ...fake('').tools,
      env: { PATH: '/bin', PGSERVICE: 'elsewhere', PGHOSTADDR: '10.0.0.1' },
      run: async (_command, _args, options) => {
        seen.push(options!.env!)
        roots = readFileSync(options!.env!.PGSSLROOTCERT!, 'utf8')
        return { status: 0, stdout: '', stderr: '' }
      },
    }, target, 'pg_dump', [])
    expect(roots).toContain('BEGIN CERTIFICATE')
    expect(existsSync(seen[0].PGSSLROOTCERT!)).toBe(false)
    expect(Object.keys(seen[0]).sort()).toEqual([...Object.keys(target.env), 'PATH', 'PGSSLROOTCERT'].sort())
  })

  it('refuses settings that could send it somewhere else', () => {
    for (const extra of ['host=other.example.com', 'hostaddr=10.0.0.1', 'sslrootcert=/tmp/x', 'service=x']) {
      expect(() => connection(`postgresql://u:p@db.example.com/web?${extra}`)).toThrow('setting these scripts do not use')
    }
  })
})

// The scripts as the owner runs them, with a made-up gcloud on the PATH and wrappers that
// write down every argument pg_dump and pg_restore get.
describe('on the command line', () => {
  it('backs up and restores, with the address in no argument and no output', async () => {
    const bin = join(folder, 'bin')
    mkdirSync(bin)
    const log = join(folder, 'arguments.log')
    const address = sourceUrl
    const script = (name: string, text: string) => writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${text}\n`, { mode: 0o755 })
    writeFileSync(join(folder, 'address'), address, { mode: 0o600 })
    script('gcloud', `cat '${join(folder, 'address')}'`)
    for (const name of ['pg_dump', 'pg_restore'] as const) script(name, `exec '${pgTool(fake('').tools, name)}' "$@"`)
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PG_BIN: bin }
    const node = (name: string, args: string[], input = '') => spawnSync(process.execPath,
      [fileURLToPath(new URL(`../scripts/${name}.ts`, import.meta.url)), ...args], { env, input, encoding: 'utf8' })

    const dir = join(folder, 'backups')
    const made = node('backup', [...PROJECT, '--dir', dir])
    expect(made.status, made.stdout + made.stderr).toBe(0)
    const target = await emptyDatabase()
    const done = node('restore', [join(dir, backups()[0])], `${target}\n`)
    expect(done.status, done.stdout + done.stderr).toBe(0)
    expect(done.stdout).toContain('Every table has as many rows as the backup.')

    const args = readFileSync(log, 'utf8')
    expect(args).toContain('pg_dump --format=custom')
    expect(args).toContain('pg_restore --dbname=postgresql://')
    for (const url of [address, target]) {
      expectNoSecrets([args, made.stdout, made.stderr, done.stdout, done.stderr].join('\n'), url)
      expect(args).not.toContain(new URL(url).pathname.slice(1))
    }
  })
})
