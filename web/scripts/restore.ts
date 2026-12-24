/**
 * Put a backup into a database that you name. It asks for that database's address
 * without showing it.
 *
 *   node scripts/restore.ts BACKUP_FILE
 *
 * A database that already holds data is refused. With --replace, the app's tables there
 * are replaced by those in the backup, after you type yes. The restore is all or nothing:
 * if it fails the database is as it was. After it, every computer key is cancelled. Read "Backup" in README.md first: there are things to do after.
 * Restore only files that backup.ts made: a backup is a list of commands for the database.
 */

import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  connection, countFile, countLines, query, run, Stop, toolVersion, withDatabase, type Connection, type Counts, type Tools,
} from './pg.ts'
import { askHidden } from './set-secrets.ts'

const USE = 'Use: node scripts/restore.ts BACKUP_FILE [--replace]. The database address is asked for, never given here.'

const AFTER = [
  'Still to do (see "Backup" in README.md):',
  '  1. If the app should use this database: run set-secrets.ts with its address, then deploy.',
  '     If it already did: deploy, or stop the app another way, so that it reads the database again.',
  '  2. On the web Computers page, choose "New key" for every computer that is still in use, paste',
  '     the key into that computer\'s dashboard, Save and Sync now. Without this it sends nothing.',
  '  3. Add again any computer you added after this backup was made.',
]

/** How many rows each of these tables has in the database now. */
async function rows(target: Connection, tables: string[]): Promise<Counts> {
  const counts: Counts = {}
  await query<{ rows: string }>(target, async ask => {
    for (const table of tables) counts[table] = Number((await ask(`SELECT COUNT(*) AS rows FROM public.${table}`))[0].rows)
  })
  return counts
}

/**
 * Refuse a database that has something to lose, unless told to replace it and then told
 * yes. Returns whether it already has tables.
 */
async function checkTarget(tools: Tools, target: Connection, counts: Counts, replace: boolean): Promise<boolean> {
  let tables: string[] = []
  await query<{ name: string }>(target, async ask => {
    tables = (await ask("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'")).map(row => row.name)
  })
  if (tables.some(name => !Object.hasOwn(counts, name))) {
    throw new Stop('That database has tables that the backup does not. Use a new, empty database.')
  }
  if (replace && !['web_schema', 'computers'].every(name => tables.includes(name))) {
    throw new Stop('--replace is only for a database of this web app. For a new, empty one, leave it out.')
  }
  const current = await rows(target, tables)
  if (!replace) {
    // The app writes its schema's version by itself, so that table alone isn't data.
    if (tables.some(name => name !== 'web_schema' && current[name] > 0)) {
      throw new Stop('That database already has data. Use an empty one, or add --replace to remove what is there.')
    }
    return tables.length > 0
  }
  tools.print(`This replaces everything in the database ${target.env.PGDATABASE} on ${target.env.PGHOST}. Rows in it now:`)
  for (const line of countLines(current)) tools.print(line)
  if ((await tools.ask('Type yes to replace it: ')).trim() !== 'yes') throw new Stop('Not replaced. Nothing was changed.')
  return true
}

/**
 * The restored keys are those of the day of the backup, so one cancelled since then would
 * work again. Cancel them all: each computer in use needs a new key anyway, to send again.
 */
async function cancelKeys(tools: Tools, target: Connection): Promise<boolean> {
  try {
    await query(target, async ask => {
      await ask(`UPDATE public.computers SET key_hash = NULL, revoked_at = COALESCE(revoked_at, ${Date.now()})`)
    })
    tools.print('Every computer key in it is now cancelled.')
    return true
  } catch (error) {
    tools.print('WARNING: the restore finished, but the computer keys were NOT cancelled. Old keys work again, also ' +
      'ones you had cancelled. Cancel every key on the web Computers page.')
    if (error instanceof Stop) tools.print(error.message)
    return false
  }
}

/** Count the database again, next to what the file holds. */
async function compare(tools: Tools, target: Connection, counts: Counts): Promise<boolean> {
  let restored: Counts
  try {
    restored = await rows(target, Object.keys(counts))
  } catch (error) {
    tools.print('The restore finished, but the rows could not be compared with the backup.')
    if (error instanceof Stop) tools.print(error.message)
    return false
  }
  const different = Object.keys(counts).filter(table => counts[table] !== restored[table])
  tools.print('Rows in the database now:')
  for (const line of countLines(restored)) tools.print(line)
  if (different.length === 0) tools.print('Every table has as many rows as the backup.')
  for (const table of different) tools.print(`DIFFERENT: ${table} has ${restored[table]} rows, the backup has ${counts[table]}.`)
  return different.length === 0
}

export async function restore(args: string[], tools: Tools): Promise<number> {
  try {
    const replace = args.includes('--replace')
    const files = args.filter(arg => arg !== '--replace')
    // The arguments aren't repeated back: one may be an address.
    if (files.length !== 1 || files[0].startsWith('-') || !existsSync(resolve(files[0]))) throw new Stop(USE)
    const file = resolve(files[0])

    // Read the whole file before touching any database.
    await toolVersion(tools, 'pg_restore')
    const counts = await countFile(tools, file)
    tools.print('The backup can be read. Rows in it:')
    for (const line of countLines(counts)) tools.print(line)

    const target = connection((await tools.askHidden('Address of the database to restore into (it stays hidden): ')).trim())
    const hasTables = await checkTarget(tools, target, counts, replace)
    const done = await withDatabase(tools, target, 'pg_restore', [
      // An empty address: everything comes from the environment.
      '--dbname=postgresql://', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error',
      ...(hasTables ? ['--clean', '--if-exists'] : []), file,
    ])
    if (done.status === null) {
      throw new Stop('pg_restore was stopped. It changes everything or nothing, and it may just have finished. Run the ' +
        'restore again: if the database now has data, the old computer keys work in it until you do.')
    }
    if (done.status !== 0) {
      throw new Stop(`pg_restore failed (exit ${done.status}). The database should be as it was. ` +
        'One cause is a database of an older Postgres version than the one backed up.')
    }
    const cancelled = await cancelKeys(tools, target)
    const same = await compare(tools, target, counts)
    for (const line of AFTER) tools.print(line)
    return cancelled && same ? 0 : 1
  } catch (error) {
    tools.print(error instanceof Stop ? error.message : 'Something went wrong. Nothing secret was printed.')
    return 1
  }
}

function ask(question: string): Promise<string> {
  process.stdout.write(question)
  if (process.stdin.readableEnded) return Promise.resolve('')
  return new Promise(done => {
    const lines = createInterface({ input: process.stdin })
    lines.once('line', line => {
      done(line)
      lines.close()
    })
    lines.once('close', () => done(''))
  })
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await restore(process.argv.slice(2), {
    run,
    askHidden,
    ask,
    print: line => console.log(line),
    env: process.env,
    platform: process.platform,
  })
}
