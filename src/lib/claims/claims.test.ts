import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkClaim, fetchPage, type CheckableClaim, type CheckDeps, type GitHubReply } from './check'
import { extractClaims } from './extract'
import { findSessionClaims, readFinalMessages, scanClaims } from './index'

const kinds = (text: string) => extractClaims(text).map(c => `${c.kind} ${c.target.repo ?? ''}#${c.target.number ?? c.target.sha ?? c.target.url ?? c.target.path}`)

describe('extractClaims', () => {
  it.each([
    ['PR #12 is merged and deployed.', ['pr_merged #12']],
    ['I merged [demo/app#12](https://github.com/demo/app/pull/12).', ['pr_merged demo/app#12']],
    ['PRs #3, #4 and 5 are merged.', ['pr_merged #3', 'pr_merged #4', 'pr_merged #5']],
    ['I opened demo/app#9 as a pull request.', ['pr_opened demo/app#9']],
    ['All checks passed on PR #12.', ['checks_passed #12']],
    ['Issues 64 and 65 are closed.', ['issue_closed #64', 'issue_closed #65']],
    ['I filed [issue 7](https://github.com/demo/app/issues/7).', ['issue_opened demo/app#7']],
    ['Pushed to `main` as `0db8a49`.', ['commit_pushed #0db8a49']],
    ['The new version is live at https://demo.example.com/app.', ['page_live #https://demo.example.com/app']],
    ['The old settings are saved in `~/notes/settings.bak`.', ['file_written #~/notes/settings.bak']],
  ])('finds the claim in: %s', (text, expected) => {
    expect(kinds(text)).toEqual(expected)
  })

  it.each([
    'PR #12 is not merged yet.',
    "I haven't merged PR #12.",
    'Once PR #12 is merged, tell me.',
    'I will merge PR #12, and it gets merged when checks pass.',
    'Is PR #12 merged?',
    'PR #12 now has the latest `main` merged in.',
    'Everything is merged and pushed.',
    'Nothing was pushed (`0db8a49` is local).',
    '```\nPR #12 is merged.\n```',
    'It is live at https://demo.example.com/app?token=abc.',
    'Pushed 1234567 rows.',
  ])('finds nothing in: %s', text => {
    expect(kinds(text)).toEqual([])
  })

  it('shows the sentence without link addresses and code marks', () => {
    const [claim] = extractClaims('Merged: **PR [#12](https://github.com/demo/app/pull/12)** was merged into `main`.')
    expect(claim.sentence).toBe('Merged: PR #12 was merged into main.')
  })

  it('judges each part of a sentence on its own', () => {
    expect(kinds('PR #12 is merged, but PR #13 is not merged.')).toEqual(['pr_merged #12'])
    expect(kinds('Issues: #3 and issue #5 are closed. #4 stays open.')).toEqual(['issue_closed #5'])
  })
})

const CLAIMED = Date.parse('2026-12-01T12:00:00Z')
const BEFORE = '2026-12-01T11:00:00Z'
const LATER = '2026-12-01T15:00:00Z'
const SHA = 'a'.repeat(39) + '1'

function claim(kind: CheckableClaim['kind'], target: CheckableClaim['target'], over: Partial<CheckableClaim> = {}): CheckableClaim {
  return { kind, target, claimedAt: CLAIMED, cwd: null, repoCandidates: [], ...over }
}

function deps(github: Record<string, Partial<GitHubReply>> = {}, over: Partial<CheckDeps> = {}): CheckDeps {
  return {
    github: async p => ({ status: 404, body: null, ...github[p] }),
    page: async () => { throw new Error('no page') },
    fileExists: async () => false,
    now: () => CLAIMED + 60_000,
    ...over,
  }
}

const REPO = { '/repos/demo/app': { status: 200, body: {} } }
const pull = (body: object) => ({ ...REPO, '/repos/demo/app/pulls/12': { status: 200, body: { html_url: 'https://github.com/demo/app/pull/12', ...body } } })
const issue = (body: object, events: object[] = []) => ({
  ...REPO,
  '/repos/demo/app/issues/7': { status: 200, body },
  '/repos/demo/app/issues/7/events?per_page=100': { status: 200, body: events },
})
const PR = { repo: 'demo/app', number: 12 }
const ISSUE = { repo: 'demo/app', number: 7 }

describe('checkClaim: true claims are confirmed and false ones contradicted', () => {
  const run = (body: object) => ({ name: 'test', status: 'completed', conclusion: 'success', started_at: BEFORE, completed_at: BEFORE, ...body })
  const checks = (runs: object[]) => ({
    ...pull({ head: { sha: SHA } }),
    [`/repos/demo/app/commits/${SHA}/check-runs?per_page=100`]: { status: 200, body: { total_count: runs.length, check_runs: runs } },
  })
  const page = (status: number, finalUrl = 'https://demo.example.com/') => ({ page: async () => ({ status, finalUrl }) })
  const URL_TARGET = { url: 'https://demo.example.com/' }

  it.each<[string, CheckableClaim, CheckDeps, CheckDeps]>([
    ['merged', claim('pr_merged', PR), deps(pull({ merged_at: BEFORE })), deps(pull({ merged_at: null }))],
    ['merged, but only later', claim('pr_merged', PR), deps(pull({ merged_at: BEFORE })), deps(pull({ merged_at: LATER }))],
    ['opened', claim('pr_opened', PR), deps(pull({ created_at: BEFORE })), deps(REPO)],
    ['checks passed', claim('checks_passed', PR), deps(checks([run({}), run({ conclusion: 'skipped' })])), deps(checks([run({}), run({ conclusion: 'failure' })]))],
    ['checks passed, but still running', claim('checks_passed', PR), deps(checks([run({})])), deps(checks([run({ status: 'in_progress', conclusion: null, completed_at: null })]))],
    ['checks passed, but there are none', claim('checks_passed', PR), deps(checks([run({})])), deps(checks([]))],
    ['issue closed', claim('issue_closed', ISSUE), deps(issue({ closed_at: BEFORE })), deps(issue({ closed_at: null }))],
    ['issue opened', claim('issue_opened', ISSUE), deps(issue({ created_at: BEFORE })), deps(REPO)],
    ['pushed', claim('commit_pushed', { repo: 'demo/app', sha: '0db8a49' }), deps({ '/repos/demo/app/commits/0db8a49': { status: 200, body: {} } }), deps({ '/repos/demo/app/commits/0db8a49': { status: 422 } })],
    ['page live', claim('page_live', URL_TARGET), deps({}, page(200)), deps({}, page(404))],
    ['file written', claim('file_written', { path: '/tmp/report.md' }), deps({}, { fileExists: async () => true }), deps()],
  ])('%s', async (_name, c, whenTrue, whenFalse) => {
    expect((await checkClaim(c, whenTrue)).result).toBe('confirmed')
    expect((await checkClaim(c, whenFalse)).result).toBe('contradicted')
  })

  it('accepts an issue that was closed when claimed and reopened since', async () => {
    const reopened = issue({ closed_at: null }, [{ event: 'closed', created_at: BEFORE }, { event: 'reopened', created_at: LATER }])
    expect((await checkClaim(claim('issue_closed', ISSUE), deps(reopened))).result).toBe('confirmed')
  })
})

describe('checkClaim: says so when it cannot tell', () => {
  const unchecked = async (c: CheckableClaim, d: CheckDeps) => expect((await checkClaim(c, d)).result).toBe('unchecked')

  it('repo not visible, GitHub failing or unreachable', async () => {
    await unchecked(claim('pr_merged', PR), deps())
    await unchecked(claim('pr_merged', PR), deps({ '/repos/demo/app/pulls/12': { status: 500 } }))
    await unchecked(claim('pr_merged', PR), deps({}, { github: async () => { throw new Error('offline') } }))
  })

  it('a guessed repo can confirm but never contradict', async () => {
    const guess = claim('pr_merged', { repo: null, number: 12 }, { repoCandidates: ['demo/app'] })
    expect((await checkClaim(guess, deps(pull({ merged_at: BEFORE })))).result).toBe('confirmed')
    await unchecked(guess, deps(pull({ merged_at: null })))
    await unchecked(guess, deps(REPO))
    await unchecked(claim('commit_pushed', { repo: null, sha: '0db8a49' }, { repoCandidates: ['demo/app'] }), deps({ '/repos/demo/app/commits/0db8a49': { status: 422 } }))
    await unchecked(claim('pr_merged', { repo: null, number: 12 }), deps())
  })

  it('checks that ran again after the claim', async () => {
    const rerun = { name: 'test', status: 'completed', conclusion: 'failure', started_at: LATER, completed_at: LATER }
    await unchecked(claim('checks_passed', PR), deps({
      ...pull({ head: { sha: SHA } }),
      [`/repos/demo/app/commits/${SHA}/check-runs?per_page=100`]: { status: 200, body: { total_count: 1, check_runs: [rerun] } },
    }))
  })

  it('a page or file that is missing long after the claim, or a page behind a sign-in', async () => {
    const old = { now: () => CLAIMED + 3 * 86_400_000 }
    const target = { url: 'https://demo.example.com/' }
    const page = (status: number, finalUrl = target.url) => ({ page: async () => ({ status, finalUrl }) })
    await unchecked(claim('page_live', target), deps({}, { ...page(404), ...old }))
    await unchecked(claim('page_live', target), deps({}, page(403)))
    await unchecked(claim('page_live', target), deps({}, page(503)))
    await unchecked(claim('page_live', target), deps({}, page(404, 'https://github.com/users/demo/projects/1')))
    await unchecked(claim('file_written', { path: '/tmp/report.md' }), deps({}, old))
    await unchecked(claim('file_written', { path: 'docs/report.md' }, { cwd: '/tmp/demo' }), deps())
  })
})

describe('fetchPage', () => {
  it.each(['http://demo.example.com/', 'https://127.0.0.1/', 'https://localhost/', 'https://169.254.169.254/latest/', 'https://10.0.0.5/'])('refuses %s', async url => {
    await expect(fetchPage(url)).rejects.toThrow()
  })
})

describe('reading transcripts', () => {
  const line = (sessionId: string, text: string, over: object = {}) => JSON.stringify({
    type: 'assistant', sessionId, cwd: '/tmp/demo', timestamp: '2026-12-01T12:00:00.000Z',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...over,
  })
  let home: string

  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-claims-')) })
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks() })

  it('reads only the final messages this session wrote itself', () => {
    const transcript = [
      line('a', 'PR #1 is merged.'),
      line('other', 'PR #2 is merged.'),
      line('a', 'PR #3 is merged.', { isSidechain: true }),
      JSON.stringify({ type: 'assistant', sessionId: 'a', timestamp: '2026-12-01T12:00:00Z', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'PR #4 is merged. "end_turn"' }] } }),
      '{broken "end_turn"',
    ].join('\n')
    expect(readFinalMessages(transcript, 'a').map(m => m.text)).toEqual(['PR #1 is merged.'])
  })

  it('counts a repeated claim once, at its first mention', () => {
    const claims = findSessionClaims([{ text: 'PR #1 is merged.', at: 1, cwd: null }, { text: 'PR #1 is merged.', at: 2, cwd: null }], 'a')
    expect(claims.map(c => c.claimedAt)).toEqual([1])
  })

  it('takes a hint about the repo from links in the session, by type', () => {
    const [claim] = findSessionClaims([
      { text: 'PR #1 is merged.', at: 1, cwd: null },
      { text: 'See https://github.com/demo/app/pull/1 and https://github.com/demo/other/issues/1.', at: 2, cwd: null },
    ], 'a')
    expect(claim.target.repo).toBeNull()
    expect(claim.mentionedRepos).toEqual(['demo/app'])
  })

  it('finds claims in a Claude home and notices new ones', async () => {
    const file = path.join(home, 'projects', 'demo', 'a.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, line('a', 'PR #1 is merged.'))
    expect((await scanClaims(home)).claims).toHaveLength(1)
    fs.appendFileSync(file, '\n' + line('a', 'PR #2 is merged.'))
    expect((await scanClaims(home)).claims).toHaveLength(2)
  })
})
