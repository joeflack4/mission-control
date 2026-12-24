/**
 * Back up the web app's database to a file on this computer. Run it on the Mac, signed in
 * to gcloud:
 *
 *   node scripts/backup.ts --project YOUR_PROJECT
 *
 * It reads the database's address from Secret Manager without showing it (see pg.ts for
 * how it reaches pg_dump). The file holds session titles and sentences about your work,
 * so the folder and the files are for you only. A folder in a code repository, in iCloud
 * Drive or in ~/Library/CloudStorage is refused. It can't tell whether another folder is
 * copied to a cloud, such as Documents.
 *
 *   --dir FOLDER   where to keep backups (default ~/.mission-control-web-backups)
 *   --keep N       how many of the newest to keep (default 14)
 */

import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  connection, countFile, countLines, query, run, Stop, toolVersion, withDatabase, type Counts, type Tools,
} from './pg.ts'
import { SECRETS } from './set-secrets.ts'

export const DEFAULT_DIR = join(homedir(), '.mission-control-web-backups')
export const DEFAULT_KEEP = 14
/** Only files with names like this are ever removed. The names sort by time. */
const BACKUP_NAME = /^mission-control-web-\d{8}T\d{9}Z\.dump$/
const PARTIAL_NAME = /^mission-control-web-\d{8}T\d{9}Z\.dump\.partial$/
/** A half-written file this old isn't from a run that is still going. */
const STALE_MS = 60 * 60 * 1000
/** Where iCloud Drive and other cloud drives keep their folders on a Mac. */
const CLOUD_FOLDERS = ['Mobile Documents', 'CloudStorage']

function options(args: string[]): { project: string; dir: string; keep: number } {
  const values: Record<string, string> = { '--project': '', '--dir': DEFAULT_DIR, '--keep': String(DEFAULT_KEEP) }
  for (let i = 0; i < args.length; i += 2) {
    // The argument isn't repeated back: someone may have pasted an address.
    if (!(args[i] in values) || !args[i + 1]) throw new Stop('Use: --project YOUR_PROJECT [--dir FOLDER] [--keep N]')
    values[args[i]] = args[i + 1]
  }
  const project = values['--project']
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(project)) throw new Stop('Give the Google project: --project YOUR_PROJECT')
  const keep = Number(values['--keep'])
  if (!Number.isInteger(keep) || keep < 1) throw new Stop('--keep needs a whole number, 1 or more.')
  return { project, dir: resolve(values['--dir']), keep }
}

/** A folder for the owner only, outside any repository, so a backup can't be committed. */
function ownFolder(dir: string): string {
  let existing = dir
  while (!existsSync(existing)) existing = dirname(existing)
  const home = realpathSync(homedir())
  // Where it really is, also through a link. A Mac's disk doesn't mind upper and lower case.
  const real = join(realpathSync(existing), relative(existing, dir)).toLowerCase() + sep
  if (CLOUD_FOLDERS.some(name => real.startsWith(join(home, 'Library', name).toLowerCase() + sep))) {
    throw new Stop('Keep backups out of iCloud Drive and other cloud drives: give another --dir.')
  }
  for (let at = realpathSync(existing); at !== dirname(at); at = dirname(at)) {
    // A home folder that is itself a repository of settings is left alone.
    if (at !== home && existsSync(join(at, '.git'))) throw new Stop('Keep backups outside a code repository: give another --dir.')
  }
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  if (statSync(dir).mode & 0o077) throw new Stop(`Others can open ${dir}. Run chmod 700 on it, or give another --dir.`)
  return dir
}

function removeStale(dir: string): void {
  for (const name of readdirSync(dir).filter(name => PARTIAL_NAME.test(name))) {
    const path = join(dir, name)
    if (Date.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path)
  }
}

/** The rows that a computer sent. */
const sentRows = (counts: Counts) => counts.sessions + counts.responses + counts.claims

/**
 * Remove all but the newest, never the one just made. Nothing is removed when the new
 * backup looks like what is left after data was lost, so that it can't push out the good
 * ones.
 */
async function prune(tools: Tools, dir: string, keep: number, made: string, counts: Counts): Promise<void> {
  if (counts.sessions === 0 && counts.responses === 0) {
    tools.print('It holds no sessions and no responses, so no older backup was removed.')
    return
  }
  // By name, which is by time. The new one is counted apart, also if the clock is behind.
  const others = readdirSync(dir).filter(name => BACKUP_NAME.test(name) && name !== made).sort()
  const old = others.slice(0, Math.max(0, others.length - (keep - 1)))
  if (old.length === 0) return
  // The one before, and each one about to go: so the warning holds on later runs too.
  for (const name of new Set([others[others.length - 1], ...old])) {
    // It may still be a good one: this run was stopped, or pg_restore is older than the pg_dump that made it.
    const before = await countFile(tools, join(dir, name)).catch(() => null)
    if (!before) {
      tools.print(`${name} couldn't be read, so no older backup was removed. If it is broken, remove it yourself.`)
      return
    }
    if (sentRows(counts) < sentRows(before) / 2) {
      tools.print(`It holds far fewer rows than ${name}, so no older backup was removed. ` +
        'If that is as it should be, remove the older ones yourself.')
      return
    }
  }
  for (const name of old) rmSync(join(dir, name))
  tools.print(`Removed ${old.length} older ${old.length === 1 ? 'backup' : 'backups'}.`)
}

async function readAddress(tools: Tools, project: string): Promise<string> {
  const done = await tools.run('gcloud',
    ['secrets', 'versions', 'access', 'latest', `--secret=${SECRETS.databaseUrl}`, '--project', project], { env: tools.env })
  // Its output is the secret, so nothing it said is repeated.
  if (done.status !== 0 || !done.stdout.trim()) {
    throw new Stop(`Could not read the secret ${SECRETS.databaseUrl}. Is gcloud installed, signed in and allowed to read it?`)
  }
  return done.stdout.trim()
}

export async function backup(args: string[], tools: Tools, now = () => new Date()): Promise<number> {
  let partial = ''
  /** The new backup, once it is complete. */
  let made = ''
  try {
    const { project, keep, ...given } = options(args)
    const dir = ownFolder(given.dir)
    removeStale(dir)
    const dumpVersion = await toolVersion(tools, 'pg_dump')
    const source = connection(await readAddress(tools, project))

    await query<{ version: string }>(source, async ask => {
      const [{ version }] = await ask("SELECT current_setting('server_version_num') AS version")
      const serverVersion = Math.floor(Number(version) / 10_000)
      if (dumpVersion < serverVersion) {
        throw new Stop(`pg_dump is version ${dumpVersion}, but the database is Postgres ${serverVersion}. ` +
          `Install Postgres ${serverVersion} or newer (postgresapp.com), or set PG_BIN to its bin folder.`)
      }
    })

    const file = join(dir, `mission-control-web-${now().toISOString().replace(/[-:.]/g, '')}.dump`)
    partial = `${file}.partial`
    // Made before pg_dump writes to it, so it is never open to others.
    closeSync(openSync(partial, 'wx', 0o600))
    // The app's tables only. Leaving out other schemas by name would keep the extensions in them.
    const done = await withDatabase(tools, source, 'pg_dump',
      ['--format=custom', '--no-owner', '--no-privileges', '--table=public.*', `--file=${partial}`])
    if (done.status !== 0) throw new Stop(`pg_dump failed (exit ${done.status ?? 'stopped'}). No backup was made.`)
    const counts = await countFile(tools, partial)
    if (counts.computers === 0) {
      throw new Stop('The database holds no computers, so no backup was made. Is it the right one, or was it emptied?')
    }
    renameSync(partial, file)
    made = file

    tools.print(`Backup: ${file}`)
    tools.print('It can be read. Rows in it:')
    for (const line of countLines(counts)) tools.print(line)
    await prune(tools, dir, keep, basename(file), counts)
    return 0
  } catch (error) {
    // Only this script's own messages: another could repeat a value.
    if (made) tools.print(`The backup was made (${made}), but older backups could not be removed.`)
    else tools.print(error instanceof Stop ? error.message : 'Something went wrong. No backup was made.')
    return 1
  } finally {
    if (partial) rmSync(partial, { force: true })
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await backup(process.argv.slice(2), {
    run,
    askHidden: async () => '',
    ask: async () => '',
    print: line => console.log(line),
    env: process.env,
    platform: process.platform,
  })
}
