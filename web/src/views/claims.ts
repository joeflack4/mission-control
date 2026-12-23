import type { Claim, Session } from '../store.ts'
import { isGitHubLink } from '@/lib/sync/schema'
import { choices } from './cost.ts'
import { html, type Html } from './html.ts'
import { dateTime, plural } from './format.ts'
import type { ComputerState } from './layout.ts'

export const CLAIM_PERIODS = [1, 7, 30, 0] as const
const MAX_LISTED = 200

type Outcome = 'contradicted' | 'waiting' | 'unchecked' | 'confirmed'

/** What needs a look comes first. */
const OUTCOMES: Outcome[] = ['contradicted', 'waiting', 'unchecked', 'confirmed']

const BADGES: Record<Outcome, { symbol: string; name: string; tone: string }> = {
  contradicted: { symbol: '✕', name: 'Contradicted', tone: 'bad' },
  waiting: { symbol: '○', name: 'Not checked', tone: '' },
  unchecked: { symbol: '?', name: "Couldn't check", tone: 'warn' },
  confirmed: { symbol: '✓', name: 'Confirmed', tone: 'good' },
}

/** The agent's sentence isn't sent, so a claim is described by its kind. */
const KINDS: Record<Claim['kind'], string> = {
  pr_merged: 'Said a pull request was merged',
  pr_opened: 'Said it opened a pull request',
  checks_passed: 'Said checks passed',
  issue_closed: 'Said an issue was closed',
  issue_opened: 'Said it opened an issue',
  commit_pushed: 'Said it pushed a commit',
  page_live: 'Said a page is live',
  file_written: 'Said it wrote a file',
}

const outcomeOf = (claim: Claim): Outcome => claim.result ?? 'waiting'

export interface ClaimCounts {
  total: number
  confirmed: number
  contradicted: number
  unchecked: number
  waiting: number
  dismissed: number
}

/** Counted as the main app counts them: ones marked "Not a claim" are left out. */
export function countClaims(claims: Claim[]): ClaimCounts {
  const counts: ClaimCounts = { total: 0, confirmed: 0, contradicted: 0, unchecked: 0, waiting: 0, dismissed: 0 }
  for (const claim of claims) {
    if (claim.dismissed) counts.dismissed++
    else {
      counts.total++
      counts[outcomeOf(claim)]++
    }
  }
  return counts
}

export function claimsPage(
  all: Claim[], sessions: Map<string, Session>, computers: ComputerState[], days: number, now: number,
): Html {
  const since = days === 0 ? 0 : now - days * 86_400_000
  const inPeriod = all.filter(claim => claim.claimedAt >= since)
  const counts = countClaims(inPeriod)
  const listed = inPeriod
    .filter(claim => !claim.dismissed)
    .sort((a, b) => OUTCOMES.indexOf(outcomeOf(a)) - OUTCOMES.indexOf(outcomeOf(b)) || b.claimedAt - a.claimedAt)
  const names = new Map(computers.map(computer => [computer.id, computer.name]))

  const item = (claim: Claim) => {
    const badge = BADGES[outcomeOf(claim)]
    // A claim is only joined to a session of the computer that sent both.
    const session = sessions.get(claim.sessionId)
    const own = session?.computerId === claim.computerId ? session : undefined
    return html`<li class="card">
      <p class="badges"><span class="badge ${badge.tone}">${badge.symbol} ${badge.name}</span></p>
      <h2 class="claim">${KINDS[claim.kind]}</h2>
      ${claim.reason ? html`<p>${claim.reason}</p>` : ''}
      <p class="note">${[own?.title, own?.project, names.get(claim.computerId), `Said ${dateTime(claim.claimedAt)}`].filter(Boolean).join(' · ')}</p>
      ${claim.evidenceUrl && isGitHubLink(claim.evidenceUrl)
        ? html`<p><a href="${claim.evidenceUrl}" target="_blank" rel="noopener noreferrer">See evidence</a></p>`
        : ''}
    </li>`
  }

  return html`
    <p class="note">Your agent says it is done. Is it? Each computer checks its own agents' claims.</p>
    ${choices('Period', CLAIM_PERIODS.map(period => ({
      href: `/claims?days=${period}`,
      name: period === 0 ? 'All' : plural(period, 'day'),
      current: period === days,
    })))}
    <section class="card" aria-label="Score">
      ${counts.total === 0 ? html`<p>No claims found in this period.</p>` : html`
        <p class="total">${counts.confirmed} of ${plural(counts.total, 'claim')} confirmed</p>
        <ul class="counts">
          <li>${counts.contradicted} contradicted</li>
          <li>${counts.unchecked} couldn't check</li>
          <li>${counts.waiting} not checked yet</li>
        </ul>`}
      ${counts.dismissed > 0 ? html`<p class="note">${counts.dismissed} marked "Not a claim" on the computer, not counted.</p>` : ''}
    </section>
    <p class="note">Finds statements about pull requests, issues, commits, checks, pages and files. It misses claims worded in other ways. The agent's sentence is not sent here.</p>
    ${listed.length ? html`<ul class="cards">${listed.slice(0, MAX_LISTED).map(item)}</ul>` : ''}
    ${listed.length > MAX_LISTED ? html`<p class="note">${listed.length - MAX_LISTED} more not shown.</p>` : ''}
  `
}
