import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { contextWindowFor, scanClaudeHierarchy, type HierarchyNode } from './claude-hierarchy'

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
    expect(session.claudeCodeTotalUsd).toBe(1.5)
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
    expect(session.tokens.total).toBe(2 * (10 + 5))
    expect(session.tokens.cacheRead).toBe(180)
    expect(session.contextTokens).toBe(200)
    expect(session.contextLimit).toBe(1_000_000)
    expect(session.contextPercent).toBe(0)
    expect(session.status).toBe('running')
    expect(session.needsInput).toBe(true)
    expect(session.unread).toBe(false) // last reply 1 min ago: not quiet yet
    expect(session.model).toBe('claude-opus-5-5')
    expect(walk(session).every((n) => n.sessionId === 'sess-1')).toBe(true)
  })

  it('honors the time window and a missing projects dir', async () => {
    const none = await scanClaudeHierarchy({ claudeHome: home, now: NOW + 10 * 86_400_000, windowMs: 86_400_000 })
    expect(none.machines[0].sessions).toHaveLength(0)
    const empty = await scanClaudeHierarchy({ claudeHome: path.join(home, 'nope'), now: NOW })
    expect(empty.totals.sessions).toBe(0)
  })

  it('cleans titles, dedupes streamed usage, ignores copied cost-state, flags unread, dedupes resumed sub-agents', async () => {
    const pd = path.join(home, 'projects', 'C--proj')
    const t = (m: number) => new Date(NOW - m * 60_000).toISOString()
    const msg = (ts: string, id: string, out: number) =>
      j({
        type: 'assistant',
        timestamp: ts,
        message: {
          id,
          model: 'claude-opus-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'done.' }],
          usage: { input_tokens: 1000, output_tokens: out, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 },
        },
      })
    const long = '<command-name>/foo</command-name><command-args>' + 'x'.repeat(200) + '</command-args>'
    const sid = 'sess-2'
    fs.mkdirSync(path.join(pd, sid, 'subagents'), { recursive: true })
    fs.writeFileSync(
      path.join(pd, `${sid}.jsonl`),
      [
        user(t(100), long),
        msg(t(90), 'm1', 10),
        msg(t(90), 'm1', 2000), // same message id: later chunk wins
        j({ type: 'cost-state', sessionId: 'other-session', totalCostUSD: 99 }),
        spawn(t(89), 'aaa', 'Build the thing'),
      ].join('\n') + '\n',
    )
    fs.writeFileSync(path.join(pd, sid, 'subagents', 'agent-aaa.jsonl'), [user(t(88), 'go'), msg(t(80), 's1', 1000)].join('\n') + '\n')
    const old = new Date(NOW - 90 * 60_000)
    fs.utimesSync(path.join(pd, `${sid}.jsonl`), old, old)
    fs.utimesSync(path.join(pd, sid, 'subagents', 'agent-aaa.jsonl'), old, old)

    const res = await scanClaudeHierarchy({ claudeHome: home, now: NOW })
    const s2 = res.machines[0].sessions.find((s) => s.id === sid)!
    expect(s2.name.length).toBeLessThanOrEqual(60)
    expect(s2.name.startsWith('/foo xxx')).toBe(true)
    expect(s2.name).not.toContain('<')
    expect(s2.fullName.length).toBeGreaterThan(100)
    expect(s2.tokens).toMatchObject({ input: 1000, output: 2000, cacheRead: 1_000_000, total: 3000 })
    expect(s2.contextTokens).toBe(1_001_000)
    expect(s2.claudeCodeTotalUsd).toBeNull() // the only cost-state row is another session's
    // Own 0.555 (m1 counted once) plus the sub-agent's 0.53.
    expect(s2.costUsd).toBeCloseTo(1.085, 4)
    expect(s2.unread).toBe(true)
    const sub = s2.children.find((c) => c.id === 'aaa')!
    expect(sub.costUsd).toBeCloseTo(0.53, 4)
    expect(sub.unread).toBeNull()

    // A resumed copy: the sub-agent must stay under only one session.
    const copy = 'sess-3'
    fs.mkdirSync(path.join(pd, copy, 'subagents'), { recursive: true })
    fs.copyFileSync(path.join(pd, `${sid}.jsonl`), path.join(pd, `${copy}.jsonl`))
    fs.copyFileSync(path.join(pd, sid, 'subagents', 'agent-aaa.jsonl'), path.join(pd, copy, 'subagents', 'agent-aaa.jsonl'))
    const res2 = await scanClaudeHierarchy({ claudeHome: home, now: NOW })
    const owners = res2.machines[0].sessions.filter((s) => walk(s).some((n) => n.id === 'aaa'))
    expect(owners).toHaveLength(1)
  })
})

// claude-opus-4-5: $5 in, $25 out per MTok. One response of 1M input tokens costs $5.
function response(sessionId: string, id: string, extra: { model?: string; isSidechain?: boolean; agentId?: string; blocks?: unknown[]; stop?: string } = {}, minutesAgo = 30) {
  return j({
    type: 'assistant',
    sessionId,
    isSidechain: extra.isSidechain ?? false,
    ...(extra.agentId ? { agentId: extra.agentId } : {}),
    timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
    message: {
      id,
      model: extra.model ?? 'claude-opus-4-5',
      stop_reason: extra.stop ?? 'end_turn',
      content: extra.blocks ?? [{ type: 'text', text: 'ok.' }],
      usage: { input_tokens: 1_000_000, output_tokens: 0 },
    },
  })
}

function write(file: string, lines: string[], minutesAgo = 30) {
  const full = path.join(home, 'projects', 'p', file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, lines.join('\n') + '\n')
  const d = new Date(NOW - minutesAgo * 60_000)
  fs.utimesSync(full, d, d)
  return full
}

async function scanP(options: Parameters<typeof scanClaudeHierarchy>[0] = {}) {
  fs.rmSync(path.join(home, 'projects', 'C--proj'), { recursive: true, force: true })
  const res = await scanClaudeHierarchy({ claudeHome: home, now: NOW, ...options })
  const byId = new Map(res.machines[0].sessions.map((s) => [s.id, s]))
  return { res, byId }
}

describe('cost', () => {
  function writeForkPair(originalMinutesAgo = 30) {
    const shared = [response('orig', 'm1'), spawn(new Date(NOW - 30 * 60_000).toISOString(), 'kid', 'Helper')]
    const kid = [response('orig', 'k1', { isSidechain: true, agentId: 'kid' })]
    write('orig.jsonl', shared, originalMinutesAgo)
    write('orig/subagents/agent-kid.jsonl', kid, originalMinutesAgo)
    write('fork.jsonl', [...shared, response('fork', 'm2')])
    write('fork/subagents/agent-kid.jsonl', kid)
  }

  it('does not charge a fork for copied lines, and shows the copied sub-agent only once', async () => {
    writeForkPair()
    const { byId } = await scanP()
    expect(byId.get('orig')!.costUsd).toBe(10)
    expect(byId.get('orig')!.children.map((c) => [c.id, c.costUsd])).toEqual([['kid', 5]])
    expect(byId.get('fork')!.costUsd).toBe(5)
    expect(byId.get('fork')!.tokens.input).toBe(1_000_000)
    expect(byId.get('fork')!.contextTokens).toBe(1_000_000)
    expect(byId.get('fork')!.children).toEqual([])
  })

  it('still does not charge the fork when the original is outside the time window', async () => {
    writeForkPair(10 * 1440)
    const { byId } = await scanP({ windowMs: 86_400_000 })
    expect([...byId.keys()]).toEqual(['fork'])
    expect(byId.get('fork')!.costUsd).toBe(5)
  })

  it('charges copied lines, once, when the original transcript is missing', async () => {
    write('fork-a.jsonl', [response('gone', 'm1'), response('fork-a', 'a1')])
    write('fork-b.jsonl', [response('gone', 'm1'), response('fork-b', 'b1')])
    const { byId } = await scanP()
    expect(byId.get('fork-a')!.costUsd + byId.get('fork-b')!.costUsd).toBe(15)
  })

  it('counts a session cost from all sub-agents, also ones outside the window', async () => {
    write('s.jsonl', [response('s', 'm1')], 5)
    write('s/subagents/agent-old.jsonl', [response('s', 'o1', { isSidechain: true, agentId: 'old' })], 10 * 1440)
    const { byId } = await scanP({ windowMs: 86_400_000 })
    expect(byId.get('s')!.costUsd).toBe(10)
    expect(byId.get('s')!.children).toEqual([])
  })

  it('counts sidechain lines in a session file toward its cost but not its model or context', async () => {
    write('s.jsonl', [response('s', 'm1'), response('s', 'side', { isSidechain: true, model: 'claude-haiku-4-5' })])
    const { byId } = await scanP()
    const session = byId.get('s')!
    expect(session.costUsd).toBe(6)
    expect(session.model).toBe('claude-opus-4-5')
    expect(session.tokens.input).toBe(1_000_000)
  })

  it('reports tokens of an unknown model as unpriced instead of guessing', async () => {
    write('s.jsonl', [response('s', 'm1', { model: 'claude-opus-9-9' })])
    const { byId } = await scanP()
    expect(byId.get('s')).toMatchObject({ costUsd: 0, unpricedTokens: 1_000_000, contextLimit: 1_000_000 })
  })
})

describe('cache', () => {
  it('re-reads a transcript only when its size or modification time changes', async () => {
    const file = write('s.jsonl', [response('s', 'm1')])
    const { byId } = await scanP()
    expect(byId.get('s')!.model).toBe('claude-opus-4-5')
    const { atime, mtime } = fs.statSync(file)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('claude-opus-4-5', 'claude-opus-4-6'))
    fs.utimesSync(file, atime, mtime)
    expect((await scanP()).byId.get('s')!.model).toBe('claude-opus-4-5')
    fs.utimesSync(file, new Date(NOW), new Date(NOW))
    expect((await scanP()).byId.get('s')!.model).toBe('claude-opus-4-6')
  })

  it('works out time-dependent fields on each scan and hands out fresh objects', async () => {
    write('s.jsonl', [response('s', 'm1', {}, 1)], 1)
    const first = (await scanP()).byId.get('s')!
    expect(first).toMatchObject({ status: 'running', unread: false, costUsd: 5 })
    first.costUsd = 999
    first.tokens.input = 999
    first.name = 'changed'
    const later = (await scanP({ now: NOW + 2 * 3_600_000 })).byId.get('s')!
    expect(later).toMatchObject({ status: 'asleep', unread: true, costUsd: 5, name: 's' })
    expect(later.tokens.input).toBe(1_000_000)
  })
})

describe('session details', () => {
  it('sees a pending question in a response split over several lines', async () => {
    write('s.jsonl', [
      response('s', 'm1', { stop: 'tool_use', blocks: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: {} }] }),
      response('s', 'm1', { stop: 'tool_use', blocks: [{ type: 'text', text: 'Pick one' }] }),
    ])
    const { byId } = await scanP()
    expect(byId.get('s')).toMatchObject({ needsInput: true, unread: false, costUsd: 5, messageCount: 1 })
  })

  it('takes sub-agent type and name from the meta file', async () => {
    write('s.jsonl', [response('s', 'm1')])
    write('s/subagents/agent-x.jsonl', [response('s', 'x1', { isSidechain: true, agentId: 'x' })])
    write('s/subagents/agent-x.meta.json', [j({ agentType: 'Explore', description: 'Look around' })])
    const { byId } = await scanP()
    expect(byId.get('s')!.children[0]).toMatchObject({ subagentType: 'Explore', name: 'Look around' })
  })

  it('knows each model context window', () => {
    for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-5-6', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-sonnet-4-5[1m]']) {
      expect(contextWindowFor(model), model).toBe(1_000_000)
    }
    for (const model of ['claude-opus-4-5', 'claude-opus-4-20250514', 'claude-haiku-4-5-20251001', 'claude-3-5-haiku', 'claude-opus-9-9', 'gpt-x', null]) {
      expect(contextWindowFor(model), String(model)).toBe(200_000)
    }
  })

  it('reads the configured Claude home and labels the machine by name alone', async () => {
    write('s.jsonl', [response('s', 'm1')])
    vi.stubEnv('MC_CLAUDE_HOME', home)
    vi.stubEnv('MC_MACHINE_NAME', 'demo-box')
    vi.resetModules()
    try {
      const fresh = await import('./claude-hierarchy')
      const res = await fresh.scanClaudeHierarchy({ now: NOW })
      expect(res.machines[0].name).toBe('demo-box')
      expect(res.machines[0].sessions.map((s) => s.id)).toContain('s')
      vi.stubEnv('MC_MACHINE_NAME', '')
      vi.resetModules()
      const unnamed = await import('./claude-hierarchy')
      expect((await unnamed.scanClaudeHierarchy({ now: NOW })).machines[0].name).toBe(os.hostname())
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
})

describe('GET /api/claude/hierarchy', () => {
  afterEach(() => {
    vi.doUnmock('@/lib/auth')
    vi.doUnmock('@/lib/workspace-isolation')
    vi.doUnmock('@/lib/claude-hierarchy')
    vi.resetModules()
  })

  it('refuses a strict workspace before reading any transcript', async () => {
    const scan = vi.fn()
    const deny = vi.fn(() => new Response(null, { status: 403 }))
    vi.resetModules()
    vi.doMock('@/lib/auth', () => ({ requireRole: () => ({ user: { id: 1 } }) }))
    vi.doMock('@/lib/workspace-isolation', () => ({ denyUnscopedResourceForStrictWorkspace: deny }))
    vi.doMock('@/lib/claude-hierarchy', () => ({ scanClaudeHierarchy: scan }))
    const { GET } = await import('@/app/api/claude/hierarchy/route')
    const { NextRequest } = await import('next/server')
    const res = await GET(new NextRequest('http://localhost/api/claude/hierarchy'))
    expect(res.status).toBe(403)
    expect(deny).toHaveBeenCalledWith({ id: 1 }, 'local_sessions', '/api/claude/hierarchy')
    expect(scan).not.toHaveBeenCalled()
  })
})

describe('demo Claude home', () => {
  it('generates the sessions the demo needs', async () => {
    const out = path.join(home, 'demo')
    execFileSync(process.execPath, [path.resolve(__dirname, '../../scripts/demo/make-claude-home.mjs'), out])
    const res = await scanClaudeHierarchy({ claudeHome: out })
    const sessions = res.machines[0].sessions
    const all = sessions.flatMap((s) => walk(s))
    expect(res.totals).toMatchObject({ sessions: 8, needsInput: 1 })
    expect(sessions.filter((s) => s.unread)).toHaveLength(1)
    expect(all.some((n) => n.status === 'running')).toBe(true)
    expect(all.some((n) => n.status === 'idle')).toBe(true)
    expect(all.some((n) => n.kind === 'subagent' && n.children.length > 0)).toBe(true)
    expect(all.every((n) => n.unpricedTokens === 0 && (n.costUsd > 0))).toBe(true)
    expect(new Set(all.map((n) => n.model))).toEqual(new Set(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']))
    const fork = sessions.find((s) => s.name === 'Recipe search: full-text spike')!
    const original = sessions.find((s) => s.name === 'Recipe search plurals')!
    expect(fork.children).toEqual([])
    expect(original.children).toHaveLength(1)
    expect(fs.readFileSync(fork.filePath, 'utf8')).toContain(`"sessionId":"${original.id}"`)
  })
})
