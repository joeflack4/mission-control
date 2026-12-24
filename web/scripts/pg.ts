/**
 * What backup.ts and restore.ts share: reaching a database with Postgres's own tools
 * without its address ever showing, and counting the rows in a backup file.
 *
 * The address holds the database's password. Other programs on the computer can see the
 * arguments of a command, so it is never one. The tools get its parts as environment
 * variables (PGHOST, PGPASSWORD and so on), which macOS and Linux show only to the same
 * user and to root. A password file would do the same, but would stay on disk if the
 * script were stopped halfway. What the tools and the database say on failure is not
 * printed, because it can hold parts of the address.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import pg from 'pg'
import { databaseUrl } from '../src/config.ts'

export const POSTGRES_APP = '/Applications/Postgres.app/Contents/Versions/latest/bin'

export interface Ran {
  /** Null when the command couldn't be started. */
  status: number | null
  stdout: string
  stderr: string
}

export interface Tools {
  /** Run a command. With `onLine`, its output is handed over line by line and not kept. */
  run: (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv; onLine?: (line: string) => void }) => Promise<Ran>
  /** Ask for a line without showing what is typed. */
  askHidden: (question: string) => Promise<string>
  print: (line: string) => void
  env: NodeJS.ProcessEnv
  platform: string
}

/** An error whose message is this script's own, so it is safe to print. */
export class Stop extends Error {}

export const run: Tools['run'] = (command, args, { env, onLine } = {}) => new Promise(resolve => {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-10_000) })
  // Only a line feed ends a row. Other characters that can pass for a line break may be in a title.
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk
    if (!onLine) return
    const lines = stdout.split('\n')
    stdout = lines.pop()!
    lines.forEach(onLine)
  })
  child.on('error', () => resolve({ status: null, stdout, stderr }))
  child.on('close', status => resolve({ status, stdout, stderr }))
})

/** The folder in PG_BIN, or Postgres.app's on a Mac, or else whatever is on the PATH. */
export function pgTool(tools: Tools, name: 'pg_dump' | 'pg_restore'): string {
  const folder = tools.env.PG_BIN || (tools.platform === 'darwin' && existsSync(POSTGRES_APP) ? POSTGRES_APP : '')
  return folder ? join(folder, name) : name
}

export async function toolVersion(tools: Tools, name: 'pg_dump' | 'pg_restore'): Promise<number> {
  const done = await tools.run(pgTool(tools, name), ['--version'], { env: tools.env })
  const found = /\(PostgreSQL\) (\d+)/.exec(done.stdout)
  if (done.status !== 0 || !found) {
    throw new Stop(`${name} wasn't found. Install Postgres.app (postgresapp.com), or set PG_BIN to the folder that has ${name}.`)
  }
  return Number(found[1])
}

export interface Connection {
  /** For this script's own queries. Never print it or pass it to a command. */
  url: string
  /** The same for pg_dump and pg_restore. */
  env: Record<string, string>
}

/**
 * The parts of an address. A database elsewhere is only reached encrypted, with its
 * certificate checked (the rule in src/config.ts).
 */
export function connection(raw: string): Connection {
  let url: URL
  try {
    url = new URL(databaseUrl(raw))
  } catch {
    throw new Stop("That doesn't look like a Postgres address.")
  }
  if ([...url.searchParams.keys()].some(key => key !== 'sslmode' && key !== 'channel_binding')) {
    throw new Stop('The database address has a setting these scripts do not use. Only sslmode and channel_binding may follow the "?".')
  }
  // Neon's pooled address is for the app. Its advice for pg_dump and pg_restore is the direct one.
  if (url.hostname.endsWith('.neon.tech')) url.hostname = url.hostname.replace(/^([^.]+)-pooler\./, '$1.')
  const env: Record<string, string> = {}
  const set = (name: string, value: string | null) => { if (value) env[name] = value }
  try {
    set('PGHOST', decodeURIComponent(url.hostname).replace(/^\[|\]$/g, ''))
    set('PGPORT', url.port)
    set('PGUSER', decodeURIComponent(url.username))
    set('PGPASSWORD', decodeURIComponent(url.password))
    set('PGDATABASE', decodeURIComponent(url.pathname.slice(1)))
  } catch {
    throw new Stop("That doesn't look like a Postgres address.")
  }
  set('PGSSLMODE', url.searchParams.get('sslmode'))
  set('PGCHANNELBINDING', url.searchParams.get('channel_binding'))
  return { url: url.toString(), env }
}

/** Run one of Postgres's tools against this database. */
export async function withDatabase(tools: Tools, target: Connection, name: 'pg_dump' | 'pg_restore', args: string[]): Promise<Ran> {
  // Settings of the person's own (PGSERVICE and the like) could send it somewhere else.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(tools.env).filter(([key]) => !key.startsWith('PG')))
  Object.assign(env, target.env)
  const folder = mkdtempSync(join(tmpdir(), 'mc-web-pg-'))
  try {
    if (env.PGSSLMODE === 'verify-full') {
      // The certificates Node trusts, so the check is the same as the app's on any computer.
      env.PGSSLROOTCERT = join(folder, 'roots.pem')
      writeFileSync(env.PGSSLROOTCERT, rootCertificates.join('\n'), { mode: 0o600 })
    }
    return await tools.run(pgTool(tools, name), args, { env })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Queries of this script's own. A failure says only its code. */
export async function query<T>(target: Connection, work: (ask: (text: string) => Promise<T[]>) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: target.url, connectionTimeoutMillis: 20_000 })
  client.on('error', () => {})
  try {
    await client.connect()
    await work(async text => (await client.query(text)).rows)
  } catch (error) {
    if (error instanceof Stop) throw error
    const code = (error as { code?: unknown }).code
    throw new Stop(`Could not use the database${typeof code === 'string' && /^\w{1,40}$/.test(code) ? ` (${code})` : ''}.`)
  } finally {
    await client.end().catch(() => {})
  }
}

export type Counts = Record<string, number>

/** Every backup of this app has these. */
const APP_TABLES = ['computers', 'responses', 'sessions', 'claims', 'web_schema']

/**
 * Read the whole file, as a restore would, and count the rows of each table in it. This
 * counts what the file holds, not what the database held a moment before or after.
 */
export async function countFile(tools: Tools, file: string): Promise<Counts> {
  const counts: Counts = {}
  let table: string | null = null
  const done = await tools.run(pgTool(tools, 'pg_restore'), ['--file=-', file], {
    env: tools.env,
    onLine: line => {
      if (table === null) {
        table = /^COPY public\.(\w+) \(.*\) FROM stdin;$/.exec(line)?.[1] ?? null
        if (table !== null) counts[table] = 0
      } else if (line === '\\.') {
        table = null
      } else {
        counts[table]++
      }
    },
  })
  if (done.status !== 0 || table !== null) {
    throw new Stop('The backup file can\'t be read: it is broken, not a backup, or made by a newer pg_dump than this pg_restore.')
  }
  if (APP_TABLES.some(name => !(name in counts))) throw new Stop('The file holds no tables of this web app.')
  return counts
}

export const countLines = (counts: Counts): string[] =>
  Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)).map(([table, rows]) => `  ${table}: ${rows}`)
