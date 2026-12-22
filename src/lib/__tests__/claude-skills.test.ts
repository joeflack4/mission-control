/**
 * Made-up transcripts only, in the shape of Claude Code's files. The cases are ported from
 * skill-costs (tests/test_collector.py and tests/test_server.py).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkillNames } from '@/lib/claude-skills'
import { canonicalSkill } from '@/lib/claude-skills'
import { summarizeClaudeUsage, topSkills, type ClaudeUsageReport, type RunMode } from '@/lib/claude-usage-report'

let home: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-skills-'))
  process.env.MC_CLAUDE_HOME = home
  vi.resetModules()
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
  delete process.env.MC_CLAUDE_HOME
})

type Line = Record<string, unknown>
interface Reply { skill?: string; tool?: [string, string, object?]; session?: string; at?: string; output?: number; lines?: number }

/** By default 100,000 output tokens on Opus 5.5: exactly $2.00. */
function reply(id: string, { skill, tool, session = 's1', at = '2026-01-05T10:00:00Z', output = 100_000, lines = 1 }: Reply = {}): Line[] {
  const line = {
    type: 'assistant', sessionId: session, timestamp: at, ...(skill ? { attributionSkill: skill } : {}),
    message: {
      id, model: 'claude-opus-5-5',
      content: tool ? [{ type: 'tool_use', id: tool[0], name: tool[1], input: tool[2] ?? {} }] : [{ type: 'text', text: 'x' }],
      usage: { input_tokens: 0, output_tokens: output },
    },
  }
  return Array<Line>(lines).fill(line)
}

const prompt = (text = 'hello', extra: Line = {}): Line => ({ type: 'user', message: { role: 'user', content: text }, ...extra })

/** Write a session's file, or one of its sub-agents' when `agent` is given. */
function write(session: string, lines: Array<Line | Line[]>, agent?: string, startedBy?: string, tail = '') {
  const dir = path.join(home, 'projects', '-made-up')
  const file = agent ? path.join(dir, session, 'subagents', `agent-${agent}.jsonl`) : path.join(dir, `${session}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.flat().map(line => JSON.stringify(line)).join('\n') + '\n' + tail)
  if (agent) fs.writeFileSync(file.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ toolUseId: startedBy }))
}

async function scan() {
  const { scanClaudeResponses } = await import('@/lib/claude-sessions')
  return scanClaudeResponses()
}

async function skills() {
  return Object.fromEntries((await scan()).map(r => [r.record.id, r.record.skill]))
}

const names = (aliases: Record<string, string> = {}, tasks: Record<string, string> = {}): SkillNames =>
  ({ aliases: new Map(Object.entries(aliases)), tasks: new Map(Object.entries(tasks)) })

const costs = (report: ClaudeUsageReport) => Object.fromEntries(report.bySkill.map(s => [s.skill ?? 'none', s.cost]))

async function report(options: { runs?: RunMode; names?: SkillNames; days?: 0 | 1 | 7 | 30; now?: Date } = {}) {
  return summarizeClaudeUsage(await scan(), options.days ?? 0, options.now ?? new Date('2026-01-06T12:00:00Z'), options)
}

describe('which skill a response belongs to', () => {
  it('counts repeated lines once and skips a half-written line', async () => {
    write('s1', [prompt(), reply('m1', { lines: 4 }), reply('m2', { skill: 'a:tidy' })], undefined, undefined, '{"type": "assistant", "mess')
    expect(await skills()).toEqual({ m1: null, m2: 'a:tidy' })
    expect(costs(await report())).toEqual({ none: 2, tidy: 2 })
  })

  it('keeps a label that only one line of the response carries', async () => {
    write('s1', [prompt(), reply('m1', { skill: 'tidy' }), reply('m1')])
    expect(await skills()).toEqual({ m1: 'tidy' })
  })

  it('takes the label, else the skill a sub-agent loaded, else the one that started it', async () => {
    write('s1', [prompt(), reply('m1', { tool: ['t1', 'Agent'] }), reply('m2', { skill: 'a:tidy', tool: ['t2', 'Agent'] })])
    write('s1', [reply('x1'), reply('x2', { tool: ['t3', 'Skill', { skill: 'b:mail' }] }), reply('x3')], 'plain', 't1')
    write('s1', [reply('y1'), reply('y2', { tool: ['t4', 'Skill', { skill: 'b:mail' }] }), reply('y3')], 'inside', 't2')
    expect(await skills()).toEqual({
      m1: null, m2: 'a:tidy',
      x1: null, x2: null, x3: 'b:mail',
      y1: 'a:tidy', y2: 'a:tidy', y3: 'b:mail',
    })
  })

  it('passes a skill down through nested sub-agents', async () => {
    write('s1', [prompt(), reply('m1', { skill: 'plan', tool: ['t1', 'Agent'] })])
    write('s1', [reply('a1', { tool: ['t2', 'Agent'] })], 'outer', 't1')
    write('s1', [reply('b1')], 'inner', 't2')
    expect(await skills()).toEqual({ m1: 'plan', a1: 'plan', b1: 'plan' })
  })

  it('does not let a main conversation load a skill for later responses', async () => {
    write('s1', [prompt(), reply('m1', { tool: ['t1', 'Skill', { skill: 'mail' }] }), reply('m2')])
    expect(await skills()).toEqual({ m1: null, m2: null })
  })

  it("ends a sub-agent's skill at its next instruction", async () => {
    const first = prompt('one', { promptId: 'p1' })
    const second = prompt('two', { promptId: 'p2' })
    write('s1', [prompt(), reply('m1', { tool: ['t1', 'Agent'] })])
    write('s1', [first, reply('x1', { tool: ['t2', 'Skill', { skill: 'mail' }] }), first, reply('x2'), second, reply('x3')], 'one', 't1')
    expect(await skills()).toMatchObject({ x2: 'mail', x3: null })
  })

  it('counts a forked sub-agent copy once, as its parent has it', async () => {
    write('s1', [prompt(), reply('m1', { tool: ['t1', 'Agent'], output: 70 })])
    write('s1', [reply('m1', { output: 5 }), reply('f1')], 'fork', 't1')
    const responses = await scan()
    expect(responses.map(r => r.record.id)).toEqual(['m1', 'f1'])
    expect(responses[0]).toMatchObject({ subagent: false, record: { usage: { output: 70 } } })
  })

  it('charges a forked session copy to the original session and its skill', async () => {
    write('a', [prompt(), reply('m1', { session: 'a', skill: 'tidy' })])
    write('b', [reply('m1', { session: 'a', skill: 'tidy' }), prompt(), reply('m2', { session: 'b' })])
    const responses = await scan()
    expect(responses.map(r => [r.record.id, r.sessionId, r.record.skill])).toEqual([['m1', 'a', 'tidy'], ['m2', 'b', null]])
    expect(costs(await report())).toEqual({ tidy: 2, none: 2 })
  })

  it('reads a skill again when the transcript grows', async () => {
    write('s1', [prompt(), reply('m1')])
    expect(await skills()).toEqual({ m1: null })
    write('s1', [prompt(), reply('m1'), reply('m2', { skill: 'tidy' })])
    expect(await skills()).toEqual({ m1: null, m2: 'tidy' })
  })
})

describe('scheduled runs', () => {
  function writeRun() {
    write('s', [
      prompt('<scheduled-task name="nightly" file="/x">'),
      reply('1', { session: 's' }),
      reply('2', { session: 's', skill: 'plan:plan', at: '2026-01-05T10:01:00Z' }),
      reply('3', { session: 's', skill: 'mail', at: '2026-01-05T10:02:00Z' }),
    ])
    write('chat', [prompt(), reply('4', { session: 'chat', skill: 'mail' })])
  }

  it('counts a whole run toward the first skill it used, or by label alone', async () => {
    writeRun()
    expect(costs(await report())).toEqual({ plan: 6, mail: 2 })
    expect(costs(await report({ runs: 'label' }))).toEqual({ none: 2, plan: 2, mail: 4 })
  })

  it('counts it toward the skill set for its task', async () => {
    writeRun()
    expect(costs(await report({ names: names({}, { nightly: 'mail' }) }))).toEqual({ mail: 8 })
  })

  it("prefers the run's own conversation over an earlier sub-agent response", async () => {
    write('s1', [
      prompt('<scheduled-task name="nightly">'),
      reply('m1', { skill: 'main-skill', at: '2026-01-05T10:05:00Z', tool: ['t1', 'Agent'] }),
    ])
    write('s1', [reply('x1', { skill: 'helper', at: '2026-01-05T10:00:00Z' })], 'one', 't1')
    expect(costs(await report())).toEqual({ 'main-skill': 4 })
  })

  it('does not call a session scheduled for a task named later on', async () => {
    write('s1', [prompt(), reply('m1'), prompt('<scheduled-task name="fake">'), reply('m2', { skill: 'tidy' })])
    expect((await scan()).every(r => !r.task)).toBe(true)
    expect(costs(await report())).toEqual({ none: 2, tidy: 2 })
  })
})

describe('joined names', () => {
  it('treats plugin, slash and case forms as one skill unless an alias says otherwise', () => {
    const none = new Map<string, string>()
    expect(new Set(['a:tidy', '/tidy', ' Tidy ', 'tidy'].map(n => canonicalSkill(n, none)))).toEqual(new Set(['tidy']))
    expect(canonicalSkill('', none)).toBeNull()
    expect(canonicalSkill(null, none)).toBeNull()
    const exact = new Map([['other:tidy', 'other-tidy']])
    expect(canonicalSkill('other:tidy', exact)).toBe('other-tidy')
    expect(canonicalSkill('a:tidy', exact)).toBe('tidy')
    expect(canonicalSkill('constructor', none)).toBe('constructor')
  })

  it('changes past usage', async () => {
    write('s1', [prompt(), reply('1', { skill: 'Old-Name' }), reply('2', { skill: 'new-name' })])
    expect(costs(await report())).toEqual({ 'old-name': 2, 'new-name': 2 })
    expect(costs(await report({ names: names({ 'old-name': 'new-name' }) }))).toEqual({ 'new-name': 4 })
  })
})

describe('totals by skill', () => {
  it('adds up exactly to the total of the same period, in both run modes', async () => {
    const lines: Line[] = [prompt('<scheduled-task name="nightly">')]
    for (let i = 0; i < 60; i++) {
      lines.push(...reply(`m${i}`, {
        skill: i % 4 ? `skill-${i % 7}` : undefined,
        output: 7 + i * 13,
        at: new Date(Date.parse('2026-01-06T12:00:00Z') - i * 9 * 3_600_000).toISOString(),
      }))
    }
    write('s1', lines)
    for (const days of [0, 1, 7, 30] as const) {
      for (const runs of ['whole', 'label'] as const) {
        const result = await report({ days, runs })
        expect(result.bySkill.reduce((sum, s) => sum + s.cost, 0)).toBe(result.totals.cost)
        expect(result.bySkill.reduce((sum, s) => sum + s.responses, 0)).toBe(result.totals.responses)
        expect(result.byDaySkill.reduce((sum, d) => sum + d.cost, 0)).toBeCloseTo(result.totals.cost, 12)
        expect(result.byDay.reduce((sum, d) => sum + d.cost, 0)).toBeCloseTo(result.totals.cost, 12)
      }
    }
  })

  it('splits days at local midnight and reports share, tokens and last use', async () => {
    const late = new Date(2026, 0, 4, 23, 59).toISOString()
    const early = new Date(2026, 0, 5, 0, 1).toISOString()
    write('s1', [prompt(), reply('1', { skill: 'tidy', at: late }), reply('2', { skill: 'tidy', at: early }), reply('3', { at: early, output: 200_000 })])
    const now = new Date(2026, 0, 5, 12, 0)
    const all = await report({ now })
    expect(all.byDaySkill).toEqual([
      { date: '2026-01-04', skill: 'tidy', cost: 2 },
      { date: '2026-01-05', skill: 'tidy', cost: 2 },
      { date: '2026-01-05', skill: null, cost: 4 },
    ])
    const today = await report({ now, days: 1 })
    expect(today.bySkill).toEqual([
      expect.objectContaining({ skill: null, cost: 4, share: 2 / 3, responses: 1, outputTokens: 200_000 }),
      expect.objectContaining({ skill: 'tidy', cost: 2, share: 1 / 3, responses: 1, lastUsed: early }),
    ])
  })
})

describe('skill colours', () => {
  it('ranks the eight costliest skills, the same way whichever run mode is shown', async () => {
    write('s1', [prompt(), ...Array.from({ length: 10 }, (_, i) => reply(`m${i}`, { skill: `skill-${i}`, output: 100_000 - i * 1000 }))])
    expect(topSkills(await scan())).toEqual(Array.from({ length: 8 }, (_, i) => `skill-${i}`))
  })
})
