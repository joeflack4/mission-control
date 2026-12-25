'use client'

/** The owner's groups on the Agent Tree: the split by group, the menu that moves a session, and the settings. */

import { useCallback, useState, type ReactNode } from 'react'
import { MAX_GROUP_NAME, MAX_GROUPS, NOT_SORTED, type AgentGroup, type AgentGroups } from '@/lib/agent-groups-types'
import { apiFetch } from '@/lib/api-client'
import type { HierarchyNode } from '@/lib/claude-hierarchy'

const FOLDED_KEY = 'mc-agent-tree-folded'

export function useAgentGroups(onError: (message: string | null) => void) {
  const [groups, setGroups] = useState<AgentGroups | null>(null)

  /** Without groups the tree still shows, as one list. */
  const load = useCallback(async () => {
    try {
      const answer = await apiFetch<AgentGroups>('/api/claude/groups')
      setGroups(Array.isArray(answer?.groups) ? answer : null)
    } catch {
      setGroups(null)
    }
  }, [])

  const change = useCallback(async (body: object): Promise<boolean> => {
    try {
      setGroups(await apiFetch<AgentGroups>('/api/claude/groups', { method: 'POST', body: JSON.stringify(body) }))
      onError(null)
      return true
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Failed to change the groups')
      return false
    }
  }, [onError])

  return { groups, load, change }
}

export type ChangeGroups = ReturnType<typeof useAgentGroups>['change']

/** Which groups this browser has folded or opened. */
function useFolded() {
  const [folded, setFolded] = useState<Record<string, boolean>>(() => {
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(FOLDED_KEY) ?? '{}')
      return saved && typeof saved === 'object' ? saved as Record<string, boolean> : {}
    } catch {
      return {}
    }
  })
  const set = (id: number, value: boolean) => {
    const next = { ...folded, [id]: value }
    setFolded(next)
    try { window.localStorage.setItem(FOLDED_KEY, JSON.stringify(next)) } catch { /* Private browsing: only until the page is left. */ }
  }
  return [folded, set] as const
}

/** A session and everything under it. */
function count(nodes: HierarchyNode[]): { agents: number; needsInput: number } {
  return nodes.reduce((sum, node) => {
    const below = count(node.children)
    return { agents: sum.agents + 1 + below.agents, needsInput: sum.needsInput + Number(node.needsInput) + below.needsInput }
  }, { agents: 0, needsInput: 0 })
}

/**
 * The sessions, split by group in the owner's order, with the rest last. While none of
 * them is in a group they are one plain list, without headings.
 */
export function GroupedSessions({ sessions, groups, row }: {
  sessions: HierarchyNode[]
  groups: AgentGroups | null
  row: (session: HierarchyNode) => ReactNode
}) {
  const [folded, setFolded] = useFolded()
  if (!groups || !sessions.some(s => groups.sessions[s.id])) return <>{sessions.map(row)}</>

  const notSorted: AgentGroup = { id: 0, name: NOT_SORTED, startsFolded: false }
  const known = new Set(groups.groups.map(g => g.id))
  const groupOf = (s: HierarchyNode) => (known.has(groups.sessions[s.id]) ? groups.sessions[s.id] : 0)

  return (
    <>
      {[...groups.groups, notSorted].map(group => {
        const members = sessions.filter(s => groupOf(s) === group.id)
        if (group.id === 0 && members.length === 0) return null
        const open = !(folded[group.id] ?? group.startsFolded)
        const { agents, needsInput } = count(members)
        return (
          <section key={group.id} aria-label={group.name}>
            <h3 className="mt-2 border-b border-border">
              <button type="button" aria-expanded={open} onClick={() => setFolded(group.id, open)}
                className="flex w-full flex-wrap items-center gap-2 py-1.5 text-left text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
                <span aria-hidden="true" className="w-5 shrink-0 text-muted-foreground">{open ? '▾' : '▸'}</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{group.name}</span>
                <span className="text-xs font-normal text-muted-foreground">{agents} {agents === 1 ? 'agent' : 'agents'}</span>
                {needsInput > 0 && (
                  <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-xs text-red-400">{needsInput} {needsInput === 1 ? 'needs' : 'need'} input</span>
                )}
              </button>
            </h3>
            {open && members.map(row)}
          </section>
        )
      })}
    </>
  )
}

/** A small button that opens the browser's own list of groups. */
export function GroupMenu({ session, groups, change }: { session: HierarchyNode; groups: AgentGroups; change: ChangeGroups }) {
  return (
    <span className="relative inline-flex">
      <span aria-hidden="true" className="rounded border border-border px-1.5 py-0.5">Group ▾</span>
      <select
        aria-label={`Group of ${session.name}`}
        title="Move to a group"
        className="peer absolute inset-0 w-full cursor-pointer bg-background text-foreground opacity-0 focus-visible:opacity-100"
        value={groups.sessions[session.id] ?? ''}
        onChange={e => change({ action: 'sort', sessionId: session.id, groupId: e.target.value ? Number(e.target.value) : null })}
      >
        <option value="">{NOT_SORTED}</option>
        {groups.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
    </span>
  )
}

const SMALL = 'rounded border border-border px-2 py-0.5 disabled:opacity-40'
const FIELD = 'w-56 rounded border border-border bg-background px-2 py-0.5'

function GroupLine({ group, first, last, change }: { group: AgentGroup; first: boolean; last: boolean; change: ChangeGroups }) {
  const [name, setName] = useState(group.name)
  const remove = () => {
    if (window.confirm(`Delete the group "${group.name}"? Its sessions become not sorted.`)) change({ action: 'delete', id: group.id })
  }
  return (
    <li>
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); change({ action: 'rename', id: group.id, name }) }}>
        <input aria-label={`Name of ${group.name}`} className={FIELD} value={name} maxLength={MAX_GROUP_NAME} onChange={e => setName(e.target.value)} />
        <button type="submit" className={SMALL} disabled={!name.trim() || name === group.name}>Rename</button>
        <button type="button" className={SMALL} disabled={first} aria-label={`Move ${group.name} up`} onClick={() => change({ action: 'move', id: group.id, direction: 'up' })}>↑</button>
        <button type="button" className={SMALL} disabled={last} aria-label={`Move ${group.name} down`} onClick={() => change({ action: 'move', id: group.id, direction: 'down' })}>↓</button>
        <button type="button" className={SMALL} aria-label={`Delete ${group.name}`} onClick={remove}>Delete</button>
      </form>
    </li>
  )
}

export function GroupSettings({ groups, change }: { groups: AgentGroups; change: ChangeGroups }) {
  const [name, setName] = useState('')
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-xs text-muted-foreground">Groups</summary>
      <div className="mt-2 space-y-2">
        <ul className="space-y-2">
          {groups.groups.map((group, i) => (
            <GroupLine key={`${group.id}-${group.name}`} group={group} first={i === 0} last={i === groups.groups.length - 1} change={change} />
          ))}
        </ul>
        <form className="flex flex-wrap items-center gap-2" onSubmit={async e => { e.preventDefault(); if (await change({ action: 'add', name })) setName('') }}>
          <input aria-label="New group" placeholder="New group" className={FIELD} value={name} maxLength={MAX_GROUP_NAME} onChange={e => setName(e.target.value)} />
          <button type="submit" className={SMALL} disabled={!name.trim() || groups.groups.length >= MAX_GROUPS}>Add</button>
        </form>
      </div>
    </details>
  )
}
