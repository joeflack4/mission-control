/**
 * The sending copy's secrets: this computer's key, and the service token for a sign-in
 * in front of the other copy. Never in the database or the logs.
 *
 * On macOS they go in the Keychain, written through `security -i` so that they never
 * show in the process list (as Joe Flack's skill-costs does). Elsewhere, when that
 * fails, or with MC_SYNC_SECRET_STORE=file, they go in a file only the owner can read.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '@/lib/config'

export interface SyncSecrets {
  key?: string
  clientId?: string
  clientSecret?: string
}

const SERVICE = 'mission-control-sync'

const keychainWanted = () => process.platform === 'darwin' && process.env.MC_SYNC_SECRET_STORE !== 'file'
/** One entry for each data folder, so that two copies on one computer don't share a key. */
const account = () => createHash('sha256').update(config.dataDir).digest('hex').slice(0, 16)
const secretsFile = () => join(config.dataDir, 'sync-secrets.json')

function security(args: string[], input?: string): string | null {
  try {
    return execFileSync('security', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10_000 })
  } catch {
    return null
  }
}

function readKeychain(): SyncSecrets | null {
  const stored = security(['find-generic-password', '-s', SERVICE, '-a', account(), '-w'])?.trim()
  if (!stored) return null
  try {
    return JSON.parse(Buffer.from(stored, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export function loadSecrets(): SyncSecrets {
  if (keychainWanted()) {
    const stored = readKeychain()
    if (stored) return stored
  }
  try {
    return JSON.parse(readFileSync(secretsFile(), 'utf8'))
  } catch {
    return {}
  }
}

export function saveSecrets(secrets: SyncSecrets): void {
  const empty = !secrets.key && !secrets.clientId && !secrets.clientSecret
  if (keychainWanted()) {
    security(['delete-generic-password', '-s', SERVICE, '-a', account()])
    if (!empty) {
      // Base64url has no spaces or quotes, so nothing in it can change the command.
      const value = Buffer.from(JSON.stringify(secrets)).toString('base64url')
      security(['-i'], `add-generic-password -U -s ${SERVICE} -a ${account()} -w ${value}\n`)
      if (JSON.stringify(readKeychain()) === JSON.stringify(secrets)) {
        rmSync(secretsFile(), { force: true })
        return
      }
    }
  }
  if (empty) {
    rmSync(secretsFile(), { force: true })
    return
  }
  mkdirSync(config.dataDir, { recursive: true })
  const temporary = `${secretsFile()}.tmp`
  rmSync(temporary, { force: true })
  writeFileSync(temporary, JSON.stringify(secrets), { mode: 0o600, flag: 'wx' })
  chmodSync(temporary, 0o600)
  renameSync(temporary, secretsFile())
}
