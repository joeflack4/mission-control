/**
 * Which skill each Claude Code response belongs to.
 *
 * The rules, their wording and the test cases come from Joe Flack's skill-costs
 * (https://github.com/joeflack4/skill-costs, MIT license): `read_session` in
 * collector/skill_costs.py, and app/names.py and app/report.py.
 *
 * A response's skill is, in this order:
 * 1. `attributionSkill`, the label Claude Code puts on the line;
 * 2. else the skill its sub-agent loaded itself, from the next response on, until the
 *    sub-agent's next instruction;
 * 3. else the skill of the response that started the sub-agent, through nested sub-agents;
 * 4. else none ("No skill").
 *
 * This file reads no transcripts. claude-sessions.ts reads them, once, and hands every
 * line to it. Pure, and safe to import in the browser.
 */

import type { UsageRecord } from './claude-usage'

/** What one response's lines say about skills, kept on its record until the rules are applied. */
export interface SkillMarks {
  /** `attributionSkill`. */
  label?: string
  /** IDs of the tool calls on the line. A sub-agent names the one that started it. */
  toolUses?: string[]
  /** A sub-agent loading a skill itself. Null when the call names none. */
  loads?: string | null
  /** A new instruction came before this response. */
  fresh?: boolean
}

/** One transcript file of a session. */
export interface SkillFile {
  /** Null for the session's own file, else something that tells the sub-agent files apart. */
  agent: string | null
  /** Tool call that started the sub-agent, from its .meta.json. */
  parentToolUse: string | null
  records: UsageRecord[]
}

const MAX_NAME = 120
const MAX_DEPTH = 10

/** A name out of a transcript: one line, not too long. Null when nothing is left. */
export function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NAME) || null
}

/** Follow one file line by line, noting on each response's record what the rules need. */
export function skillReader(): (entry: any, record: UsageRecord | null) => void {
  let instruction: unknown
  let fresh = false
  return (entry, record) => {
    if (entry?.type === 'user' && entry.promptId != null && entry.promptId !== instruction) {
      instruction = entry.promptId
      fresh = true
    }
    if (!record || record.model === '<synthetic>') return
    const marks: SkillMarks = {}
    if (fresh) {
      marks.fresh = true
      fresh = false
    }
    const label = cleanName(entry.attributionSkill)
    if (label) marks.label = label
    const content = entry.message?.content
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue
      ;(marks.toolUses ??= []).push(block.id)
      if (block.name === 'Skill') marks.loads = cleanName(block.input?.skill)
    }
    if (marks.fresh || marks.label || marks.toolUses) record.marks = marks
  }
}

/** The task's name when this is the message a scheduled run starts with. */
export function scheduledTaskName(entry: any): string | null {
  const content = entry?.message?.content
  const first = typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : null
  if (typeof first !== 'string') return null
  return cleanName(/^\s*<scheduled-task name="([^"]+)"/.exec(first)?.[1])
}

/**
 * Set `skill` on every record of one session. `files` is the session's own file first,
 * then its sub-agents'.
 */
export function resolveSkills(files: SkillFile[]): void {
  interface Row { file: SkillFile; loaded: string | null; label?: string }
  const rows = new Map<string, Row>()
  const startedBy = new Map<string, string>()

  for (const file of files) {
    let loaded: string | null = null
    // The skill a sub-agent is loading, from the response that asked for it.
    let waiting: { id: string; skill: string | null } | null = null
    for (const record of file.records) {
      if (record.model === '<synthetic>') continue
      const marks = record.marks
      if (file.agent !== null && marks?.fresh) {
        loaded = null
        waiting = null
      }
      let row = rows.get(record.id)
      if (!row) {
        if (waiting && waiting.id !== record.id) {
          loaded = waiting.skill
          waiting = null
        }
        row = { file, loaded }
        rows.set(record.id, row)
      }
      // A forked sub-agent's copy of a response that its parent already has.
      if (row.file !== file) continue
      if (marks?.label) row.label = marks.label
      for (const id of marks?.toolUses ?? []) startedBy.set(id, record.id)
      if (file.agent !== null && marks && marks.loads !== undefined) waiting = { id: record.id, skill: marks.loads }
    }
  }

  const skillOf = (id: string | undefined, depth: number): string | null => {
    const row = id === undefined ? undefined : rows.get(id)
    if (!row || depth > MAX_DEPTH) return null
    if (row.label) return row.label
    if (row.loaded) return row.loaded
    const parent = row.file.agent !== null ? row.file.parentToolUse : null
    return parent ? skillOf(startedBy.get(parent), depth + 1) : null
  }

  for (const file of files) {
    for (const record of file.records) record.skill = skillOf(record.id, 0)
  }
}

// ---------- one skill, one name ----------

export interface SkillNames {
  /** Alias (full name) to skill. */
  aliases: Map<string, string>
  /** Scheduled task to the skill its runs count toward. */
  tasks: Map<string, string>
}

export const noSkillNames = (): SkillNames => ({ aliases: new Map(), tasks: new Map() })

export function fullSkillName(name: string): string {
  return name.trim().replace(/^\/+/, '').toLowerCase()
}

/** 'plugin:skill', '/skill' and 'skill' are the same unless an alias says otherwise. */
export function canonicalSkill(name: string | null | undefined, aliases: Map<string, string>): string | null {
  if (!name || !name.trim()) return null
  const full = fullSkillName(name)
  const short = full.slice(full.lastIndexOf(':') + 1) || full
  // An alias for the exact 'plugin:skill' form wins, so two skills that share a name can be kept apart.
  return aliases.get(full) || aliases.get(short) || short || null
}
