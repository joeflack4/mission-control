/**
 * Put a backup into a database that you name. It asks for that database's address
 * without showing it.
 *
 *   node scripts/restore.ts BACKUP_FILE
 *
 * A database that already holds data is refused. With --replace, the app's tables there
 * are replaced by those in the backup. It is all or nothing: after a failure the
 * database is as it was. Read "Backup" in README.md first: there are things to do after.
 * Restore only files that backup.ts made: a backup is a list of commands for the database.
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connection, countFile, countLines, query, run, Stop, toolVersion, withDatabase, type Counts, type Tools } from './pg.ts'
import { askHidden } from './set-secrets.ts'

const USE = 'Use: node scripts/restore.ts BACKUP_FILE [--replace]. The database address is asked for, never given here.'

const AFTER = [
  'Still to do (see "Backup" in README.md):',
  '  1. If the app should use this database: run set-secrets.ts with its address, then deploy.',
  '     If it already did: deploy, or stop the app another way, so that it reads the database again.',
  '  2. On the web Computers page, choose "New key" for every computer, paste the key into that',
  '     computer\'s dashboard, Save and Sync now. Without this it does not send old items again.',
  '  3. Add again any computer you added after this backup was made.',
  '  4. Cancel again any key you cancelled after this backup was made: it works again until you do.',
]

/** Refuse a database that has something to lose. Returns whether it already has tables. */
async function checkTarget(target: ReturnType<typeof connection>, counts: Counts, replace: boolean): Promise<boolean> {
  let tables: string[] = []
  await query<{ name: string }>(target, async ask => {
    tables = (await ask("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'")).map(row => row.name)
    if (tables.some(name => !Object.hasOwn(counts, name))) {
      throw new Stop('That database has tables that the backup does not. Use a new, empty database.')
    }
    // The app writes its schema's version by itself, so that table alone isn't data.
    for (const table of tables.filter(name => name !== 'web_schema')) {
      if (!replace && (await ask(`SELECT 1 AS name FROM public.${table} LIMIT 1`)).length > 0) {
        throw new Stop('That database already has data. Use an empty one, or add --replace to remove what is there.')
      }
    }
  })
  return tables.length > 0
}

/** Count the database again, next to what the file holds. */
async function compare(tools: Tools, target: ReturnType<typeof connection>, counts: Counts): Promise<boolean> {
  const restored: Counts = {}
  await query<{ rows: string }>(target, async ask => {
    for (const table of Object.keys(counts)) {
      restored[table] = Number((await ask(`SELECT COUNT(*) AS rows FROM public.${table}`))[0].rows)
    }
  })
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
    const hasTables = await checkTarget(target, counts, replace)
    const done = await withDatabase(tools, target, 'pg_restore', [
      // An empty address: everything comes from the environment.
      '--dbname=postgresql://', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error',
      ...(hasTables ? ['--clean', '--if-exists'] : []), file,
    ])
    if (done.status !== 0) {
      throw new Stop(`pg_restore failed (exit ${done.status}). The database was not changed. ` +
        'One cause is a database of an older Postgres version than the one backed up.')
    }
    const same = await compare(tools, target, counts)
    for (const line of AFTER) tools.print(line)
    return same ? 0 : 1
  } catch (error) {
    tools.print(error instanceof Stop ? error.message : 'Something went wrong. Nothing secret was printed.')
    return 1
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await restore(process.argv.slice(2), {
    run,
    askHidden,
    print: line => console.log(line),
    env: process.env,
    platform: process.platform,
  })
}
