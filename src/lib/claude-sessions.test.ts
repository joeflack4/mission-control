import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let fixtureDir: string

function writeSessionFixture(dir: string, sessionId: string, mtimeMs: number): string {
  const filePath = path.join(dir, `${sessionId}.jsonl`)
  const line = JSON.stringify({
    sessionId,
    type: 'user',
    timestamp: new Date(mtimeMs).toISOString(),
    message: { role: 'user', content: 'hi' },
  })
  fs.writeFileSync(filePath, `${line}\n`)
  const mtime = new Date(mtimeMs)
  fs.utimesSync(filePath, mtime, mtime)
  return filePath
}

async function loadScanClaudeSessions(env: Record<string, string | undefined>) {
  vi.resetModules()
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const mod = await import('./claude-sessions')
  return mod.scanClaudeSessions
}

describe('scanClaudeSessions session window', () => {
  beforeEach(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-claude-home-'))
    const projectDir = path.join(fixtureDir, 'projects', 'test-project')
    fs.mkdirSync(projectDir, { recursive: true })

    const now = Date.now()
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000

    writeSessionFixture(projectDir, 'fresh-session', now)
    writeSessionFixture(projectDir, 'old-session', tenDaysAgo)
  })

  afterEach(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true })
    delete process.env.MC_CLAUDE_HOME
    delete process.env.MC_SESSION_SCAN_WINDOW_MS
    vi.resetModules()
  })

  it('skips files outside the configured window', async () => {
    const scanClaudeSessions = await loadScanClaudeSessions({
      MC_CLAUDE_HOME: fixtureDir,
      MC_SESSION_SCAN_WINDOW_MS: String(24 * 60 * 60 * 1000), // 1 day
    })

    const sessions = await scanClaudeSessions()

    expect(sessions.map(s => s.sessionId)).toEqual(['fresh-session'])
  })

  it('scans everything when the window is unset (default, unchanged behavior)', async () => {
    const scanClaudeSessions = await loadScanClaudeSessions({
      MC_CLAUDE_HOME: fixtureDir,
      MC_SESSION_SCAN_WINDOW_MS: undefined,
    })

    const sessions = await scanClaudeSessions()

    expect(sessions.map(s => s.sessionId).sort()).toEqual(['fresh-session', 'old-session'])
  })
})

describe('scanClaudeSessions usage and cost', () => {
  let projectDir: string

  beforeEach(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-claude-home-'))
    projectDir = path.join(fixtureDir, 'projects', 'test-project')
    fs.mkdirSync(projectDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true })
    delete process.env.MC_CLAUDE_HOME
    vi.resetModules()
  })

  const reply = (sessionId: string, id: string, output: number, extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    sessionId,
    timestamp: '2026-12-01T10:00:00.000Z',
    message: { id, role: 'assistant', model: 'claude-opus-5-6', content: [], usage: { input_tokens: 0, output_tokens: output } },
    ...extra,
  })
  const write = (file: string, lines: unknown[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  }
  const scan = async () => {
    const scanClaudeSessions = await loadScanClaudeSessions({ MC_CLAUDE_HOME: fixtureDir })
    return new Map((await scanClaudeSessions()).map(s => [s.sessionId, s]))
  }

  it('counts a response once when it spans several lines, using the final counts', async () => {
    write(path.join(projectDir, 'a.jsonl'), [reply('a', 'm1', 10), reply('a', 'm1', 10), reply('a', 'm1', 500_000)])
    const a = (await scan()).get('a')!
    expect(a.assistantMessages).toBe(1)
    expect(a.outputTokens).toBe(500_000)
    expect(a.estimatedCost).toBeCloseTo(10, 6) // 0.5M x $20
  })

  it('lists a fork as its own session and charges copied history to the original', async () => {
    write(path.join(projectDir, 'a.jsonl'), [reply('a', 'm1', 100)])
    write(path.join(projectDir, 'b.jsonl'), [reply('a', 'm1', 100), reply('b', 'm2', 7)])
    const sessions = await scan()
    expect([...sessions.keys()].sort()).toEqual(['a', 'b'])
    expect(sessions.get('a')!.outputTokens).toBe(100)
    expect(sessions.get('b')!.outputTokens).toBe(7)
  })

  it('charges copied history to the fork when the original transcript is gone', async () => {
    write(path.join(projectDir, 'b.jsonl'), [reply('a', 'm1', 100), reply('b', 'm2', 7)])
    expect((await scan()).get('b')!.outputTokens).toBe(107)
  })

  it('adds sub-agents to the session that started them, and reports their share', async () => {
    write(path.join(projectDir, 'a.jsonl'), [
      reply('a', 'm1', 1_000_000),
      reply('a', 'old', 1_000_000, { isSidechain: true }),
    ])
    write(path.join(projectDir, 'a', 'subagents', 'agent-x.jsonl'), [reply('a', 'm2', 1_000_000)])
    write(path.join(projectDir, 'a', 'subagents', 'nested', 'agent-y.jsonl'), [reply('a', 'm3', 1_000_000)])
    const a = (await scan()).get('a')!
    expect(a.estimatedCost).toBeCloseTo(80, 6)
    expect(a.subagentCost).toBeCloseTo(60, 6)
  })

  it('reports tokens of unknown models instead of guessing a price', async () => {
    const line = reply('a', 'm1', 42)
    line.message.model = 'claude-opus-9-9'
    write(path.join(projectDir, 'a.jsonl'), [line])
    const a = (await scan()).get('a')!
    expect(a.estimatedCost).toBe(0)
    expect(a.unpricedTokens).toBe(42)
  })

  it('picks up lines added after the first scan', async () => {
    const file = path.join(projectDir, 'a.jsonl')
    write(file, [reply('a', 'm1', 1)])
    const scanClaudeSessions = await loadScanClaudeSessions({ MC_CLAUDE_HOME: fixtureDir })
    expect((await scanClaudeSessions())[0].outputTokens).toBe(1)
    write(file, [reply('a', 'm1', 1), reply('a', 'm2', 2)])
    expect((await scanClaudeSessions())[0].outputTokens).toBe(3)
  })
})
