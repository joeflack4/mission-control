/** The owner's groups for the Agent Tree, as the page and the route both see them. */

export const MAX_GROUPS = 30
export const MAX_GROUP_NAME = 40
/** The heading for sessions that are in no group. No group may take this name. */
export const NOT_SORTED = 'Not sorted'

export interface AgentGroup {
  id: number
  name: string
  /** Folded until someone opens it in their browser. */
  startsFolded: boolean
}

export interface AgentGroups {
  /** In the owner's order. */
  groups: AgentGroup[]
  /** Session ID to group ID, for sorted sessions only. */
  sessions: Record<string, number>
}
