import { describe, expect, it } from 'vitest'
import { chargeResponses, type TranscriptUsage, type UsageRecord } from '@/lib/claude-usage'
import { summarizeClaudeUsage } from '@/lib/claude-usage-report'

// Local-time constructors, so the day boundaries hold in any time zone.
const now = new Date(2026, 11, 21, 12, 0)
const at = (day: number, hour = 12, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()

// Opus 5.6 output is $20 per million tokens, so 1M output tokens = $20.
function record(id: string, sessionId: string, when: number, model = 'claude-opus-5-6', output = 1_000_000): UsageRecord {
  return {
    id, sessionId, model, at: when,
    usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, webSearches: 0, fast: false, usOnly: false },
  }
}

const file = (sessionId: string, records: UsageRecord[], extra: Partial<TranscriptUsage> = {}): TranscriptUsage =>
  ({ sessionId, subagent: false, project: 'demo', records, ...extra })

const report = (files: TranscriptUsage[], days: 0 | 1 | 7 | 30 = 0) =>
  summarizeClaudeUsage(chargeResponses(files), days, now)

describe('summarizeClaudeUsage', () => {
  it('splits days at local midnight and fills the empty ones', () => {
    const result = report([file('a', [
      record('1', 'a', at(18, 23, 59)),
      record('2', 'a', at(20, 0, 0)),
    ])])
    expect(result.byDay).toEqual([
      { date: '2026-12-18', cost: 20 },
      { date: '2026-12-19', cost: 0 },
      { date: '2026-12-20', cost: 20 },
      { date: '2026-12-21', cost: 0 },
    ])
  })

  it('filters by when each response happened, counting whole calendar days', () => {
    const files = [file('a', [
      record('today', 'a', at(21, 0, 0)),
      record('yesterday', 'a', at(20, 23, 59)),
      record('week-start', 'a', at(15, 0, 0)),
      record('before-week', 'a', at(14, 23, 59)),
      record('old', 'a', new Date(2026, 0, 1).getTime()),
      record('undated', 'a', 0),
    ])]
    expect(report(files, 1).totals.responses).toBe(1)
    expect(report(files, 7).totals.responses).toBe(3)
    expect(report(files, 30).totals.responses).toBe(4)
    expect(report(files, 0).totals.responses).toBe(6)
    expect(report(files, 7).byDay).toHaveLength(7)
    expect(report(files, 7).byDay[0]).toEqual({ date: '2026-12-15', cost: 20 })
  })

  it('charges copied history in a fork to the original session and project', () => {
    const shared = record('1', 'a', at(20))
    const result = report([
      file('b', [shared, record('2', 'b', at(20))], { project: 'fork-dir' }),
      file('a', [shared]),
    ])
    expect(result.totals.cost).toBe(40)
    expect(result.byProject).toHaveLength(2)
    expect(result.byProject).toEqual(expect.arrayContaining([
      { project: 'fork-dir', cost: 20, sessions: 1 },
      { project: 'demo', cost: 20, sessions: 1 },
    ]))
  })

  it('reports the sub-agent share per period and per session', () => {
    const result = report([
      file('a', [record('1', 'a', at(21))]),
      file('a', [record('2', 'a', at(21), 'claude-haiku-4-5')], { subagent: true }),
    ])
    expect(result.totals).toMatchObject({ cost: 25, subagentCost: 5, responses: 2, outputTokens: 2_000_000 })
    expect(result.topSessions).toEqual([{ id: 'a', project: 'demo', model: 'claude-opus-5-6', cost: 25, subagentCost: 5 }])
    expect(result.byProject).toEqual([{ project: 'demo', cost: 25, sessions: 1 }])
  })

  it('lists unknown models as unpriced instead of guessing', () => {
    const result = report([file('a', [
      record('1', 'a', at(21), 'claude-opus-9-9', 42),
      record('2', 'a', at(21), '<synthetic>', 0),
    ])])
    expect(result.totals).toMatchObject({ cost: 0, unpricedTokens: 42, responses: 1 })
    expect(result.byModel).toEqual([{ model: 'claude-opus-9-9', cost: 0, tokens: 42, responses: 1, unpricedTokens: 42 }])
  })

  it('keeps the four kinds of token apart', () => {
    const line = record('1', 'a', at(21))
    line.usage = { ...line.usage, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }
    expect(report([file('a', [line])]).totals).toMatchObject({
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4,
    })
  })

  it('keeps only the ten costliest sessions', () => {
    const files = Array.from({ length: 12 }, (_, i) => file(`s${i}`, [record(`${i}`, `s${i}`, at(21), 'claude-opus-5-6', (i + 1) * 1000)]))
    const result = report(files)
    expect(result.topSessions.map(s => s.id)).toEqual(['s11', 's10', 's9', 's8', 's7', 's6', 's5', 's4', 's3', 's2'])
  })

  it('is empty without data', () => {
    expect(report([])).toMatchObject({ byDay: [], byModel: [], byProject: [], topSessions: [] })
  })
})
