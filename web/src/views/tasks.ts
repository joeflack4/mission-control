import { clip } from '@/lib/project-needs/types'
import { issueNumber, type ProjectNeeds } from '@/lib/sync/schema'
import { dateTime, plural } from './format.ts'
import { html, type Html, type Value } from './html.ts'
import type { ComputerState } from './layout.ts'

type Project = ProjectNeeds['projects'][number]
type Work = Project['working'][number]

/** The format lets only plain https addresses through. */
const outside = (href: string | null, text: string): Html =>
  href ? html`<a href="${href}" rel="noopener noreferrer">${text}</a>` : html`${text}`

const issueList = (title: string, issues: Project['issuesForYou'], withText = false): Html => html`<div>
  <h3>${title}</h3>
  ${issues.length === 0 ? html`<p class="note">None.</p>` : html`<ul>${issues.map(issue => html`<li>
    ${outside(issue.link, issue.ref)} ${issue.title}
    ${issue.priority ? html`<span class="small">${issue.priority}</span>` : ''}
    ${withText && issue.body ? html`<p class="small">${issue.body}</p>` : ''}
  </li>`)}</ul>`}
</div>`

const bothLists = (project: Project, withText = false): Html => html`<div class="issues">
  ${issueList('Issues that need you', project.issuesForYou, withText)}
  ${issueList('Issues agents can do on their own', project.issuesForAgents, withText)}
</div>`

/** The first 151 characters. A tap shows the rest. */
function shortened(text: string): Html {
  const short = clip(text)
  return short === text
    ? html`<p>${text}</p>`
    : html`<details class="long"><summary><span class="short">${short}</span><span class="full">${text}</span></summary></details>`
}

const machine = (name: string): Html => html`<span class="small">${name}</span>`

/** Closed until opened. */
const working = (agents: Work[]): Html | '' => agents.length === 0 ? '' : html`<details class="working">
  <summary>Working (${agents.length})</summary>
  <ul>${agents.map(agent => html`<li>
    <a href="/tasks?work=${agent.id}">${agent.title}</a> ${machine(agent.machine)}
    <p>${agent.summary ?? 'No description yet.'}</p>
  </li>`)}</ul>
</details>`

const counts = (needs: number, running: number): string =>
  `${needs === 0 ? 'nothing needs you' : needs === 1 ? '1 needs you' : `${needs} need you`}${running === 0 ? '' : `, ${running} working`}`

const projectCard = (project: Project): Html => html`<details class="card project" open>
  <summary>${project.name} <span class="small">${counts(project.needs.length, project.working.length)}</span></summary>
  <div>
    <h3>Needs you</h3>
    ${project.needs.length === 0 ? html`<p class="note">Nothing written down is waiting for you.</p>` : html`<ul>${project.needs.map(need => html`<li>
      <a href="/tasks?need=${need.id}">${need.title}</a>
      ${need.detail ? shortened(need.detail) : ''}
    </li>`)}</ul>`}
    ${project.issuesForYou.length + project.issuesForAgents.length === 0 ? '' : bothLists(project)}
    ${working(project.working)}
    ${project.link ? html`<p class="small">${outside(project.link, 'Board')}</p>` : ''}
  </div>
</details>`

const notice = (kind: string, content: Value): Html => html`<div class="notice ${kind}">
  ${content}
  <input type="checkbox" aria-label="Close"><span aria-hidden="true">✕</span>
</div>`

const back = html`<p><a href="/tasks">← Agent Tasks</a></p>`

function needPage(report: ProjectNeeds, id: string): Html {
  for (const project of report.projects) {
    const need = project.needs.find(n => String(n.id) === id)
    if (!need) continue
    return html`${back}
      <section class="card tasks">
        <p class="small">${outside(project.link, project.name)}</p>
        <h2>${need.title}</h2>
        ${need.detail ? html`<p>${need.detail}</p>` : ''}
        ${need.link ? html`<p>${outside(need.link, issueNumber(need.link) ?? need.link)}</p>` : ''}
        ${(need.agents ?? []).length === 0 ? '' : html`<h3>Asked by</h3>
          <ul>${need.agents.map(agent => html`<li>${agent.title} ${machine(agent.machine)}</li>`)}</ul>`}
      </section>
      <section class="card tasks"><h2>Issues in ${project.name}</h2>${bothLists(project, true)}</section>`
  }
  return gone
}

function workPage(report: ProjectNeeds, id: string): Html {
  for (const { name, agents } of [...report.projects.map(p => ({ name: p.name, agents: p.working })), { name: 'No project', agents: report.working }]) {
    const agent = agents.find(a => String(a.id) === id)
    if (!agent) continue
    return html`${back}
      <section class="card tasks">
        <p class="small">${name} · ${agent.machine} · working at the last refresh</p>
        <h2>${agent.title}</h2>
        <p><strong>${agent.summary ?? 'No description yet.'}</strong></p>
        ${agent.detail ? html`<p>${agent.detail}</p>` : ''}
      </section>`
  }
  return gone
}

const gone = html`${back}<p class="note">That is no longer on the list. The dashboard on the computer keeps everything.</p>`

export function tasksPage(reports: Map<number, ProjectNeeds>, computers: ComputerState[], query: URLSearchParams): Html {
  // Each computer's list covers all projects, so the newest one is the one to show.
  const newest = computers
    .filter(computer => reports.has(computer.id))
    .sort((a, b) => Number(a.cancelled) - Number(b.cancelled) || (b.lastSync ?? 0) - (a.lastSync ?? 0))[0]
  const stored = newest && reports.get(newest.id)
  if (!stored) {
    return html`<p class="note">Nothing here yet. Press Refresh on the Agent Tasks page of the dashboard on your computer. The list comes with the next sync.</p>`
  }
  const need = query.get('need')
  const work = query.get('work')
  if (need !== null) return needPage(stored, need)
  if (work !== null) return workPage(stored, work)

  // Projects off the main list only show up when something is going on in them.
  const shown = stored.projects.filter(p => p.main || p.needs.length > 0 || p.working.length > 0)
  const needs = shown.reduce((sum, p) => sum + p.needs.length, 0)
  const running = shown.reduce((sum, p) => sum + p.working.length, stored.working.length)
  return html`<div class="tasks">
    ${notice('brief', html`<p><strong>${needs === 0 ? 'Nothing is waiting for you' : needs === 1 ? '1 thing needs you' : `${needs} things need you`},
      ${running === 0 ? 'no agents' : plural(running, 'agent')} working at the last refresh</strong></p>
      <p class="small">Last read: ${stored.machines.map(({ name, at }) => (at ? `${name} ${dateTime(at)}` : name)).join(' · ')}</p>`)}
    ${stored.toReview === 0 ? '' : notice('warn', html`<p>${plural(stored.toReview, 'agent had', 'agents had')} said something new
      that isn't in this list yet. Press Refresh in the dashboard on your computer.</p>`)}
    ${shown.map(projectCard)}
    ${stored.working.length === 0 ? '' : html`<section class="card"><h2>No project</h2>${working(stored.working)}</section>`}
  </div>`
}
