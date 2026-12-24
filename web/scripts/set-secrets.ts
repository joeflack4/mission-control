/**
 * Put the web app's three secrets into Google Secret Manager. Run it on the Mac, signed in
 * to gcloud:
 *
 *   node scripts/set-secrets.ts --project YOUR_PROJECT
 *
 * It asks for the database's address without showing it, makes a long random password and
 * saves that in the Mac's Keychain. Google gets only a hash of the password. Every value
 * goes through standard input, so none shows in the process list or is printed.
 *
 *   --new-password         replace only the password (signs out every browser)
 *   --new-session-secret   replace only the session secret (signs out every browser)
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { hashPassword } from '../src/password.ts'

export const KEYCHAIN_ITEM = 'mission-control-web-password'
export const SECRETS = {
  databaseUrl: 'mission-control-web-database-url',
  passwordHash: 'mission-control-web-password-hash',
  sessionSecret: 'mission-control-web-session-secret',
}

export interface Tools {
  /** Run a command, giving it `input` on standard input. */
  run: (command: string, args: string[], input?: string) => { status: number | null; stdout: string }
  /** Ask for a line without showing what is typed. */
  askHidden: (question: string) => Promise<string>
  print: (line: string) => void
  platform: string
}

class Stop extends Error {}

export function checkDatabaseUrl(value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Stop("That doesn't look like a Postgres address.")
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.password) {
    throw new Stop("That doesn't look like a Postgres address with a password.")
  }
}

function readKeychain(tools: Tools): string | null {
  const done = tools.run('security', ['find-generic-password', '-s', KEYCHAIN_ITEM, '-w'])
  return done.status === 0 ? done.stdout.trim() : null
}

function saveInKeychain(tools: Tools, password: string): void {
  // The password is base64url: no spaces or quotes, so nothing in it can change the command.
  tools.run('security', ['-i'], `add-generic-password -U -s ${KEYCHAIN_ITEM} -a mission-control-web -w ${password}\n`)
  if (readKeychain(tools) !== password) throw new Stop('Could not save the password in Keychain. Nothing was sent to Google.')
}

function putSecret(tools: Tools, project: string, name: string, value: string): void {
  if (tools.run('gcloud', ['secrets', 'describe', name, '--project', project]).status !== 0) {
    if (tools.run('gcloud', ['secrets', 'create', name, '--project', project, '--replication-policy=automatic']).status !== 0) {
      throw new Stop(`Could not create the secret ${name}.`)
    }
  }
  if (tools.run('gcloud', ['secrets', 'versions', 'add', name, '--project', project, '--data-file=-'], value).status !== 0) {
    throw new Stop(`Could not save ${name}.`)
  }
  tools.print(`Saved ${name}`)
}

export async function setSecrets(args: string[], tools: Tools): Promise<number> {
  try {
    const at = args.indexOf('--project')
    const project = at >= 0 ? args[at + 1] : ''
    if (!project || !/^[a-z][a-z0-9-]{4,29}$/.test(project)) throw new Stop('Give the Google project: --project YOUR_PROJECT')
    const onlyPassword = args.includes('--new-password')
    const onlySession = args.includes('--new-session-secret')
    const all = !onlyPassword && !onlySession
    if ((all || onlyPassword) && tools.platform !== 'darwin') throw new Stop('Run this on the Mac: the password is kept in its Keychain.')

    // Ask for everything before anything is written.
    let databaseUrl = ''
    if (all) {
      databaseUrl = (await tools.askHidden('Database address (it stays hidden): ')).trim()
      checkDatabaseUrl(databaseUrl)
    }
    if (all || onlyPassword) {
      let password = all ? readKeychain(tools) : null
      if (!password || !/^[A-Za-z0-9_-]{32,}$/.test(password)) {
        password = randomBytes(24).toString('base64url')
        saveInKeychain(tools, password)
      }
      tools.print(`The password is in Keychain as ${KEYCHAIN_ITEM}`)
      if (all) putSecret(tools, project, SECRETS.databaseUrl, databaseUrl)
      putSecret(tools, project, SECRETS.passwordHash, await hashPassword(password))
    }
    if (all || onlySession) putSecret(tools, project, SECRETS.sessionSecret, randomBytes(48).toString('base64url'))
    tools.print('A running app reads new values only when it starts again: deploy, or see README.md.')
    return 0
  } catch (error) {
    // Only this script's own messages: another could repeat a value.
    tools.print(error instanceof Stop ? error.message : 'Something went wrong. Nothing secret was printed.')
    return 1
  }
}

export function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process
  stdout.write(question)
  if (stdin.isTTY) stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  return new Promise(resolve => {
    let typed = ''
    const done = () => {
      if (stdin.isTTY) stdin.setRawMode(false)
      stdin.off('data', onData)
      stdin.pause()
      stdout.write('\n')
      resolve(typed)
    }
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n' || character === '\u0004') return done()
        if (character === '\u0003') process.exit(130)
        typed = character === '\u007f' || character === '\b' ? typed.slice(0, -1) : typed + character
      }
    }
    stdin.on('data', onData)
    stdin.once('end', done)
    stdin.resume()
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await setSecrets(process.argv.slice(2), {
    run: (command, args, input) => {
      const done = spawnSync(command, args, { input: input ?? '', encoding: 'utf8' })
      return { status: done.status, stdout: done.stdout ?? '' }
    },
    askHidden,
    print: line => console.log(line),
    platform: process.platform,
  })
}
