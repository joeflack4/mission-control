/** The checks a task can carry. All of them only read, and none runs a command. Safe for the browser. */

export const CHECK_KINDS = ['pr_merged', 'issue_closed', 'checks_passed', 'page_loads', 'file_exists'] as const
export type TaskCheckKind = (typeof CHECK_KINDS)[number]

export const MAX_CHECKS_PER_TASK = 10

export interface CheckTarget {
  repo?: string
  number?: number
  url?: string
  text?: string
  path?: string
}
