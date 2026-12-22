/**
 * Joined skill names and scheduled tasks, set by operators, and the colour each skill holds.
 * The rules they feed are in claude-skills.ts.
 */

import { cleanName, fullSkillName, type SkillNames } from './claude-skills'
import { getDatabase } from './db'

/** Rows each table may hold. */
const MAX_ENTRIES = 500

export function loadSkillNames(): SkillNames {
  const db = getDatabase()
  const aliases = db.prepare('SELECT alias, skill FROM claude_skill_aliases').all() as Array<{ alias: string; skill: string }>
  const tasks = db.prepare('SELECT task, skill FROM claude_task_skills').all() as Array<{ task: string; skill: string }>
  return {
    aliases: new Map(aliases.map(row => [row.alias, row.skill])),
    tasks: new Map(tasks.map(row => [row.task, row.skill])),
  }
}

export type NameChange =
  | { action: 'set_alias'; alias: string; skill: string }
  | { action: 'delete_alias'; alias: string }
  | { action: 'set_task'; task: string; skill: string }
  | { action: 'delete_task'; task: string }

const FIELDS: Record<NameChange['action'], string[]> = {
  set_alias: ['alias', 'skill'],
  delete_alias: ['alias'],
  set_task: ['task', 'skill'],
  delete_task: ['task'],
}

/** A request body as a change to the names, or null when anything about it is off. */
export function parseNameChange(body: unknown): NameChange | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const { action, ...rest } = body as Record<string, unknown>
  if (typeof action !== 'string' || !Object.hasOwn(FIELDS, action)) return null
  const fields = FIELDS[action as NameChange['action']]
  if (Object.keys(rest).length !== fields.length) return null

  const values: Record<string, string> = {}
  for (const field of fields) {
    const value = rest[field]
    // Exactly as cleaned: no control characters, not too long, not empty.
    if (typeof value !== 'string' || cleanName(value) !== value.trim()) return null
    // Task names are matched as written; skill names are one name in any case.
    const name = field === 'task' ? value.trim() : fullSkillName(value)
    if (!name) return null
    values[field] = name
  }
  if (action === 'set_alias' && values.alias === values.skill) return null
  return { action, ...values } as NameChange
}

export function applyNameChange(change: NameChange): 'ok' | 'missing' | 'full' {
  const db = getDatabase()
  const set = (table: string, column: string, key: string, skill: string) => {
    const exists = db.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?`).get(key)
    const { count } = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }
    if (!exists && count >= MAX_ENTRIES) return 'full'
    db.prepare(`INSERT INTO ${table} (${column}, skill) VALUES (?, ?) ON CONFLICT(${column}) DO UPDATE SET skill = excluded.skill`)
      .run(key, skill)
    return 'ok'
  }
  const remove = (table: string, column: string, key: string) =>
    db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(key).changes > 0 ? 'ok' : 'missing'

  switch (change.action) {
    case 'set_alias': return set('claude_skill_aliases', 'alias', change.alias, change.skill)
    case 'set_task': return set('claude_task_skills', 'task', change.task, change.skill)
    case 'delete_alias': return remove('claude_skill_aliases', 'alias', change.alias)
    case 'delete_task': return remove('claude_task_skills', 'task', change.task)
  }
}

/**
 * Colours 1-8 for the given skills (see `topSkills`). A skill keeps its colour until it
 * drops out of that list, and a newcomer takes a colour that was freed.
 */
export function assignSkillColors(top: string[]): Map<string, number> {
  const db = getDatabase()
  const rows = db.prepare('SELECT skill, slot FROM claude_skill_colors').all() as Array<{ skill: string; slot: number }>
  const slots = new Map(rows.filter(row => top.includes(row.skill)).map(row => [row.skill, row.slot]))
  const taken = new Set(slots.values())
  const free = Array.from({ length: 8 }, (_, i) => i + 1).filter(slot => !taken.has(slot))
  const added = top.filter(skill => !slots.has(skill))
  for (const skill of added) slots.set(skill, free.shift()!)

  if (added.length > 0 || slots.size !== rows.length) {
    const insert = db.prepare('INSERT INTO claude_skill_colors (skill, slot) VALUES (?, ?)')
    db.transaction(() => {
      db.prepare('DELETE FROM claude_skill_colors').run()
      for (const [skill, slot] of slots) insert.run(skill, slot)
    })()
  }
  return slots
}
