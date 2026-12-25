/**
 * The off switch's rules file, and the hook's log of refused calls. The hook
 * (scripts/hooks/off-switch.mjs) reads and writes the same files with no help from the app.
 */

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireFileLockSync, atomicReplaceFileSync } from '@/lib/atomic-file'
import { logPath, offSwitchDir, rulesPath } from './paths'

export const RULE_KINDS = ['all', 'session', 'project', 'tool', 'command'] as const
export type RuleKind = (typeof RULE_KINDS)[number]

export interface Rule {
  id: string
  kind: RuleKind
  /** Session ID, folder, tool name or command prefix. Null when everything is stopped. */
  value: string | null
  by: string
  at: number
  reason: string
  /** When it ends by itself, or null. */
  until: number | null
}

export interface Refusal {
  time: string
  session: string | null
  agent: string | null
  tool: string | null
  rule: string
}

export class BrokenRulesError extends Error {
  constructor() {
    super('The rules file cannot be read')
  }
}

export class InvalidRuleError extends Error {}

const MAX_RULES = 200

function isRule(value: unknown): value is Rule {
  const rule = value as Rule
  return Boolean(
    rule && typeof rule.id === 'string' && RULE_KINDS.includes(rule.kind) &&
    (rule.kind === 'all' || (typeof rule.value === 'string' && rule.value.trim() !== '')) &&
    (rule.until === null || Number.isFinite(rule.until)),
  )
}

const serialise = (rules: Rule[]) => `${JSON.stringify({ version: 1, rules }, null, 2)}\n`

/** Every rule in the file, ended ones included. Throws if the file is there and broken. */
function readRules(): Rule[] {
  let text: string
  try {
    text = fs.readFileSync(rulesPath(), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new BrokenRulesError()
  }
  try {
    const data = JSON.parse(text)
    if (data?.version === 1 && Array.isArray(data.rules) && data.rules.every(isRule)) return data.rules
  } catch {
    // Falls through.
  }
  throw new BrokenRulesError()
}

const current = (rules: Rule[], now: number) => rules.filter(rule => rule.until === null || rule.until > now)

export const activeRules = (now = Date.now()) => current(readRules(), now)

function locked<T>(work: () => T): T {
  fs.mkdirSync(offSwitchDir(), { recursive: true, mode: 0o700 })
  const release = acquireFileLockSync(rulesPath())
  try {
    return work()
  } finally {
    release()
  }
}

const write = (rules: Rule[]) => atomicReplaceFileSync(rulesPath(), serialise(rules), 0o600)

/** The value as the hook will compare it, or an InvalidRuleError saying what is wrong. */
export function checkValue(kind: RuleKind, raw: string | null | undefined): string | null {
  if (kind === 'all') return null
  const value = (raw ?? '').trim()
  if (!value || /[\u0000-\u001f]/.test(value)) throw new InvalidRuleError('Say what to stop')
  if (value.length > 1000) throw new InvalidRuleError('Too long')
  if (kind === 'session') {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(value)) throw new InvalidRuleError('Not a session ID')
    return value
  }
  if (kind === 'tool') {
    if (!/^[A-Za-z0-9_.*-]{1,200}$/.test(value)) throw new InvalidRuleError('Not a tool name')
    // "mcp__server__*" and "mcp__server__" both mean the whole server.
    const name = value.replace(/__\*?$/, '')
    if (name.includes('*')) throw new InvalidRuleError('Not a tool name')
    return name
  }
  if (kind === 'command') return value
  const folder = value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value
  if (!path.isAbsolute(folder)) throw new InvalidRuleError('Give the folder as a full path')
  const resolved = path.resolve(folder)
  if (resolved === path.parse(resolved).root) throw new InvalidRuleError('To stop every folder, stop everything')
  return resolved
}

export interface NewRule {
  kind: RuleKind
  value?: string | null
  reason?: string
  until?: number | null
}

export function addRule(input: NewRule, by: string): Rule {
  const now = Date.now()
  if (input.until != null && !(Number.isFinite(input.until) && input.until > now)) {
    throw new InvalidRuleError('The end time must be in the future')
  }
  const rule: Rule = {
    id: `r-${randomBytes(4).toString('hex')}`,
    kind: input.kind,
    value: checkValue(input.kind, input.value),
    by,
    at: now,
    reason: (input.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    until: input.until ?? null,
  }
  return locked(() => {
    // Stopping the same thing again replaces the old rule, with the new end time.
    const others = current(readRules(), now).filter(each => each.kind !== rule.kind || each.value !== rule.value)
    if (others.length >= MAX_RULES) throw new InvalidRuleError('Too many rules')
    write([...others, rule])
    return rule
  })
}

/** The removed rule, or null if there is no such rule. */
export function removeRule(id: string): Rule | null {
  return locked(() => {
    const rules = current(readRules(), Date.now())
    const found = rules.find(rule => rule.id === id) ?? null
    if (found) write(rules.filter(rule => rule !== found))
    return found
  })
}

/**
 * Keep a broken file beside itself before it is replaced. Only a plain file is copied:
 * copying a pipe would hang the app. Anything else is moved out of the way.
 */
export function keepBroken(file: string): void {
  const found = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!found) return
  if (!found.isFile()) return fs.renameSync(file, `${file}.broken-${Date.now()}`)
  try {
    fs.copyFileSync(file, `${file}.broken`)
  } catch {
    // It could not be read, so there is nothing to keep.
  }
}

/** Replace a broken rules file with an empty one, keeping the broken one beside it. */
export function resetRules(): void {
  locked(() => {
    keepBroken(rulesPath())
    write([])
  })
}

export function recentRefusals(limit = 50): Refusal[] {
  const lines: string[] = []
  for (const file of [`${logPath()}.1`, logPath()]) {
    try {
      lines.push(...fs.readFileSync(file, 'utf8').split('\n'))
    } catch {
      // Not written yet.
    }
  }
  const refusals: Refusal[] = []
  for (let i = lines.length - 1; i >= 0 && refusals.length < limit; i--) {
    try {
      const entry = JSON.parse(lines[i]) as Refusal
      if (typeof entry.time === 'string' && typeof entry.rule === 'string') refusals.push(entry)
    } catch {
      // Blank or cut-off line.
    }
  }
  return refusals
}
