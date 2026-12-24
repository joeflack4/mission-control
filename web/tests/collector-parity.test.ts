/**
 * "The same cost per skill as the skill-costs dashboard for the same computers and period."
 * The same made-up transcripts go through skill-costs' real collector and through the main
 * app's real sender, and into skill-costs' own ingest and report code. All three must agree.
 *
 * Runs only with SKILL_COSTS_DIR set to a copy of https://github.com/joeflack4/skill-costs
 * (python3 and psql needed), and with the main app's packages installed.
 */
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { summarizeClaudeUsage, type RunMode, type UsagePeriod } from '@/lib/claude-usage-report'
import { collectorKey } from '../src/collector.ts'
import { chargedResponses } from '../src/pages.ts'
import { makeDatabase, startApp, type TestApp } from './helpers.ts'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const runner = fileURLToPath(new URL('./support/skill_costs.py', import.meta.url))
const skillCosts = process.env.SKILL_COSTS_DIR
const state = vi.hoisted(() => {
  process.env.MC_SYNC_SECRET_STORE = 'file'
  return { db: null }
})
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } }))

let root: string

/** Nothing of this computer's own setup is read or written: its home and data folders are made up. */
function python(args: string[], input = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const own = path.join(root, 'collector')
    const env = { PATH: process.env.PATH, PSQL: process.env.PSQL, HOME: own, SKILL_COSTS_HOME: own, SKILL_COSTS_NAME: 'mc-web-test' }
    const child = execFile('python3', ['-B', runner, skillCosts!, ...args], { env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout)))
    child.stdin!.end(input)
  })
}

const SONNET = 'claude-sonnet-5-5'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/** What the demo transcripts don't have: the rarer prices and ways of naming a skill. */
function addEdges(home: string, n: number): void {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const reply = (id: string, minutes: number, extra: object = {}, usage: object = {}, content: object[] = []) => ({
    type: 'assistant', sessionId: uuid(n), timestamp: at(minutes), ...extra,
    message: {
      id: `msg_edge${n}_${id}`, model: 'claude-opus-5-5', content,
      usage: { input_tokens: 500, output_tokens: 900, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 3000,
        cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 }, ...usage },
    },
  })
  const call = (id: string, name: string, input: object = {}) => [{ type: 'tool_use', id, name, input }]
  const prompt = (promptId: string) => ({ type: 'user', sessionId: uuid(n), promptId, message: { role: 'user', content: 'go' } })
  const main = [
    reply('fast', 90, { attributionSkill: 'demo-plugin:ship-it' }, { speed: 'fast', inference_geo: 'us' }),
    reply('search', 80, { attributionSkill: 'ship-it' }, { server_tool_use: { web_search_requests: 3 } }),
    reply('spawn', 70, {}, {}, call(`toolu_edge${n}`, 'Agent')),
  ]
  const agent = [
    prompt('p1'), reply('a1', 60, {}, {}, call(`toolu_skill${n}`, 'Skill', { skill: '/tidy' })), reply('a2', 50), prompt('p2'), reply('a3', 40),
  ]
  const lines = (entries: object[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
  const project = path.join(home, 'projects', '-Users-demo-projects-edges')
  fs.mkdirSync(path.join(project, uuid(n), 'subagents'), { recursive: true })
  fs.writeFileSync(path.join(project, `${uuid(n)}.jsonl`), lines(main))
  fs.writeFileSync(path.join(project, uuid(n), 'subagents', 'agent-a1.jsonl'), lines(agent))
  fs.writeFileSync(path.join(project, uuid(n), 'subagents', 'agent-a1.meta.json'), JSON.stringify({ toolUseId: `toolu_edge${n}` }))
}

/** A made-up computer's Claude home. Its models are ones skill-costs has the same prices for. */
function makeHome(name: string, n: number, ...options: string[]): string {
  const home = path.join(root, name, 'claude')
  execFileSync(process.execPath, [path.join(repo, 'scripts/demo/make-claude-home.mjs'), home, ...options])
  addEdges(home, n)
  for (const file of fs.readdirSync(path.join(home, 'projects'), { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.jsonl')) continue
    const open = fs.openSync(path.join(home, 'projects', file), 'r+')
    const written = fs.fstatSync(open)
    const lines = fs.readFileSync(open, 'utf8').replaceAll('claude-opus-5-6', 'claude-opus-5-5').replaceAll('claude-sonnet-5-6', SONNET)
    fs.ftruncateSync(open)
    fs.writeSync(open, lines, 0)
    fs.futimesSync(open, written.atime, written.mtime)
    fs.closeSync(open)
  }
  return home
}

/** The main app's real sender, with a database of its own. */
async function sendFromDashboard(app: TestApp, name: string, home: string): Promise<void> {
  const Database = createRequire(path.join(repo, 'package.json'))('better-sqlite3')
  vi.stubEnv('MC_CLAUDE_HOME', home)
  vi.stubEnv('MC_SYNC_ALLOW_LOCAL_HTTP', '1')
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(path.dirname(home), 'data'))
  vi.resetModules()
  const { runMigrations } = await import('@/lib/migrations')
  state.db = new Database(':memory:')
  runMigrations(state.db)
  const settings = await import('@/lib/sync/settings')
  const send = await import('@/lib/sync/send')
  const { key } = await app.addComputer(name)
  settings.changeSettings({ address: app.url, key })
  expect((await send.runSync())?.lastError).toBeNull()
}

/** The real collector, over HTTP. Returns the key it sent with, in its spelling. */
async function sendFromCollector(app: TestApp, name: string, home: string): Promise<string> {
  const token = collectorKey((await app.addComputer(name)).key)
  await python(['send', app.url, path.join(home, 'projects')], `${token}\n`)
  return token
}

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone

interface Figures {
  days: UsagePeriod
  runs: RunMode
  skills: Record<string, number>
  computers: Record<string, Record<string, number>>
  unpriced: string[]
}

async function skillCostsDashboard(computers: Array<{ name: string; home: string }>): Promise<Figures[]> {
  const sent = []
  for (const { name, home } of computers) sent.push({ name, sent: JSON.parse(await python(['dry', path.join(home, 'projects')])) })
  const database = await makeDatabase()
  try {
    return JSON.parse(await python(['report', database.url, zone], JSON.stringify(sent)))
  } finally {
    await database.drop()
  }
}

const cents = (value: number) => Math.round(value * 1e8) / 1e8
const rounded = (values: Record<string, number>) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, cents(value)]))

/** The same figures as the web app's Skills page shows them. */
async function webFigures(app: TestApp, days: UsagePeriod, runs: RunMode) {
  const names = new Map((await app.store.computers()).map(c => [c.id, c.name]))
  const report = summarizeClaudeUsage(chargedResponses(await app.store.content()), days, new Date(), { runs, splitBy: r => r.computerId })
  return {
    skills: rounded(Object.fromEntries(report.bySkill.map(s => [s.skill ?? '', s.cost]))),
    computers: Object.fromEntries(report.bySkill.map(s => [s.skill ?? '', rounded(Object.fromEntries(s.split!.map(p => [names.get(p.key)!, p.cost])))])),
    total: cents(report.totals.cost),
  }
}

async function expectAsSkillCosts(app: TestApp, expected: Figures[], split: boolean): Promise<void> {
  for (const { days, runs, skills, computers, unpriced } of expected) {
    const here = await webFigures(app, days, runs)
    expect(unpriced).toEqual([])
    expect(here.skills, `${days} days, ${runs}`).toEqual(rounded(skills))
    if (split) {
      expect(here.computers, `${days} days, ${runs}, by computer`).toEqual(
        Object.fromEntries(Object.entries(computers).map(([skill, parts]) => [skill, rounded(parts)])))
    }
  }
}

const rows = async (app: TestApp) => (await app.db.query(
  'SELECT id, session_id, subagent, at, model, usage, skill, task FROM responses ORDER BY id'))

describe.skipIf(!skillCosts)('the same cost per skill as skill-costs', () => {
  const apps: TestApp[] = []
  const app = async () => {
    apps.push(await startApp())
    return apps[apps.length - 1]
  }
  beforeAll(() => {
    // The main app's migrations read their schema from here.
    process.chdir(repo)
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-web-collector-'))
    fs.mkdirSync(path.join(root, 'collector'))
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    for (const one of apps) await one.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('for one computer, whether its collector or its dashboard sends', async () => {
    const home = makeHome('one', 1)
    const [collected, sent] = [await app(), await app()]
    await sendFromCollector(collected, 'Demo laptop', home)
    await sendFromDashboard(sent, 'Demo laptop', home)
    const expected = await skillCostsDashboard([{ name: 'Demo laptop', home }])

    const skills = Object.keys(expected[0].skills)
    expect(skills).toEqual(expect.arrayContaining(['ui-build', 'test-writer', 'tile-compare', 'ship-it', 'tidy', '']))
    await expectAsSkillCosts(collected, expected, true)
    await expectAsSkillCosts(sent, expected, true)
    // Response by response. One thing differs, as it does in skill-costs itself: the dashboard
    // charges a reply copied into a forked session to the original, while the collector's goes to
    // whichever of the two it sends first.
    const withoutSession = async (one: TestApp) => (await rows(one)).map(row => ({ ...row, session_id: undefined }))
    expect(await withoutSession(sent)).toEqual(await withoutSession(collected))

    // Both on one computer's transcripts: nothing is added or counted again.
    const before = await rows(sent)
    await sendFromCollector(sent, 'Demo laptop again', home)
    expect(await rows(sent)).toEqual(before)
    await expectAsSkillCosts(sent, expected, true)
  }, 120_000)

  it('for two computers, one with a dashboard and one with only the collector', async () => {
    const laptop = makeHome('two-laptop', 1)
    const pc = makeHome('two-pc', 2, '--variant', 'b')
    // The PC also has a copy of one of the laptop's sessions.
    fs.cpSync(path.join(laptop, 'projects', '-Users-demo-projects-edges'), path.join(pc, 'projects', '-Users-demo-projects-copied'), { recursive: true })
    const both = await app()
    await sendFromDashboard(both, 'Demo laptop', laptop)
    await sendFromCollector(both, 'Demo PC', pc)
    const expected = await skillCostsDashboard([{ name: 'Demo laptop', home: laptop }, { name: 'Demo PC', home: pc }])
    await expectAsSkillCosts(both, expected, true)

    const [all] = expected
    expect(Object.values(all.computers).some(parts => Object.keys(parts).length === 2)).toBe(true)
    // The split adds up to the total, so the copied session is in it once.
    const here = await webFigures(both, 0, 'whole')
    const parts = Object.values(here.computers).flatMap(Object.values).reduce((sum, cost) => sum + cost, 0)
    expect(Math.abs(parts - here.total)).toBeLessThan(1e-6)
  }, 120_000)
})
