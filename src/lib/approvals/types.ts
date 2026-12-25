/** What the Approvals page and its routes share. No Node imports: the page uses it too. */

export const EFFECTS = ['off', 'record', 'ask', 'refuse'] as const
export type Effect = (typeof EFFECTS)[number]

/** In the order the page lists them. */
export const KINDS = ['publish', 'deploy', 'delete', 'send', 'spend', 'never'] as const
export type Kind = (typeof KINDS)[number]

export const OUTCOMES = ['approved', 'refused', 'unanswered', 'unknown'] as const
export type Outcome = (typeof OUTCOMES)[number]

/** A tool name or a command prefix that the owner added. */
export interface Entry {
  id: string
  type: 'tool' | 'command'
  value: string
}

export interface KindSettings {
  effect: Effect
  /** Built-in patterns that are turned off. */
  off: string[]
  add: Entry[]
}

/** approvals.json, which the hook reads. A kind that isn't listed is off. */
export interface ApprovalSettings {
  version: 1
  kinds: Partial<Record<Kind, KindSettings>>
  own: Array<Entry & { effect: Effect }>
}

export interface Match {
  rule: string
  kind: Kind | 'own'
  effect: Effect
  turnedOff: boolean
}

export interface Numbers {
  matched: number
  recorded: number
  asked: number
  approved: number
  refused: number
  unanswered: number
  unknown: number
  /** Refused by the rule itself, with nobody asked. */
  blocked: number
}

export interface ApprovalRecord {
  id: string
  time: number
  session: string | null
  agent: string | null
  tool: string | null
  rule: string
  kind: Kind | 'own' | 'broken'
  effect: Effect
  outcome: Outcome | null
}

/** Whether the installed hook applies the approval rules. */
export type HookReadiness = 'ready' | 'outdated' | 'oldScript' | 'notWorking'

/** When a person says yes to nearly everything, the rule may be asking too much. */
export const asksTooMuch = ({ approved, refused }: Numbers) =>
  approved + refused >= 10 && approved / (approved + refused) >= 0.9
