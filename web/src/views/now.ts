import type { Session } from '../store.ts'
import { html, type Html } from './html.ts'
import { ago, plural } from './format.ts'
import type { ComputerState } from './layout.ts'

/** A question or an unread reply older than this is history, not something to do now. */
export const NEEDS_YOU_MS = 3 * 24 * 60 * 60 * 1000
const MAX_RECENT = 30
/** Far more than one person has, so a flood of made-up sessions can't make the page huge. */
const MAX_SHOWN = 100

const STATUS_WORDS: Record<Session['status'], string> = {
  running: 'Running', idle: 'Idle', asleep: 'Asleep', finished: 'Finished',
}

export type Group = 'needs' | 'running' | 'recent'

export function groupOf(session: Session, live: boolean, now: number): Group {
  const recent = now - (session.lastActivityAt ?? 0) < NEEDS_YOU_MS
  if ((session.needsInput || session.unread) && recent) return 'needs'
  // Only a live computer can be said to be running something.
  return session.status === 'running' && live ? 'running' : 'recent'
}

export const statusWords = (session: Session, live: boolean): string =>
  session.status === 'running' && !live ? 'Was running' : STATUS_WORDS[session.status]

function card(session: Session, computer: ComputerState | undefined, now: number): Html {
  const live = computer?.live === true
  return html`<li class="card">
    <h3>${session.title ?? html`<span class="untitled">Untitled session ${session.id.slice(0, 8)}</span>`}</h3>
    <p class="badges">
      ${session.needsInput ? html`<span class="badge warn">? Asked you a question</span>` : ''}
      ${!session.needsInput && session.unread ? html`<span class="badge info">✉ Replied, not answered</span>` : ''}
      <span class="badge ${session.status === 'running' && live ? 'good' : ''}">${session.status === 'running' && live ? '● ' : ''}${statusWords(session, live)}</span>
    </p>
    <dl>
      <div><dt>Project</dt><dd>${session.project ?? 'None'}</dd></div>
      <div><dt>Model</dt><dd>${session.model ?? 'Unknown'}</dd></div>
      <div><dt>Last activity</dt><dd>${session.lastActivityAt ? ago(session.lastActivityAt, now) : 'Unknown'}</dd></div>
      <div><dt>Sub-agents</dt><dd>${session.subagents}</dd></div>
      <div><dt>Computer</dt><dd>${computer?.name ?? 'Unknown'}</dd></div>
    </dl>
  </li>`
}

export function nowPage(sessions: Session[], computers: ComputerState[], now: number): Html {
  const byId = new Map(computers.map(computer => [computer.id, computer]))
  const newest = [...sessions].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  const groups: Record<Group, Session[]> = { needs: [], running: [], recent: [] }
  for (const session of newest) groups[groupOf(session, byId.get(session.computerId)?.live === true, now)].push(session)

  const section = (id: string, title: string, list: Session[], empty: string, limit = MAX_SHOWN) => html`
    <section aria-labelledby="${id}">
      <h2 id="${id}">${title} <span class="count">${list.length}</span></h2>
      ${list.length === 0
        ? html`<p class="note">${empty}</p>`
        : html`<ul class="cards">${list.slice(0, limit).map(session => card(session, byId.get(session.computerId), now))}</ul>`}
      ${list.length > limit ? html`<p class="note">${plural(list.length - limit, 'older session')} not shown.</p>` : ''}
    </section>`

  return html`
    ${section('needs', 'Needs you', groups.needs, 'Nothing is waiting for you.')}
    ${section('running', 'Running', groups.running, 'Nothing is running on a live computer.')}
    ${section('recent', 'Recent', groups.recent, 'No sessions yet.', MAX_RECENT)}
  `
}
