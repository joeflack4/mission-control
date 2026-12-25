// @vitest-environment node
// The log read into the database, and what became of each question. All data is made up.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))

let root: string
let dir: string
let db: Database.Database
let records: typeof import('@/lib/approvals/records')

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-approve-records-')))
  vi.stubEnv('MC_CLAUDE_HOME', path.join(root, 'claude'))
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, 'data'))
  vi.resetModules()
  dir = path.join(root, 'data', 'off-switch')
  fs.mkdirSync(dir, { recursive: true })
  db = new Database(':memory:')
  const { runMigrations } = await import('@/lib/migrations')
  runMigrations(db)
  state.db = db
  records = await import('@/lib/approvals/records')
})
afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

let serial = 0
const line = (extra: object = {}) => {
  serial++
  return `${JSON.stringify({
    id: `id-${serial}`, time: new Date().toISOString(), session: 'session-a', agent: null, tool: 'Bash',
    tool_use_id: `toolu_${serial}`, rule: 'npm-publish', kind: 'publish', effect: 'ask', mode: 'default', ...extra,
  })}\n`
}
const log = (name = 'approvals.jsonl') => path.join(dir, name)
const count = () => (db.prepare('SELECT COUNT(*) AS n FROM approval_events').get() as { n: number }).n
const outcomes = () => Object.fromEntries(
  (db.prepare('SELECT tool_use_id, outcome FROM approval_events').all() as Array<{ tool_use_id: string; outcome: string }>)
    .map(row => [row.tool_use_id, row.outcome]))

const by = (source: string, decision = 'accept') => ({ permissionDecision: { decision, source } })
const once = by('user_temporary')

/** A transcript line with a tool's result, as Claude Code 2.1 writes it. */
const result = (id: string, line: object = {}, block: object = {}) =>
  `${JSON.stringify({ type: 'user', ...line, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done', ...block }] } })}\n`
const rejected = { is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected." }
const reason = { is_error: true, content: "Mission Control's approvals: the owner of this computer asks to confirm publishing." }

function transcript(text: string, ...parts: string[]) {
  const file = path.join(root, 'claude', 'projects', '-made-up', ...(parts.length ? parts : ['session-a.jsonl']))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

describe('reading the log', () => {
  it('counts each line once, however often it is read', () => {
    fs.writeFileSync(log(), line() + line())
    expect(records.readLog()).toBe(2)
    expect(records.readLog()).toBe(0)
    fs.appendFileSync(log(), line())
    expect(records.readLog()).toBe(1)
    expect(count()).toBe(3)
  })

  it('loses none when the log is rotated, and removes a rotated file only when it is old', () => {
    fs.writeFileSync(log(), line())
    records.readLog()
    // More is written, the file is rotated twice, and a new one begins, all before the next read.
    fs.appendFileSync(log(), line())
    fs.renameSync(log(), log('approvals.jsonl.1-1'))
    fs.writeFileSync(log(), line())
    fs.renameSync(log(), log('approvals.jsonl.2-2'))
    fs.writeFileSync(log(), line())
    expect(records.readLog()).toBe(3)
    expect(fs.readdirSync(dir).sort()).toEqual(['approvals.jsonl', 'approvals.jsonl.1-1', 'approvals.jsonl.2-2'])
    expect(records.readLog(Date.now() + 120_000)).toBe(0)
    expect(fs.readdirSync(dir)).toEqual(['approvals.jsonl'])
    expect(count()).toBe(4)
  })

  it('reads a line that was only half written the next time', () => {
    const whole = line()
    fs.writeFileSync(log(), line() + whole.slice(0, 40))
    expect(records.readLog()).toBe(1)
    fs.appendFileSync(log(), whole.slice(40))
    expect(records.readLog()).toBe(1)
  })

  it('reads the line after one that was cut off', () => {
    fs.writeFileSync(log(), `${line().slice(0, 40)}\n${line()}`)
    expect(records.readLog()).toBe(1)
  })

  it('does not read a link or a pipe in the log’s place', () => {
    const elsewhere = path.join(root, 'elsewhere')
    fs.writeFileSync(elsewhere, line())
    fs.symlinkSync(elsewhere, log())
    execFileSync('mkfifo', [log('approvals.jsonl.1-1')])
    expect(records.readLog()).toBe(0)
  })

  it('keeps only its own columns, whatever else a line holds', () => {
    fs.writeFileSync(log(), line({ command: 'private-words' }))
    records.readLog()
    expect(JSON.stringify(db.prepare('SELECT * FROM approval_events').all())).not.toContain('private-words')
  })
})

describe('what became of a question', () => {
  const run = async (lines: string[], text: string) => {
    fs.writeFileSync(log(), lines.join(''))
    transcript(text)
    await records.updateRecords()
    return outcomes()
  }

  it('tells approved from refused from nobody there to ask', async () => {
    const ids = ['yes', 'no', 'no-older', 'headless', 'headless-older', 'allowed-unasked', 'saved-rule', 'no-source', 'other-rule', 'cut', 'failed']
    expect(await run(ids.map(tool_use_id => line({ tool_use_id })), [
      result('yes', once),
      result('no', { toolDenialKind: 'user-rejected' }, rejected),
      result('no-older', {}, rejected),
      result('headless', { toolDenialKind: 'user-rejected', ...by('config', 'reject') }, reason),
      result('headless-older', {}, reason),
      result('allowed-unasked', by('config')),
      result('saved-rule', by('user_permanent')),
      result('no-source'),
      result('other-rule', { toolDenialKind: 'permission-rule', ...by('hook', 'reject') }, { is_error: true }),
      result('cut', { toolDenialKind: 'interrupted' }, { is_error: true }),
      result('failed', once, { is_error: true, content: 'Exit code 1' }),
    ].join(''))).toEqual({
      yes: 'approved', no: 'refused', 'no-older': 'refused', headless: 'unanswered', 'headless-older': 'unanswered',
      'allowed-unasked': 'unknown', 'saved-rule': 'unknown', 'no-source': 'unknown', 'other-rule': 'unknown', cut: 'unknown', failed: 'approved',
    })
  })

  it.each(['default', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions', null])(
    'does not call a result with no source approved, in mode %s', async mode => {
      expect(await run([line({ tool_use_id: 'ran', mode })], result('ran'))).toEqual({ ran: 'unknown' })
    })

  it('reads only the transcript’s user lines, and keeps the one with the decision', async () => {
    // A second copy of a result, without the decision, comes after it or before it.
    const copy = (id: string, block: object = {}) => result(id, { type: 'api-request-blob' }, block)
    const userCopy = (id: string) => result(id, {}, { is_error: true, content: 'copy' })
    const blocked = { toolDenialKind: 'permission-rule', ...by('hook', 'reject') }
    expect(await run(['blocked', 'said-no', 'said-yes', 'copy-only', 'twice'].map(tool_use_id => line({ tool_use_id })), [
      result('blocked', blocked, { is_error: true }), copy('blocked'),
      result('said-no', { toolDenialKind: 'user-rejected' }, rejected), copy('said-no'),
      copy('said-yes'), result('said-yes', once), copy('said-yes'),
      copy('copy-only', rejected),
      result('twice', once), userCopy('twice'),
    ].join(''))).toEqual({ blocked: 'unknown', 'said-no': 'refused', 'said-yes': 'approved', 'copy-only': null, twice: 'approved' })
  })

  it('looks in a sub-agent’s own transcript', async () => {
    fs.writeFileSync(log(), line({ tool_use_id: 'sub', agent: 'agent1' }))
    transcript(result('sub', once), 'session-a', 'subagents', 'agent-agent1.jsonl')
    await records.updateRecords()
    expect(outcomes()).toEqual({ sub: 'approved' })
  })

  it('waits for an answer, and says not known when none can come', async () => {
    fs.writeFileSync(log(), line({ tool_use_id: 'waiting' }) + line({ tool_use_id: 'gone', session: 'gone', time: new Date(Date.now() - 2 * 3_600_000).toISOString() }) + line({ tool_use_id: null }))
    transcript('')
    await records.updateRecords()
    expect(outcomes()).toEqual({ waiting: null, gone: 'unknown', null: 'unknown' })
    // The answer arrives.
    fs.appendFileSync(path.join(root, 'claude', 'projects', '-made-up', 'session-a.jsonl'), result('waiting', once))
    fs.utimesSync(path.join(root, 'claude', 'projects', '-made-up', 'session-a.jsonl'), new Date(), new Date(Date.now() + 1000))
    await records.updateRecords()
    expect(outcomes().waiting).toBe('approved')
  })

  it('gives up after a week', async () => {
    fs.writeFileSync(log(), line({ tool_use_id: 'old', time: new Date(Date.now() - 8 * 86_400_000).toISOString() }))
    transcript('')
    await records.updateRecords()
    expect(outcomes()).toEqual({ old: 'unknown' })
  })

  it('never follows a made-up session name out of the projects folder', async () => {
    fs.writeFileSync(log(), line({ tool_use_id: 'x', session: '../../secret', time: new Date(Date.now() - 2 * 3_600_000).toISOString() }))
    fs.mkdirSync(path.join(root, 'claude', 'projects', '-made-up'), { recursive: true })
    fs.writeFileSync(path.join(root, 'secret.jsonl'), result('x'))
    await records.updateRecords()
    expect(outcomes()).toEqual({ x: 'unknown' })
  })
})

describe('the numbers', () => {
  it('counts by kind for 7 and 30 days, leaving out broken-file lines', async () => {
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString()
    fs.writeFileSync(log(), [
      line({ effect: 'record' }), line({ effect: 'refuse', kind: 'never' }), line({ tool_use_id: 'ok' }), line({ time: old, effect: 'record' }),
      line({ kind: 'broken', rule: 'broken-approvals-file', effect: 'off' }),
    ].join(''))
    transcript(result('ok', once))
    await records.updateRecords()
    const week = records.numbersFor(7)
    expect(week.total).toMatchObject({ matched: 3, recorded: 1, blocked: 1, asked: 1, approved: 1, refused: 0 })
    expect(week.kinds.publish).toMatchObject({ matched: 2, asked: 1 })
    expect(records.numbersFor(30).total.matched).toBe(4)
    expect(records.latestRecords(2)).toHaveLength(2)
  })

  it('says a rule may ask too much only when nearly everything is approved', async () => {
    const { asksTooMuch } = await import('@/lib/approvals/types')
    const numbers = (approved: number, refused: number) => ({ matched: 0, recorded: 0, asked: 0, approved, refused, unanswered: 5, unknown: 0, blocked: 0 })
    expect(asksTooMuch(numbers(10, 0))).toBe(true)
    expect(asksTooMuch(numbers(18, 2))).toBe(true)
    expect(asksTooMuch(numbers(8, 2))).toBe(false)
    expect(asksTooMuch(numbers(9, 0))).toBe(false)
  })
})
