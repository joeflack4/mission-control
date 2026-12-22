import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({
  isolation: 'shared',
  auth: null as unknown,
}))

vi.mock('@/lib/auth', () => ({ requireRole: vi.fn(() => state.auth) }))
vi.mock('@/lib/db', () => ({
  getDatabase: () => ({
    prepare: () => ({ get: () => ({ id: 1, tenant_id: 1, isolation: state.isolation }) }),
  }),
  logAuditEvent: vi.fn(),
}))
vi.mock('@/lib/claude-skill-names', () => ({
  loadSkillNames: () => ({ aliases: new Map(), tasks: new Map() }),
  assignSkillColors: (top: string[]) => new Map(top.map((skill, i) => [skill, i + 1])),
}))

let home: string
let GET: typeof import('@/app/api/claude/usage/route').GET

const get = (query = '') => GET(new NextRequest(`http://localhost/api/claude/usage${query}`))

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-usage-route-'))
  const dir = path.join(home, 'projects', 'slug')
  fs.mkdirSync(path.join(dir, 'a', 'subagents'), { recursive: true })
  const reply = (id: string, timestamp: string, skill?: string) => JSON.stringify({
    type: 'assistant', sessionId: 'a', timestamp, cwd: '/work/demo-app', attributionSkill: skill,
    message: {
      id, role: 'assistant', model: 'claude-opus-5-6',
      content: [{ type: 'text', text: 'SECRET-REPLY' }],
      usage: { input_tokens: 0, output_tokens: 1_000_000 },
    },
  })
  const prompt = JSON.stringify({ type: 'user', sessionId: 'a', message: { role: 'user', content: 'SECRET-PROMPT' } })
  fs.writeFileSync(path.join(dir, 'a.jsonl'), [prompt, reply('m1', new Date().toISOString(), 'demo:tidy'), reply('m2', '2020-01-01T12:00:00.000Z')].join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'a', 'subagents', 'agent-x.jsonl'), reply('m3', new Date().toISOString()) + '\n')
  process.env.MC_CLAUDE_HOME = home
  vi.resetModules()
  GET = (await import('@/app/api/claude/usage/route')).GET
})

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true })
  delete process.env.MC_CLAUDE_HOME
})

beforeEach(() => {
  state.isolation = 'shared'
  state.auth = { user: { id: 1, username: 'viewer', role: 'viewer', workspace_id: 1, tenant_id: 1 } }
})

describe('GET /api/claude/usage', () => {
  it('requires a viewer', async () => {
    state.auth = { error: 'Authentication required', status: 401 }
    expect((await get()).status).toBe(401)
  })

  it('is refused in a strict workspace', async () => {
    state.isolation = 'strict'
    expect((await get()).status).toBe(403)
  })

  it('rejects other periods', async () => {
    for (const query of ['?days=2', '?days=abc', '?days=']) {
      expect((await get(query)).status).toBe(400)
    }
  })

  it('filters by response time and returns no message text', async () => {
    const week = await (await get('?days=7')).json()
    expect(week.totals).toMatchObject({ cost: 40, subagentCost: 20, responses: 2 })
    expect(week.byProject).toEqual([{ project: 'demo-app', cost: 40, sessions: 1 }])

    const all = await (await get('?days=0')).json()
    expect(all.totals).toMatchObject({ cost: 60, responses: 3 })
    expect(JSON.stringify(all)).not.toContain('SECRET')
  })

  it('splits the cost by skill', async () => {
    const report = await (await get('?days=7&runs=label')).json()
    expect(report.runs).toBe('label')
    expect(report.bySkill.map((s: { skill: string | null; cost: number; slot: number | null }) => [s.skill, s.cost, s.slot]))
      .toEqual(expect.arrayContaining([['tidy', 20, 1], [null, 20, null]]))
    expect(report.byDaySkill).toHaveLength(2)
    expect((await (await get()).json()).runs).toBe('whole')
  })

  it('rejects other run modes', async () => {
    for (const query of ['?runs=all', '?runs=', '?runs=Label']) expect((await get(query)).status).toBe(400)
  })

  it('defaults to 30 days', async () => {
    expect((await (await get()).json()).days).toBe(30)
  })
})
