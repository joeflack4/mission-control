/** What the Agent Tasks page shows. Shared with the browser, so this file has only types and small helpers. */

export interface ReportIssue {
  /** `#12` */
  ref: string
  title: string
  link: string | null
  priority: string | null
  /** The start of the issue's text. */
  body: string | null
}

export interface ReportNeed {
  /** The skill's own number for it, which stays the same while it is open. */
  id: number
  title: string
  detail: string | null
  link: string | null
  /** The agents that asked. */
  agents: Array<{ title: string; machine: string }>
}

export interface ReportWork {
  /** Its row in agent_work. */
  id: number
  title: string
  machine: string
  /** One sentence on what it is doing, or null when nobody has written one. */
  summary: string | null
  /** The same in a few sentences. */
  detail: string | null
}

export interface ReportProject {
  id: string
  name: string
  main: boolean
  link: string | null
  needs: ReportNeed[]
  issuesForYou: ReportIssue[]
  issuesForAgents: ReportIssue[]
  working: ReportWork[]
}

export interface ProjectReport {
  /** When each computer's agents were last read. */
  machines: Array<{ name: string; at: number }>
  /** Agents that said something new since their questions were last written down. */
  toReview: number
  projects: ReportProject[]
  /** Running agents that belong to no project. */
  working: ReportWork[]
}

export type RefreshStep = 'reading' | 'judging' | 'saving'
export type RefreshError = 'skill' | 'claude'

export interface TasksAnswer {
  installed: boolean
  report: ProjectReport | null
  refreshedAt: number | null
  /** At API list prices, for the last refresh. Null when Claude wasn't asked. */
  costUsd: number | null
  /** Project IDs in the order chosen on the page. Ones not in it come after, in the skill's order. */
  order: string[]
  refreshing: RefreshStep | null
  /** Why the last refresh didn't finish. With `claude`, the list was read but not updated by Claude. */
  error: RefreshError | null
}

export interface NeedAnswer {
  need: ReportNeed
  open: boolean
  firstSeenAt: number
  lastSeenAt: number
  project: Pick<ReportProject, 'id' | 'name' | 'link' | 'issuesForYou' | 'issuesForAgents'>
}

export interface WorkEntry {
  id: number
  summary: string | null
  detail: string | null
  firstSeenAt: number
  lastSeenAt: number
}

export interface WorkAnswer {
  entry: WorkEntry
  title: string
  machine: string
  project: string | null
  /** Running when the last refresh looked. */
  running: boolean
  /** Everything written down about this agent, newest first. */
  history: WorkEntry[]
}

/** The chosen order first, then the rest as they came. */
export function inOrder<T extends { id: string }>(projects: T[], order: string[]): T[] {
  const place = new Map(order.map((id, i) => [id, i]))
  return projects
    .map((project, i) => ({ project, at: place.get(project.id) ?? order.length + i }))
    .sort((a, b) => a.at - b.at)
    .map(({ project }) => project)
}

export const CLIP = 151

/** The first 151 characters, or all of them. Never cuts a character in half. */
export function clip(text: string, max = CLIP): string {
  const characters = [...text]
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('').trimEnd()}…`
}
