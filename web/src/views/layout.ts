import { html, type Html, type Value } from './html.ts'
import { dateTime } from './format.ts'

/** A computer is live when it synced this recently: twice the sync interval, and a bit. */
export const LIVE_MS = 35 * 60 * 1000

export interface ComputerState {
  id: number
  name: string
  cancelled: boolean
  lastSync: number | null
  live: boolean
}

export const PAGES = [
  ['/', 'Now'],
  ['/projects', 'Projects'],
  ['/cost', 'Cost'],
  ['/skills', 'Skills'],
  ['/claims', 'Claims'],
  ['/computers', 'Computers'],
] as const

/** In words, with a symbol, so that colour is never the only sign. */
export function stateBadge(computer: ComputerState): Html {
  if (computer.cancelled) return html`<span class="badge bad">✕ Key cancelled</span>`
  if (computer.lastSync === null) return html`<span class="badge">○ Nothing received yet</span>`
  return computer.live
    ? html`<span class="badge good">● Live</span>`
    : html`<span class="badge warn">○ Not live</span>`
}

/** "live", or "as of" when it last sent something. */
export function freshness(computer: ComputerState): string {
  if (computer.lastSync === null) return computer.cancelled ? 'key cancelled' : 'nothing received yet'
  if (computer.live) return `live, last sync ${dateTime(computer.lastSync)}`
  return `as of ${dateTime(computer.lastSync)}${computer.cancelled ? ', key cancelled' : ''}`
}

const freshnessList = (computers: ComputerState[]): Html => computers.length === 0
  ? html`<p class="note">No computers yet. <a href="/computers">Add one</a>.</p>`
  : html`<ul class="freshness" aria-label="How current each computer's data is">
      ${computers.map(computer => html`<li class="${computer.live ? 'live' : 'stale'}">
        <span aria-hidden="true">${computer.live ? '●' : '○'}</span>
        <span><strong>${computer.name}</strong>: ${freshness(computer)}</span>
      </li>`)}
    </ul>`

const document = (title: string, body: Value): string => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark light">
<title>${title} · Mission Control Center</title>
<link rel="stylesheet" href="/static/app.css">
<link rel="icon" href="data:,">
</head>
<body>
${body}
</body>
</html>
`.text

export function page(path: string, title: string, computers: ComputerState[], content: Value): string {
  return document(title, html`
<a class="skip" href="#main">Skip to content</a>
<header>
  <p class="brand">Mission Control Center</p>
  <form method="post" action="/logout"><button class="quiet">Sign out</button></form>
</header>
<nav aria-label="Pages">
  <ul>${PAGES.map(([href, name]) => html`<li><a href="${href}"${href === path ? html` aria-current="page"` : ''}>${name}</a></li>`)}</ul>
</nav>
<main id="main" tabindex="-1">
  <h1>${title}</h1>
  ${freshnessList(computers)}
  ${content}
</main>`)
}

export function loginPage(message?: string): string {
  return document('Sign in', html`
<main class="signin">
  <h1>Mission Control Center</h1>
  <form method="post" action="/login">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button>Sign in</button>
  </form>
  ${message ? html`<p class="alert" role="alert">${message}</p>` : ''}
</main>`)
}

export const errorPage = (title: string, message: string): string => document(title, html`
<main class="signin">
  <h1>${title}</h1>
  <p>${message}</p>
  <p><a href="/">Back to the start</a></p>
</main>`)
