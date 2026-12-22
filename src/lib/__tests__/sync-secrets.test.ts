// @vitest-environment node
// The Keychain is faked: these tests never touch a real one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const keychain = vi.hoisted(() => ({ value: null as string | null, broken: false, argv: [] as string[] }))
vi.mock('node:child_process', async original => {
  const execFileSync = vi.fn((_command: string, args: string[], options: { input?: string }) => {
    keychain.argv.push(args.join(' '))
    if (keychain.broken) throw new Error('locked')
    if (args[0] === '-i') keychain.value = / -w (\S+)\n$/.exec(options.input!)![1]
    else if (args[0] === 'delete-generic-password') keychain.value = null
    else if (keychain.value) return `${keychain.value}\n`
    else throw new Error('not found')
    return ''
  })
  return { ...await original<typeof import('node:child_process')>(), default: { execFileSync }, execFileSync }
})

let dir: string
let secrets: typeof import('@/lib/sync/secrets')
const platform = process.platform
const file = () => path.join(dir, 'sync-secrets.json')
const made = { key: `mcs_${'k'.repeat(43)}`, clientId: 'demo.access', clientSecret: 'demo-secret' }

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-sync-secrets-'))
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', dir)
  vi.stubEnv('MC_SYNC_SECRET_STORE', '')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  Object.assign(keychain, { value: null, broken: false, argv: [] })
  vi.resetModules()
  secrets = await import('@/lib/sync/secrets')
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform })
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('secrets on macOS', () => {
  it('go to the Keychain through standard input, never as an argument, and to no file', () => {
    secrets.saveSecrets(made)
    expect(secrets.loadSecrets()).toEqual(made)
    expect(fs.existsSync(file())).toBe(false)
    const everyArgument = keychain.argv.join(' ')
    expect(everyArgument).not.toContain(keychain.value!)
    expect(everyArgument).not.toContain('demo-secret')
    secrets.saveSecrets({})
    expect(keychain.value).toBeNull()
    expect(secrets.loadSecrets()).toEqual({})
  })

  it('fall back to an owner-only file when the Keychain fails', () => {
    keychain.broken = true
    secrets.saveSecrets(made)
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    expect(secrets.loadSecrets()).toEqual(made)
  })
})
