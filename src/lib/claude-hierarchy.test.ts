import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanClaudeHierarchy, type HierarchyNode } from './claude-hierarchy'

let home: string
const NOW = Date.parse('2026-12-18T12:00:00Z')

const j = (o: unknown) => JSON.stringify(o)
function assistant(ts: string, text: string, extra: Record<string, unknown> = {}, blocks: unknown[] = []) {
  return j({
    type: 'assistant',
    timestamp: ts,
    cwd: 'C:\\proj',
    gitBranch: 'main',
    message: {
      model: 'claude-opus-5-5',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }, ...blocks],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 100 },
    },
    ...extra,
  })
}
const user = (ts: string, text: string) => j({ type: 'user', timestamp: ts, message: { role: 'user', content: text } })
const spawn = (ts: string, agentId: string, description: string) =>
  j({ type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, toolUseResult: { agentId, description, subagent_type: 'general-purpose' } })

function walk(n: HierarchyNode, out: HierarchyNode[] = []): HierarchyNode[] {
  out.push(n)
  n.children.forEach((c) => walk(c, out))
  return out
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-hier-'))
  const pd = path.join(home, 'projects', 'C--proj')
  const sid = 'sess-1'
  fs.mkdirSync(path.join(pd, sid, 'subagents'), { recursive: true })
  const t = (m: number) => new Date(NOW - m * 60_000).toISOString()
  fs.writeFileSync(
    path.join(pd, `${sid}.jsonl`),
    [
      user(t(30), 'orchestrate things'),
      assistant(t(29), 'on it'),
      spawn(t(28), 'aaa', 'Build the thing'),
      j({ type: 'cost-state', totalCostUSD: 1.5 }),
      j({ type: 'custom-title', customTitle: 'General orchestrator' }),
      assistant(t(1), 'Which option do you want?'),
    ].join('\n') + '\n',
  )
  fs.writeFileSync(
    path.join(pd, sid, 'subagents', 'agent-aaa.jsonl'),
    [user(t(27), 'do it'), spawn(t(26), 'bbb', 'Nested helper'), assistant(t(25), 'done')].join('\n') + '\n',
  )
  fs.writeFileSync(path.join(pd, sid, 'subagents', 'agent-aaa.meta.json'), j({ finished: true }))
  fs.writeFileSync(path.join(pd, sid, 'subagents', 'agent-bbb.jsonl'), [user(t(25), 'help'), assistant(t(0.5), 'working')].join('\n') + '\n')
  fs.writeFileSync(path.join(pd, sid, 'subagents', 'agent-orphan.jsonl'), [user(t(20), 'lonely'), assistant(t(19), 'x')].join('\n') + '\n')
  // Set mtimes relative to NOW so status derivation is deterministic.
  for (const [f, mins] of [
    [path.join(pd, `${sid}.jsonl`), 1],
    [path.join(pd, sid, 'subagents', 'agent-aaa.jsonl'), 25],
    [path.join(pd, sid, 'subagents', 'agent-bbb.jsonl'), 0.5],
    [path.join(pd, sid, 'subagents', 'agent-orphan.jsonl'), 19],
  ] as Array<[string, number]>) {
    const d = new Date(NOW - mins * 60_000)
    fs.utimesSync(f, d, d)
  }
})

afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

describe('scanClaudeHierarchy', () => {
  it('builds session -> sub-agent -> nested sub-agent tree', async () => {
    const res = await scanClaudeHierarchy({ claudeHome: home, now: NOW, machineName: 'pc' })
    expect(res.machines).toHaveLength(1)
    const [session] = res.machines[0].sessions
    expect(session.name).toBe('General orchestrator')
    expect(session.costUsd).toBe(1.5)
    const a = session.children.find((c) => c.id === 'aaa')!
    expect(a.name).toBe('Build the thing')
    expect(a.status).toBe('finished')
    expect(a.children.map((c) => c.id)).toEqual(['bbb'])
    expect(a.children[0].name).toBe('Nested helper')
    expect(a.children[0].status).toBe('running')
    // Unreferenced sub-agent falls back to the session root.
    expect(session.children.map((c) => c.id)).toContain('orphan')
    expect(res.totals).toMatchObject({ sessions: 1, subagents: 3 })
  })

  it('derives context, tokens, status and needs-input', async () => {
    const res = await scanClaudeHierarchy({ claudeHome: home, now: NOW })
    const [session] = res.machines[0].sessions
    expect(session.tokens.total).toBe(2 * (10 + 5 + 90 + 100))
    expect(session.contextTokens).toBe(200)
    expect(session.contextPercent).toBe(0.1)
    expect(session.status).toBe('running')
    expect(session.needsInput).toBe(true)
    expect(session.unread).toBeNull()
    expect(session.model).toBe('claude-opus-5-5')
    expect(walk(session).every((n) => n.sessionId === 'sess-1')).toBe(true)
  })

  it('honors the time window and a missing projects dir', async () => {
    const none = await scanClaudeHierarchy({ claudeHome: home, now: NOW + 10 * 86_400_000, windowMs: 86_400_000 })
    expect(none.machines[0].sessions).toHaveLength(0)
    const empty = await scanClaudeHierarchy({ claudeHome: path.join(home, 'nope'), now: NOW })
    expect(empty.totals.sessions).toBe(0)
  })
})
