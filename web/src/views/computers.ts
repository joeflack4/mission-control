import { calculateClaudeUsageCost } from '@/lib/token-pricing'
import { collectorKey } from '../collector.ts'
import type { Content } from '../store.ts'
import { countClaims } from './claims.ts'
import { LIST_PRICES } from './cost.ts'
import { html, type Html } from './html.ts'
import { formatUsd, LOCALE } from './format.ts'
import { freshness, stateBadge, type ComputerState } from './layout.ts'

export interface Totals {
  sessions: number
  /** USD at API list prices. Leaves out responses counted in `unpricedTokens`. */
  cost: number
  unpricedTokens: number
  claimsConfirmed: number
  claimsTotal: number
}

/** The same figures the main app's own receiving copy shows. */
export function computerTotals(content: Content, ids: number[]): { each: Map<number, Totals>; total: Totals } {
  const none = (): Totals => ({ sessions: 0, cost: 0, unpricedTokens: 0, claimsConfirmed: 0, claimsTotal: 0 })
  const each = new Map(ids.map(id => [id, none()]))
  for (const { computerId, model, at, usage } of content.responses.values()) {
    const totals = each.get(computerId)
    if (!totals) continue
    const cost = calculateClaudeUsageCost(model ?? '', usage, at)
    if (cost === null) totals.unpricedTokens += usage.input + usage.cacheRead + usage.cacheWrite + usage.output
    else totals.cost += cost
  }
  for (const { computerId } of content.sessions.values()) {
    const totals = each.get(computerId)
    if (totals) totals.sessions++
  }
  const claims = [...content.claims.values()]
  for (const [id, totals] of each) {
    const counts = countClaims(claims.filter(claim => claim.computerId === id))
    totals.claimsTotal = counts.total
    totals.claimsConfirmed = counts.confirmed
  }
  const total = none()
  for (const totals of each.values()) {
    for (const key of Object.keys(total) as Array<keyof Totals>) total[key] += totals[key]
  }
  return { each, total }
}

export interface ComputersView {
  computers: Array<ComputerState & { items: number; bytes: number }>
  /** Null until another page has loaded the content. */
  totals: { each: Map<number, Totals>; total: Totals } | null
  maxRows: number
  maxBytes: number
  /** This app's own address, to type into the computer's dashboard. */
  address: string
  newKey?: { name: string; key: string }
  /** The change waiting for a second press. */
  confirm?: { action: 'new_key' | 'cancel'; id: number }
  error?: string
}

const figures = (totals: Totals) => html`
  <dl class="figures">
    <div><dt>Sessions</dt><dd>${totals.sessions.toLocaleString(LOCALE)}</dd></div>
    <div><dt>Cost</dt><dd>${formatUsd(LOCALE, totals.cost)}</dd></div>
    <div><dt>Claims confirmed</dt><dd>${totals.claimsConfirmed} of ${totals.claimsTotal}</dd></div>
  </dl>
  ${totals.unpricedTokens > 0 ? html`<p class="alert">${totals.unpricedTokens.toLocaleString(LOCALE)} tokens have no known price and are left out.</p>` : ''}`

export function computersPage(view: ComputersView): Html {
  const post = (action: string, id: number, label: string, tone = 'quiet') => html`
    <form method="post" action="/computers">
      <input type="hidden" name="action" value="${action}">
      <input type="hidden" name="id" value="${id}">
      <button class="${tone}">${label}</button>
    </form>`

  const actions = (computer: ComputerState) => {
    if (view.confirm?.id === computer.id) {
      const cancel = view.confirm.action === 'cancel'
      return html`<div class="confirm" id="confirm">
        <p>${cancel
          ? 'This computer will no longer be able to send. Cancel its key?'
          : 'The old key stops working, and this computer can\'t send until you give it the new one. Make a new key?'}</p>
        ${post(view.confirm.action, computer.id, cancel ? 'Yes, cancel it' : 'Yes, make a new key', 'danger')}
        <a href="/computers">Keep it as it is</a>
      </div>`
    }
    return html`<p class="actions">
      <a class="button quiet" href="/computers?confirm=new_key&id=${computer.id}#confirm">New key</a>
      ${computer.cancelled ? '' : html`<a class="button quiet" href="/computers?confirm=cancel&id=${computer.id}#confirm">Cancel key</a>`}
    </p>`
  }

  return html`
    <p class="note">A computer is live when it synced in the last 35 minutes. ${LIST_PRICES}</p>
    ${view.error ? html`<p class="alert" role="alert">${view.error}</p>` : ''}
    ${view.newKey ? html`
      <section class="card highlight">
        <h2>Key for ${view.newKey.name}</h2>
        <p>Copy it now. It is shown only once.</p>
        <label for="key">Key</label>
        <textarea id="key" class="mono" rows="2" readonly autofocus spellcheck="false">${view.newKey.key}</textarea>
        <p>On that computer, open its own dashboard, then Computers. Under "Send from this computer", enter
          <span class="mono">${view.address}</span> as the address and this key, and save.</p>
        <details>
          <summary>No dashboard there, only the skill-costs collector?</summary>
          <label for="collector-key">Key for the collector</label>
          <textarea id="collector-key" class="mono" rows="2" readonly spellcheck="false">${collectorKey(view.newKey.key)}</textarea>
          <p>On that computer, run <span class="mono">skill_costs.py setup --url ${view.address}</span> and paste this key.
            It sends costs and skills only.</p>
        </details>
      </section>` : ''}
    ${view.computers.length > 1 && view.totals ? html`<section class="card"><h2>All computers</h2>${figures(view.totals.total)}</section>` : ''}
    <ul class="cards">${view.computers.map(computer => html`
      <li class="card">
        <h2>${computer.name}</h2>
        <p class="badges">${stateBadge(computer)}</p>
        <p class="note">${freshness(computer)}. ${computer.items.toLocaleString(LOCALE)} of ${view.maxRows.toLocaleString(LOCALE)} rows stored.</p>
        ${computer.items >= view.maxRows || computer.bytes >= view.maxBytes ? html`<p class="alert">Storage is full. New items from this computer are refused.</p>` : ''}
        ${view.totals ? figures(view.totals.each.get(computer.id)!) : html`<p class="note"><a href="/">Open Now</a> to load sessions and cost.</p>`}
        ${actions(computer)}
      </li>`)}
    </ul>
    <section class="card">
      <h2>Add a computer</h2>
      <form method="post" action="/computers" class="add">
        <input type="hidden" name="action" value="add">
        <label for="name">Computer name</label>
        <input id="name" name="name" maxlength="60" required autocomplete="off">
        <button>Add computer</button>
      </form>
    </section>
    <section class="card">
      <h2>What a computer sends</h2>
      <p>Session IDs and titles, project folder names, models, times, token counts, skill and task names, and claim results with their GitHub links.</p>
      <p class="note">Never prompts, replies, commands, file contents, full paths or passwords. A title can still hold private details.</p>
      <p class="note">From the skill-costs collector, only session and response IDs, models, times, token counts and skill and task names are kept.</p>
    </section>
  `
}
