import { USAGE_PERIODS, type ClaudeUsageReport, type RunMode, type UsagePeriod } from '@/lib/claude-usage-report'
import { costColumns, rankedBars } from './charts.ts'
import { html, type Html } from './html.ts'
import type { ComputerState } from './layout.ts'
import { formatCount, formatDay, formatUsd, LOCALE, plural, TIME_ZONE } from './format.ts'

/** Rows shown in the model and project lists; the rest are added up as "Other". */
const MAX_ROWS = 8

export const LIST_PRICES = 'API list prices. A Claude subscription doesn\'t bill these amounts.'

export const PERIOD_NAMES: Record<UsagePeriod, string> = { 1: 'Today', 7: '7 days', 30: '30 days', 0: 'All time' }

const usd = (value: number) => formatUsd(LOCALE, value)
const count = (value: number) => formatCount(LOCALE, value)

/** Shortest first, all time last. */
const PERIOD_ORDER = [...USAGE_PERIODS].sort((a, b) => (a || Infinity) - (b || Infinity))

export const choices = (label: string, items: Array<{ href: string; name: string; current: boolean }>): Html => html`
  <nav class="choices" aria-label="${label}">
    <ul>${items.map(item => html`<li><a href="${item.href}"${item.current ? html` aria-current="true"` : ''}>${item.name}</a></li>`)}</ul>
  </nav>`

export const periodChoices = (path: string, days: number, extra = ''): Html => choices('Period',
  PERIOD_ORDER.map(period => ({ href: `${path}?days=${period}${extra}`, name: PERIOD_NAMES[period], current: period === days })))

const unpricedNote = (report: ClaudeUsageReport) => report.totals.unpricedTokens > 0
  ? html`<p class="alert">${count(report.totals.unpricedTokens)} tokens have no known price and are left out: ${report.byModel.filter(m => m.unpricedTokens > 0).map(m => `${m.model} (${count(m.unpricedTokens)})`).join(', ')}.</p>`
  : ''

function ranked(title: string, rows: Array<{ label: string; detail?: string; cost: number }>): Html {
  const rest = rows.slice(MAX_ROWS)
  const shown = rest.length === 0 ? rows : [
    ...rows.slice(0, MAX_ROWS),
    { label: `Other (${rest.length})`, cost: rest.reduce((sum, row) => sum + row.cost, 0) },
  ]
  return html`<section class="card"><h2>${title}</h2>${rankedBars(shown)}</section>`
}

export function costPage(report: ClaudeUsageReport): Html {
  const { totals } = report
  const tokens = totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  const tile = (label: string, value: string, detail?: string, lead = false) => html`
    <div class="tile${lead ? ' lead' : ''}"><dt>${label}</dt><dd>${value}</dd>${detail ? html`<dd class="detail">${detail}</dd>` : ''}</div>`

  return html`
    <p class="note">${LIST_PRICES}</p>
    ${periodChoices('/cost', report.days)}
    ${unpricedNote(report)}
    ${totals.responses === 0 ? html`<p>No usage in this period.</p>` : html`
      <dl class="tiles">
        ${tile('Total cost', usd(totals.cost), PERIOD_NAMES[report.days], true)}
        ${tile('Sub-agents', usd(totals.subagentCost), `${totals.cost > 0 ? Math.round((totals.subagentCost / totals.cost) * 100) : 0}% of total`)}
        ${tile('Responses', count(totals.responses))}
        ${tile('Tokens', count(tokens), `${count(totals.outputTokens)} output, ${count(totals.cacheReadTokens)} cache reads`)}
      </dl>
      ${report.byDay.length === 0 ? '' : html`<section class="card">
        <h2>Cost by day</h2>
        <p class="note">Days are in ${TIME_ZONE} time.</p>
        ${costColumns(report.byDay)}
        <details>
          <summary>Table of days</summary>
          <table>
            <thead><tr><th scope="col">Day</th><th scope="col" class="number">Cost</th></tr></thead>
            <tbody>${[...report.byDay].reverse().map(day => html`<tr><td>${formatDay(LOCALE, day.date)}</td><td class="number">${usd(day.cost)}</td></tr>`)}</tbody>
          </table>
        </details>
      </section>`}
      <div class="pair">
        ${ranked('Cost by model', report.byModel.map(m => ({ label: m.model, detail: m.unpricedTokens > 0 ? 'No known price' : undefined, cost: m.cost })))}
        ${ranked('Cost by project', report.byProject.map(p => ({ label: p.project || 'No project', detail: plural(p.sessions, 'session'), cost: p.cost })))}
      </div>
    `}
  `
}

export function skillsPage(report: ClaudeUsageReport, computers: ComputerState[]): Html {
  const names = new Map(computers.map(computer => [computer.id, computer.name]))
  // With one computer, its part would only repeat the skill's amount.
  const parts = (split: ClaudeUsageReport['bySkill'][number]['split']) => computers.length > 1
    ? split?.map(part => ({ label: names.get(part.key) ?? 'Unknown computer', cost: part.cost }))
    : undefined
  const share = (value: number) => (value > 0 && value < 0.01 ? '<1%' : `${Math.round(value * 100)}%`)
  const runs = (mode: RunMode, name: string) => ({ href: `/skills?days=${report.days}&runs=${mode}`, name, current: report.runs === mode })
  return html`
    <p class="note">${LIST_PRICES}</p>
    ${periodChoices('/skills', report.days, `&runs=${report.runs}`)}
    ${choices('How scheduled runs count', [runs('whole', 'Whole scheduled runs'), runs('label', 'Skill label only')])}
    ${unpricedNote(report)}
    ${report.totals.responses === 0 ? html`<p>No usage in this period.</p>` : html`
      <section class="card">
        <h2>Cost per skill</h2>
        <p class="total">${usd(report.totals.cost)}</p>
        ${rankedBars(report.bySkill.map(skill => ({
          label: skill.skill ?? 'No skill',
          detail: [
            share(skill.share),
            plural(skill.responses, 'response'),
            skill.lastUsed ? `last used ${formatDay(LOCALE, localDay(skill.lastUsed))}` : null,
          ].filter(Boolean).join(' · '),
          cost: skill.cost,
          parts: parts(skill.split),
        })))}
      </section>
      <ul class="note">
        <li>The response in which Claude decides to use a skill counts as "No skill", except in scheduled runs.</li>
        <li>A skill used late in a long conversation looks dearer, because each response re-reads the conversation.</li>
        ${computers.length > 1 ? html`<li>A response that two computers report counts once, for the one that sent it first.</li>` : ''}
        <li>Renamed skills joined on a computer's own dashboard are counted apart here.</li>
      </ul>
    `}
  `
}

/** `YYYY-MM-DD` of an ISO time, in the server's zone. */
function localDay(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
}
