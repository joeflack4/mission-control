/**
 * Keeps the owner's groups for the Agent Tree. A session stays in its group by its ID,
 * also while the tree doesn't show it.
 */

import { MAX_GROUP_NAME, MAX_GROUPS, NOT_SORTED, type AgentGroups } from '@/lib/agent-groups-types'
import { getDatabase } from '@/lib/db'

/** A change that can't be made. `status` is the HTTP status that says why. */
export class GroupError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message)
  }
}

export function readGroups(): AgentGroups {
  const db = getDatabase()
  const groups = db.prepare('SELECT id, name, starts_folded FROM agent_groups ORDER BY position, id')
    .all() as Array<{ id: number; name: string; starts_folded: number }>
  const sessions = db.prepare('SELECT session_id, group_id FROM agent_group_sessions')
    .all() as Array<{ session_id: string; group_id: number }>
  return {
    groups: groups.map(g => ({ id: g.id, name: g.name, startsFolded: g.starts_folded === 1 })),
    sessions: Object.fromEntries(sessions.map(s => [s.session_id, s.group_id])),
  }
}

/** The name as it will be kept, or a GroupError. `own` is the group being renamed. */
function checkName(raw: string, own?: number): string {
  const name = raw.replace(/\s+/g, ' ').trim()
  if (!name) throw new GroupError('Give the group a name')
  if (/\p{Cc}/u.test(name)) throw new GroupError('Use plain text for the name')
  if ([...name].length > MAX_GROUP_NAME) throw new GroupError(`Use ${MAX_GROUP_NAME} characters or fewer`)
  const lower = name.toLowerCase()
  const taken = lower === NOT_SORTED.toLowerCase() || readGroups().groups.some(g => g.id !== own && g.name.toLowerCase() === lower)
  if (taken) throw new GroupError('A group already has this name', 409)
  return name
}

function mustExist(id: number): void {
  if (!getDatabase().prepare('SELECT 1 FROM agent_groups WHERE id = ?').get(id)) throw new GroupError('No such group', 404)
}

export function addGroup(raw: string): void {
  const name = checkName(raw)
  if (readGroups().groups.length >= MAX_GROUPS) throw new GroupError(`There can be ${MAX_GROUPS} groups at most`, 409)
  getDatabase().prepare('INSERT INTO agent_groups (name, position) SELECT ?, COALESCE(MAX(position), 0) + 1 FROM agent_groups').run(name)
}

export function renameGroup(id: number, raw: string): void {
  mustExist(id)
  getDatabase().prepare('UPDATE agent_groups SET name = ? WHERE id = ?').run(checkName(raw, id), id)
}

/** One place up or down. At either end nothing changes. */
export function moveGroup(id: number, direction: 'up' | 'down'): void {
  mustExist(id)
  const ids = readGroups().groups.map(g => g.id)
  const from = ids.indexOf(id)
  const to = from + (direction === 'up' ? -1 : 1)
  if (to < 0 || to >= ids.length) return
  ;[ids[from], ids[to]] = [ids[to], ids[from]]
  const db = getDatabase()
  const place = db.prepare('UPDATE agent_groups SET position = ? WHERE id = ?')
  db.transaction(() => ids.forEach((groupId, i) => place.run(i + 1, groupId)))()
}

/** Its sessions become not sorted. */
export function deleteGroup(id: number): void {
  mustExist(id)
  const db = getDatabase()
  db.transaction(() => {
    db.prepare('DELETE FROM agent_group_sessions WHERE group_id = ?').run(id)
    db.prepare('DELETE FROM agent_groups WHERE id = ?').run(id)
  })()
}

/** Put a session in a group, or with null take it out of its group. */
export function sortSession(sessionId: string, groupId: number | null): void {
  const db = getDatabase()
  if (groupId === null) {
    db.prepare('DELETE FROM agent_group_sessions WHERE session_id = ?').run(sessionId)
    return
  }
  mustExist(groupId)
  db.prepare('INSERT INTO agent_group_sessions (session_id, group_id) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET group_id = excluded.group_id')
    .run(sessionId, groupId)
}
