/**
 * The real sender of the main app, sending to this app: the totals must be the ones the
 * main app shows for the same made-up data. Needs the main app's packages installed
 * (`pnpm install` in the folder above).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { summarizeClaudeUsage } from '@/lib/claude-usage-report'
import { chargedResponses } from '../src/pages.ts'
import { computerTotals } from '../src/views/computers.ts'
import { countClaims } from '../src/views/claims.ts'
import { startApp, type TestApp } from './helpers.ts'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const state = vi.hoisted(() => {
  process.env.MC_SYNC_SECRET_STORE = 'file'
  // The web app under test is served over plain http on this computer.
  process.env.MC_SYNC_ALLOW_LOCAL_HTTP = '1'
  return { db: null }
})
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } }))

let app: TestApp
let root: string
/** What the main app itself says for each made-up computer. */
const local: Array<{ responses: unknown[]; claims: Record<string, number>; sessions: number }> = []

/** One made-up computer: its own transcripts and database, synced with the real sender. */
async function syncComputer(name: string, ...options: string[]) {
  const home = path.join(root, name, 'claude')
  execFileSync(process.execPath, [path.join(repo, 'scripts/demo/make-claude-home.mjs'), home, ...options])
  const require = createRequire(path.join(repo, 'package.json'))
  const Database = require('better-sqlite3')
  vi.stubEnv('MC_CLAUDE_HOME', home)
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, name, 'data'))
  vi.resetModules()
  const { runMigrations } = await import('@/lib/migrations')
  state.db = new Database(':memory:')
  runMigrations(state.db)
  const settings = await import('@/lib/sync/settings')
  const send = await import('@/lib/sync/send')
  const { scanClaudeResponses, scanClaudeSessions } = await import('@/lib/claude-sessions')
  const { listClaims } = await import('@/lib/claims')

  if (options.includes('--projects')) {
    vi.stubEnv('MC_CLAUDE_BIN', path.join(home, 'demo-claude.mjs'))
    const tasks = await import('@/lib/project-needs')
    tasks.startRefresh()
    await vi.waitFor(() => expect(tasks.currentTasks().refreshing).toBeNull(), { timeout: 20_000, interval: 100 })
    expect(tasks.currentTasks().error).toBeNull()
  }

  const { key } = await app.addComputer(name)
  settings.changeSettings({ address: app.url, key })
  const result = await send.runSync({ batchSize: 400 })
  expect(result.lastError).toBeNull()
  local.push({
    responses: await scanClaudeResponses(),
    claims: listClaims(0).summary,
    sessions: (await scanClaudeSessions()).length,
  })
}

const round = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'number' ? Math.round(v * 1e8) / 1e8 : v)))

// Within one day the order follows the order of reading, which doesn't matter.
const sorted = (value: unknown) => {
  const rounded = round(value)
  return Array.isArray(rounded) ? rounded.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : rounded
}

beforeAll(async () => {
  // The main app's migrations read their schema from here.
  process.chdir(repo)
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-web-parity-'))
  app = await startApp()
  await syncComputer('Demo laptop', '--projects', '--bulk', '1500')
  await syncComputer('Demo desktop', '--variant', 'b')
}, 120_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await app.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('the same totals as the main app', () => {
  it.each([0, 1, 7, 30])('cost by day, model, project and skill, for %i days', async days => {
    const now = new Date()
    for (const runs of ['whole', 'label']) {
      const here = summarizeClaudeUsage(chargedResponses(await app.store.content()), days, now, { runs })
      // The two computers' responses together, grouped by the main app's code from its own reading.
      const there = summarizeClaudeUsage(local.flatMap(computer => computer.responses), days, now, { runs })
      expect(here.totals.responses).toBeGreaterThan(days === 1 ? 0 : 20)
      for (const part of ['totals', 'byDay', 'byModel', 'byProject', 'bySkill', 'byDaySkill', 'topSessions']) {
        expect(sorted(here[part]), `${part} (${runs})`).toEqual(sorted(there[part]))
      }
    }
  })

  it('sessions and claims', async () => {
    const content = await app.store.content()
    expect(content.sessions.size).toBe(local[0].sessions + local[1].sessions)
    const counts = countClaims([...content.claims.values()])
    for (const key of ['total', 'confirmed', 'contradicted', 'unchecked', 'waiting', 'dismissed']) {
      expect(counts[key], key).toBe(local[0].claims[key] + local[1].claims[key])
    }
    expect(counts.total).toBeGreaterThan(5)
  })

  it('on the pages themselves', async () => {
    const cookie = await app.cookie()
    const total = summarizeClaudeUsage(local.flatMap(computer => computer.responses), 0, new Date()).totals.cost
    const shown = (await app.ask({ path: '/cost?days=0', cookie })).text
    expect(shown).toContain(`$${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
    const content = await app.store.content()
    const ids = (await app.store.computers()).map(computer => computer.id)
    expect(Math.abs(computerTotals(content, ids).total.cost - total)).toBeLessThan(1e-6)
  })

  it('knows which sessions need an answer', async () => {
    const sessions = [...(await app.store.content()).sessions.values()]
    expect(sessions.filter(s => s.needsInput).map(s => s.title).sort()).toEqual(['Offline map tiles', 'Tide chart cache'])
  })

  it('shows the projects the skill listed', async () => {
    const shown = (await app.ask({ path: '/tasks', cookie: await app.cookie() })).text
    for (const words of ['Tide Tables', 'Choose a map provider', 'Issues agents can do on their own', 'Working (2)', 'Weekend reading list', 'Keeps tide charts for a week']) {
      expect(shown).toContain(words)
    }
  })
})
