// The setup script, with stand-ins for gcloud and the Keychain: nothing real is touched.
import { describe, expect, it } from 'vitest'
import { KEYCHAIN_ITEM, SECRETS, setSecrets, type Tools } from '../scripts/set-secrets.ts'
import { isPasswordHash, verifyPassword } from '../src/password.ts'

const DB_URL = 'postgresql://owner:ZZDBPASS@db.example.com/web?sslmode=require'

function fake(extra: Partial<Tools> = {}) {
  const keychain = new Map<string, string>()
  const stored = new Map<string, string>()
  const commands: string[] = []
  const printed: string[] = []
  const tools: Tools = {
    platform: 'darwin',
    askHidden: async () => DB_URL,
    print: line => printed.push(line),
    run: (command, args, input) => {
      commands.push([command, ...args].join(' '))
      if (command === 'security' && args[0] === '-i') {
        const [, service, value] = /-s (\S+) .*-w (\S+)\n$/.exec(input!)!
        keychain.set(service, value)
      } else if (command === 'security') {
        const value = keychain.get(args[2])
        return value ? { status: 0, stdout: `${value}\n` } : { status: 44, stdout: '' }
      } else if (args[1] === 'versions') {
        stored.set(args[3], input!)
      }
      return { status: 0, stdout: '' }
    },
    ...extra,
  }
  return { tools, keychain, stored, commands, printed }
}

const args = ['--project', 'demo-project-1']

describe('set-secrets', () => {
  it('stores the three secrets through standard input and never shows one', async () => {
    const { tools, keychain, stored, commands, printed } = fake()
    expect(await setSecrets(args, tools)).toBe(0)
    const password = keychain.get(KEYCHAIN_ITEM)!
    expect(password).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(stored.get(SECRETS.databaseUrl)).toBe(DB_URL)
    const hash = stored.get(SECRETS.passwordHash)!
    expect(isPasswordHash(hash)).toBe(true)
    expect(await verifyPassword(password, hash)).toBe(true)
    expect(stored.get(SECRETS.sessionSecret)!.length).toBeGreaterThanOrEqual(64)
    const shown = [...commands, ...printed].join('\n')
    for (const value of [password, hash, DB_URL, 'ZZDBPASS', stored.get(SECRETS.sessionSecret)!]) expect(shown).not.toContain(value)
  })

  it('can replace only the session secret, or only the password', async () => {
    const session = fake()
    await setSecrets([...args, '--new-session-secret'], session.tools)
    expect([...session.stored.keys()]).toEqual([SECRETS.sessionSecret])
    expect(session.keychain.size).toBe(0)
    const password = fake()
    password.keychain.set(KEYCHAIN_ITEM, 'a'.repeat(32))
    await setSecrets([...args, '--new-password'], password.tools)
    expect([...password.stored.keys()]).toEqual([SECRETS.passwordHash])
    expect(password.keychain.get(KEYCHAIN_ITEM)).not.toBe('a'.repeat(32))
  })

  it('sends nothing when something is wrong', async () => {
    for (const [given, extra] of [
      [args, { askHidden: async () => 'ZZnonsense' }],
      [args, { platform: 'linux' }],
      [['--project', 'x; rm -rf /'], {}],
      [[], {}],
    ] as const) {
      const run = fake(extra)
      expect(await setSecrets([...given], run.tools)).toBe(1)
      expect(run.stored.size).toBe(0)
      expect(run.printed.join()).not.toContain('ZZ')
    }
  })

  it('stops when the Keychain does not keep the password', async () => {
    const run = fake({ run: () => ({ status: 1, stdout: '' }) })
    expect(await setSecrets(args, run.tools)).toBe(1)
    expect(run.printed.join()).toContain('Nothing was sent to Google')
  })
})
