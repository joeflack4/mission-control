import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from '@/lib/migrations'
import type { CheckDeps } from './check'

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db }))

let home: string
let claims: typeof import('./index')
let db: Database.Database

const transcript = (sessionId: string) => path.join(home, 'projects', 'demo', `${sessionId}.jsonl`)

function write(sessionId: string, ...texts: string[]) {
  const file = transcript(sessionId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, texts.map(text => JSON.stringify({
    type: 'assistant', sessionId, cwd: path.join(home, 'work'), timestamp: '2026-12-01T12:00:00.000Z',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  })).join('\n') + '\n')
}

/** PR 1 was merged, PR 2 wasn't, and GitHub fails for PR 3. */
function fakeDeps() {
  const asked: string[] = []
  const deps: CheckDeps = {
    github: async p => {
      asked.push(p)
      if (p.endsWith('/pulls/1')) return { status: 200, body: { merged_at: '2026-12-01T11:00:00Z' } }
      if (p.endsWith('/pulls/2')) return { status: 200, body: { merged_at: null } }
      return { status: 500, body: null }
    },
    page: async () => { throw new Error('no page') },
    fileExists: async () => false,
    now: () => Date.parse('2026-12-01T13:00:00Z'),
  }
  return { deps, asked }
}

const merged = (n: number) => `I merged demo-lab/app#${n}.`
const sentences = () => claims.listClaims(0).claims.map(c => c.sentence).sort()

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-claims-db-'))
  db = new Database(':memory:')
  runMigrations(db)
  state.db = db
  vi.stubEnv('MC_CLAUDE_HOME', home)
  vi.resetModules()
  claims = await import('./index')
})

afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('the claims table', () => {
  it('stores each claim once', async () => {
    write('a', merged(1), merged(2))
    await claims.syncClaims()
    await claims.syncClaims()
    expect(sentences()).toEqual([merged(1), merged(2)])
    expect(claims.listClaims(0).summary).toEqual({ total: 2, confirmed: 0, contradicted: 0, unchecked: 0, waiting: 2, dismissed: 0 })
  })

  it('removes a claim that is no longer found in its transcript', async () => {
    write('a', merged(1), merged(2))
    await claims.syncClaims()
    write('a', merged(2))
    await claims.syncClaims()
    expect(sentences()).toEqual([merged(2)])
  })

  it('keeps the claims of a deleted transcript', async () => {
    write('a', merged(1))
    write('b', merged(2))
    await claims.syncClaims()
    fs.rmSync(transcript('a'))
    await claims.syncClaims()
    expect(sentences()).toEqual([merged(1), merged(2)])
  })

  it('neither checks nor counts dismissed claims', async () => {
    write('a', merged(1), merged(2))
    await claims.syncClaims()
    const second = claims.listClaims(0).claims.find(c => c.sentence === merged(2))!
    expect(claims.setClaimDismissed(second.id, true)).toBe(true)
    expect(claims.setClaimDismissed('nothing', true)).toBe(false)

    const { deps, asked } = fakeDeps()
    expect(await claims.checkOpenClaims(deps)).toBe(1)
    expect(asked).toEqual(['/repos/demo-lab/app/pulls/1'])
    expect(claims.listClaims(0).summary).toEqual({ total: 1, confirmed: 1, contradicted: 0, unchecked: 0, waiting: 0, dismissed: 1 })
  })

  it('checks settled claims once and unchecked ones again', async () => {
    write('a', merged(1), merged(2), merged(3))
    expect(await claims.checkOpenClaims(fakeDeps().deps)).toBe(3)
    expect(claims.listClaims(0).summary).toMatchObject({ confirmed: 1, contradicted: 1, unchecked: 1, waiting: 0 })

    const again = fakeDeps()
    expect(await claims.checkOpenClaims(again.deps)).toBe(1)
    expect(again.asked).toEqual(['/repos/demo-lab/app/pulls/3'])
  })

  it('lists only claims made since the given time', async () => {
    write('a', merged(1))
    await claims.syncClaims()
    expect(claims.listClaims(Date.parse('2026-12-02T00:00:00Z')).claims).toEqual([])
  })
})
