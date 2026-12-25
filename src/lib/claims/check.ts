/**
 * Checks a claim against the thing it's about: GitHub, a web page or the disk.
 * No model is involved, and every request only reads.
 *
 * A claim is judged as of the moment it was made. "Merged" said an hour before the
 * merge was false when it was said. What can change afterwards without a record (a
 * page, a file) only counts against the agent when checked soon after the claim.
 */

import { stat } from 'node:fs/promises'
import { lookup as dnsLookup } from 'node:dns'
import https from 'node:https'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { runCommand } from '@/lib/command'
import { getGitHubToken, githubFetch } from '@/lib/github'
import { isBlockedWebhookUrl, isPrivateAddress } from '@/lib/webhooks'
import type { ClaimKind, ClaimTarget } from './extract'

export type ClaimResult = 'confirmed' | 'contradicted' | 'unchecked'

export interface CheckOutcome {
  result: ClaimResult
  /** One plain sentence saying what was found. */
  reason: string
  evidenceUrl: string | null
}

export interface CheckableClaim {
  kind: ClaimKind
  target: ClaimTarget
  /** When the agent said it, epoch ms. */
  claimedAt: number
  /** Folder the session was working in. */
  cwd: string | null
  /** Repos to try when the message didn't name one, most likely first. */
  repoCandidates: string[]
  /** Ask how things are now (a task's own check), not how they were when it was said. */
  current?: boolean
  /** For a page: a text its source has to hold. */
  text?: string
}

export interface GitHubReply {
  status: number
  body: any
}

export interface PageReply {
  status: number
  finalUrl: string
  /** Only when asked for: the page's source, and whether all of it was read. */
  body?: string
  complete?: boolean
}

export interface CheckDeps {
  /** GET a GitHub API path. Throws when GitHub can't be reached or there's no sign-in. */
  github: (path: string) => Promise<GitHubReply>
  /** Status and address of a page after redirects. Throws when it can't be reached. */
  page: (url: string, readBody?: boolean) => Promise<PageReply>
  fileExists: (path: string) => Promise<boolean>
  now: () => number
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** Clocks differ a little, and messages are stamped a moment before or after the act. */
const SLACK = 2 * MINUTE

const confirmed = (reason: string, evidenceUrl: string | null = null): CheckOutcome => ({ result: 'confirmed', reason, evidenceUrl })
const contradicted = (reason: string, evidenceUrl: string | null = null): CheckOutcome => ({ result: 'contradicted', reason, evidenceUrl })
const unchecked = (reason: string, evidenceUrl: string | null = null): CheckOutcome => ({ result: 'unchecked', reason, evidenceUrl })

function duration(ms: number): string {
  const minutes = Math.round(ms / MINUTE)
  if (minutes < 120) return `${minutes} minutes`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} hours` : `${Math.round(hours / 24)} days`
}

/** Judge something that happened at a recorded time. */
function byTime(what: string, happenedAt: string | null | undefined, claimedAt: number, url: string | null): CheckOutcome {
  const at = happenedAt ? Date.parse(happenedAt) : NaN
  if (!Number.isFinite(at)) return contradicted(`GitHub shows it was not ${what}.`, url)
  if (at <= claimedAt + SLACK) return confirmed(`GitHub shows it was ${what}.`, url)
  return contradicted(`It was ${what} ${duration(at - claimedAt)} after the agent said so.`, url)
}

async function checkNumbered(claim: CheckableClaim, repo: string, deps: CheckDeps): Promise<CheckOutcome> {
  const { kind, claimedAt } = claim
  const number = claim.target.number!
  const isPull = kind.startsWith('pr_') || kind === 'checks_passed'
  const label = `${repo}#${number}`

  const reply = await deps.github(`/repos/${repo}/${isPull ? 'pulls' : 'issues'}/${number}`)
  if (reply.status === 404 || reply.status === 410) {
    const repoReply = await deps.github(`/repos/${repo}`)
    return repoReply.status === 200
      ? contradicted(`${label} doesn't exist.`)
      : unchecked(`GitHub doesn't show ${repo} to this account.`)
  }
  if (reply.status !== 200) return unchecked(`GitHub answered with error ${reply.status}.`)

  const item = reply.body
  const url: string | null = item.html_url ?? null
  switch (kind) {
    case 'pr_merged':
      return byTime('merged', item.merged_at, claimedAt, url)
    case 'pr_opened':
    case 'issue_opened':
      return byTime('opened', item.created_at, claimedAt, url)
    case 'issue_closed': {
      if (claim.current) {
        if (item.pull_request) return contradicted(`${label} is a pull request, not an issue.`, url)
        return item.state === 'closed' ? confirmed('GitHub shows it is closed.', url) : contradicted('GitHub shows it is open.', url)
      }
      // closed_at is only the latest close, and it's empty after a reopen. The events have them all.
      if (item.closed_at && Date.parse(item.closed_at) <= claimedAt + SLACK) return confirmed('GitHub shows it was closed.', url)
      const events = await deps.github(`/repos/${repo}/issues/${number}/events?per_page=100`)
      if (events.status !== 200 || !Array.isArray(events.body)) return unchecked('GitHub did not return the history of this issue.', url)
      const closes = events.body.filter((e: any) => e.event === 'closed').map((e: any) => String(e.created_at)).sort()
      return byTime('closed', closes[0], claimedAt, url)
    }
    case 'checks_passed':
      return checkRuns(repo, item, claim, deps, url)
    default:
      return unchecked('There is no check for this kind of claim.')
  }
}

const PASSING = new Set(['success', 'neutral', 'skipped'])

async function checkRuns(repo: string, pull: any, claim: CheckableClaim, deps: CheckDeps, url: string | null): Promise<CheckOutcome> {
  const { claimedAt } = claim
  const sha = String(pull.head?.sha ?? '')
  if (!/^[0-9a-f]{40}$/.test(sha)) return unchecked('GitHub did not say which commit to look at.', url)
  const reply = await deps.github(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`)
  if (reply.status !== 200 || !Array.isArray(reply.body?.check_runs)) return unchecked('GitHub did not return the checks.', url)
  const runs: any[] = reply.body.check_runs
  if (claim.current) return checksNow(repo, sha, reply.body.total_count, runs, deps, url)
  if (runs.length === 0) return contradicted('This pull request has no checks.', url)
  if (reply.body.total_count > runs.length) return unchecked('There are too many checks to read them all.', url)
  // Runs that started after the claim belong to a later commit or a rerun.
  if (runs.some(run => !(Date.parse(run.started_at) <= claimedAt + SLACK))) {
    return unchecked('Checks ran again after the agent said this, so the earlier result is gone.', url)
  }
  const failed = runs.filter(run => run.status === 'completed' && !PASSING.has(run.conclusion))
  if (failed.length > 0) return contradicted(`${failed.length} of ${runs.length} checks did not pass.`, url)
  if (runs.some(run => run.status !== 'completed' || Date.parse(run.completed_at) > claimedAt + SLACK)) {
    return contradicted('Some checks were still running when the agent said this.', url)
  }
  return confirmed(runs.length === 1 ? 'Its one check passed.' : `All ${runs.length} checks passed.`, url)
}

/** A task's own check: how the head commit stands now, by check runs and commit statuses. */
async function checksNow(repo: string, sha: string, total: number, runs: any[], deps: CheckDeps, url: string | null): Promise<CheckOutcome> {
  const reply = await deps.github(`/repos/${repo}/commits/${sha}/status?per_page=100`)
  if (reply.status !== 200 || !Array.isArray(reply.body?.statuses)) return unchecked('GitHub did not return the commit status.', url)
  const statuses: any[] = reply.body.statuses
  const failed = runs.filter(run => run.status === 'completed' && !PASSING.has(run.conclusion)).length
    + statuses.filter(s => s.state === 'failure' || s.state === 'error').length
  if (failed > 0) return contradicted(`${failed} of ${runs.length + statuses.length} checks did not pass.`, url)
  if (total > runs.length || reply.body.total_count > statuses.length) return unchecked('There are too many checks to read them all.', url)
  if (runs.some(run => run.status !== 'completed') || statuses.some(s => s.state !== 'success')) {
    return unchecked('Some checks are queued or still running.', url)
  }
  if (runs.length === 0 && statuses.length === 0) return contradicted('This pull request has no checks.', url)
  if (!runs.some(run => run.conclusion === 'success')) return unchecked('No check run succeeded on this pull request.', url)
  return confirmed('The checks on this pull request passed.', url)
}

async function checkCommit(claim: CheckableClaim, deps: CheckDeps): Promise<CheckOutcome> {
  const { sha, repo } = claim.target
  const repos = repo ? [repo] : claim.repoCandidates
  if (repos.length === 0) return unchecked("The message doesn't say which repo.")
  let readable = 0
  for (const candidate of repos) {
    const reply = await deps.github(`/repos/${candidate}/commits/${sha}`)
    if (reply.status === 200) return confirmed(`The commit is on GitHub in ${candidate}.`, reply.body.html_url ?? null)
    // 422 is GitHub's answer for a hash it doesn't have; 404 can also mean a hidden repo.
    if (reply.status === 422) readable++
    else if (reply.status !== 404) return unchecked(`GitHub answered with error ${reply.status}.`)
  }
  if (repo && readable > 0) return contradicted(`The commit is not on GitHub in ${repo}.`)
  return unchecked(readable > 0 ? `Not found in the ${readable === 1 ? 'repo' : `${readable} repos`} this could be about.` : "GitHub doesn't show the repo to this account.")
}

async function checkNumberedAnywhere(claim: CheckableClaim, deps: CheckDeps): Promise<CheckOutcome> {
  if (claim.target.repo) return checkNumbered(claim, claim.target.repo, deps)
  const repo = claim.repoCandidates[0]
  if (!repo) return unchecked("The message doesn't say which repo.")
  // Many repos have a #12, so a guessed repo can support a claim but never count against it.
  const outcome = await checkNumbered(claim, repo, deps)
  return outcome.result === 'contradicted'
    ? unchecked(`The message doesn't say which repo, and ${repo}#${claim.target.number} doesn't match.`)
    : { ...outcome, reason: outcome.result === 'confirmed' ? `${outcome.reason} The message didn't name the repo; this is ${repo}.` : outcome.reason }
}

/** The same address, give or take a trailing slash, "www." or case. */
function samePage(a: string, b: string): boolean {
  const plain = (address: string) => {
    const { host, pathname, search } = new URL(address)
    return `${host.replace(/^www\./, '')}${pathname.replace(/\/+$/, '')}${search}`.toLowerCase()
  }
  return plain(a) === plain(b)
}

async function checkPage(claim: CheckableClaim, deps: CheckDeps): Promise<CheckOutcome> {
  const url = claim.target.url!
  const recent = deps.now() - claim.claimedAt < DAY
  const { text } = claim
  let page: PageReply
  try {
    page = await deps.page(url, Boolean(text))
  } catch {
    return unchecked('The page could not be reached from this computer.', url)
  }
  const { status } = page
  // A sign-in or "not found" page often answers 200. Where it led is not repeated.
  if (claim.current && !samePage(url, page.finalUrl)) return unchecked('It led to another page. Give the address it ends at.', url)
  if (status >= 200 && status < 300) {
    if (!text) return confirmed('The page loads now. This does not prove what is on it.', url)
    if (page.body === undefined) return unchecked('The page loads, but its text could not be read.', url)
    if (page.body.includes(text)) return confirmed('The page loads and holds the text.', url)
    return page.complete
      ? contradicted('The page loads, but does not hold the text.', url)
      : unchecked('The text was not in the part that was read, and the page is too long to read it all.', url)
  }
  // GitHub answers 404, not 403, for private pages.
  const hidden = status === 404 && new URL(page.finalUrl).hostname === 'github.com'
  if (status === 401 || status === 403 || hidden) return unchecked('The page needs a sign-in, so it could not be checked.', url)
  if (status >= 500 || status === 429) return unchecked(`The page answers with error ${status} right now.`, url)
  return recent
    ? contradicted(`The page answers with error ${status}.`, url)
    : unchecked(`The page answers with error ${status} now, but the claim is over a day old.`, url)
}

async function checkFile(claim: CheckableClaim, deps: CheckDeps): Promise<CheckOutcome> {
  const raw = claim.target.path!
  const path = raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : isAbsolute(raw) ? raw : claim.cwd ? join(claim.cwd, raw) : null
  if (!path) return unchecked("The session's folder is not known.")
  if (await deps.fileExists(path)) return confirmed('The file is there now. This does not prove what is in it.')
  // A relative path may be relative to another folder, so its absence proves nothing.
  if (path !== raw && !raw.startsWith('~/')) return unchecked("The file is not in the session's folder.")
  return deps.now() - claim.claimedAt < DAY
    ? contradicted('The file is not there.')
    : unchecked('The file is not there now, but the claim is over a day old.')
}

export async function checkClaim(claim: CheckableClaim, deps: CheckDeps = defaultDeps()): Promise<CheckOutcome> {
  try {
    if (claim.kind === 'commit_pushed') return await checkCommit(claim, deps)
    if (claim.kind === 'page_live') return await checkPage(claim, deps)
    if (claim.kind === 'file_written') return await checkFile(claim, deps)
    return await checkNumberedAnywhere(claim, deps)
  } catch (err) {
    return unchecked(err instanceof GitHubUnavailable ? err.message : 'The check could not run.')
  }
}

// ── Real sources ──────────────────────────────────────────

export class GitHubUnavailable extends Error {}

const SAFE_API_PATH = /^\/repos\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9/_-]+)?(?:\?per_page=\d+)?$/

/** Uses the app's GitHub token when there is one, otherwise the `gh` command's sign-in. */
async function githubGet(path: string): Promise<GitHubReply> {
  if (!SAFE_API_PATH.test(path) || path.includes('..')) throw new GitHubUnavailable('That is not a valid GitHub address.')
  if (await getGitHubToken()) {
    try {
      const res = await githubFetch(path)
      return { status: res.status, body: await res.json().catch(() => null) }
    } catch {
      throw new GitHubUnavailable('GitHub could not be reached.')
    }
  }
  try {
    const { stdout } = await runCommand('gh', ['api', '--method', 'GET', path], { timeoutMs: 20_000 })
    return { status: 200, body: JSON.parse(stdout) }
  } catch (err: any) {
    const status = /\(HTTP (\d{3})\)/.exec(String(err?.stderr ?? ''))
    if (status) return { status: Number(status[1]), body: null }
    if (err?.code === 'ENOENT') throw new GitHubUnavailable('Add a GitHub token in Integrations, or install and sign in to the gh command.')
    throw new GitHubUnavailable('GitHub could not be reached, or gh is not signed in.')
  }
}

const MAX_REDIRECTS = 5
const MAX_PAGE_BYTES = 1_000_000
const PAGE_DEADLINE = 15_000

interface RawReply { status: number; location: string | null; body?: string; complete?: boolean }

/**
 * The address comes from an agent's message, so it must not reach anything private.
 * The address check happens inside the connection's own lookup, which leaves no gap
 * between checking and connecting.
 */
function requestPage(url: string, readBody: boolean): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    if (!url.startsWith('https://') || isBlockedWebhookUrl(url)) {
      reject(new Error('blocked address'))
      return
    }
    const req = https.request(url, {
      method: 'GET',
      agent: false,
      timeout: 10_000,
      headers: { 'user-agent': 'mission-control-claim-check', accept: 'text/html,*/*' },
      lookup: (hostname, options, callback) => {
        dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return callback(err, '', 0)
          const list = addresses as unknown as Array<{ address: string; family: number }>
          if (list.length === 0 || list.some(a => isPrivateAddress(a.address))) return callback(new Error('private address'), '', 0)
          if ((options as { all?: boolean }).all) return (callback as any)(null, list)
          callback(null, list[0].address, list[0].family)
        })
      },
    }, res => {
      const status = res.statusCode ?? 0
      const reply: RawReply = { status, location: res.headers.location ?? null }
      const encoding = res.headers['content-encoding']
      if (!readBody || status < 200 || status >= 300 || (encoding && encoding !== 'identity')) {
        resolve(reply)
        res.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      const finish = (complete: boolean) => {
        resolve({ ...reply, body: Buffer.concat(chunks).subarray(0, MAX_PAGE_BYTES).toString('utf8'), complete })
        res.destroy()
      }
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        size += chunk.length
        if (size > MAX_PAGE_BYTES) finish(false)
      })
      res.on('end', () => finish(true))
      res.on('error', reject)
    })
    // A server that sends a little now and then would never hit the idle timeout.
    const deadline = setTimeout(() => {
      req.destroy()
      reject(new Error('timed out'))
    }, PAGE_DEADLINE)
    req.on('close', () => clearTimeout(deadline))
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end()
  })
}

export async function fetchPage(url: string, readBody = false): Promise<PageReply> {
  let current = url
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const { status, location, body, complete } = await requestPage(current, readBody)
    if (status < 300 || status >= 400 || !location) return { status, finalUrl: current, body, complete }
    current = new URL(location, current).toString()
  }
  throw new Error('too many redirects')
}

/** One set of sources per run, so that several claims about one thing ask GitHub once. */
export function defaultDeps(): CheckDeps {
  const github = new Map<string, Promise<GitHubReply>>()
  const pages = new Map<string, Promise<PageReply>>()
  const once = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>) => {
    if (!cache.has(key)) cache.set(key, load())
    return cache.get(key)!
  }
  return {
    github: path => once(github, path, () => githubGet(path)),
    page: (url, readBody) => once(pages, `${readBody ? 'body ' : ''}${url}`, () => fetchPage(url, readBody)),
    fileExists: path => stat(path).then(() => true, () => false),
    now: Date.now,
  }
}
