import { issueNumber, type ProjectNeeds } from '@/lib/sync/schema'
import { dateTime, plural } from './format.ts'
import { html, type Html } from './html.ts'
import type { ComputerState } from './layout.ts'

type Project = ProjectNeeds['projects'][number]

/** The format lets only plain https addresses through. */
const linked = (href: string | null, text: string): Html =>
  href ? html`<a href="${href}" rel="noopener noreferrer">${text}</a>` : html`${text}`

const issueList = (title: string, issues: Project['issuesForYou']): Html => html`<div>
  <h3>${title}</h3>
  ${issues.length === 0 ? html`<p class="note">None.</p>` : html`<ul>${issues.map(issue => html`<li>
    ${linked(issue.link, issue.ref)} ${issue.title}
    ${issue.priority ? html`<span class="small">${issue.priority}</span>` : ''}
  </li>`)}</ul>`}
</div>`

/** Closed until opened. Only a live computer can be said to be running something. */
const working = (agents: Project['working'], live: boolean): Html | '' => agents.length === 0 ? '' : html`<details class="working">
  <summary>${live ? 'Working now' : 'Was working'} (${agents.length})</summary>
  <ul>${agents.map(agent => html`<li>${agent.title} <span class="small">${agent.machine}</span></li>`)}</ul>
</details>`

const projectCard = (project: Project, live: boolean): Html => html`<section class="card">
  <h2>${linked(project.link, project.name)}</h2>
  ${project.needs.length === 0 ? html`<p class="note">Nothing written down is waiting for you.</p>` : html`<div class="needs">
    <h3>Needs you</h3>
    <ul>${project.needs.map(need => html`<li>
      <p><strong>${need.title}</strong> ${need.link ? linked(need.link, issueNumber(need.link) ?? 'Open') : ''}</p>
      ${need.detail ? html`<p>${need.detail}</p>` : ''}
    </li>`)}</ul>
  </div>`}
  ${project.issuesForYou.length + project.issuesForAgents.length === 0 ? '' : html`<div class="issues">
    ${issueList('Issues that need you', project.issuesForYou)}
    ${issueList('Issues agents can do on their own', project.issuesForAgents)}
  </div>`}
  ${working(project.working, live)}
</section>`

export function projectsPage(reports: Map<number, ProjectNeeds>, computers: ComputerState[]): Html {
  // Each computer's list covers all projects, so the newest one is the one to show.
  const newest = computers
    .filter(computer => reports.has(computer.id))
    .sort((a, b) => Number(a.cancelled) - Number(b.cancelled) || (b.lastSync ?? 0) - (a.lastSync ?? 0))[0]
  const report = newest && reports.get(newest.id)
  if (!report) {
    return html`<p class="note">No list of projects yet. It comes from a computer that has the project-needs skill for Claude Code.</p>`
  }
  const { live } = newest
  // Projects off the main list only show up when something is going on in them.
  const shown = report.projects.filter(p => p.main || p.needs.length > 0 || p.working.length > 0)
  const needs = shown.reduce((sum, p) => sum + p.needs.length, 0)
  const running = shown.reduce((sum, p) => sum + p.working.length, report.working.length)
  const agents = running === 0 ? 'no agents' : plural(running, 'agent')
  const read = report.machines.map(({ name, at }) => {
    const time = at ?? newest.lastSync
    return time === null ? name : `${name} ${dateTime(time)}`
  })
  return html`
    <p><strong>${needs === 0 ? 'Nothing is waiting for you' : needs === 1 ? '1 thing needs you' : `${needs} things need you`},
      ${agents} ${live ? 'working now' : 'working at the last sync'}</strong></p>
    <p class="note">Last read: ${read.join(' · ')}</p>
    ${report.toReview === 0 ? '' : html`<p class="alert">${plural(report.toReview, 'agent has', 'agents have')} said something new
      that isn't in this list yet. Run /project-needs in Claude Code to update it.</p>`}
    ${shown.map(project => projectCard(project, live))}
    ${report.working.length === 0 ? '' : html`<section class="card"><h2>No project</h2>${working(report.working, live)}</section>`}
  `
}
