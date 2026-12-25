/**
 * approvals.json, next to the off switch's rules file. The hook reads it with no help from
 * the app. Every change is one small step made under a lock, so that two people changing
 * things at once don't lose each other's work.
 */

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { acquireFileLockSync, atomicReplaceFileSync } from '@/lib/atomic-file'
import { offSwitchDir } from '@/lib/off-switch/paths'
import { checkValue, InvalidRuleError } from '@/lib/off-switch/rules'
import { EFFECTS, KINDS, type ApprovalSettings, type Effect, type Entry, type Kind, type KindSettings } from './types'

export const approvalsPath = () => path.join(offSwitchDir(), 'approvals.json')

/** The same limit as the hook's. */
const MAX_BYTES = 100 * 1024
const MAX_ENTRIES = 100

export class BrokenApprovalsError extends Error {
  constructor() {
    super('The approvals file cannot be read')
  }
}

export type Change =
  | { action: 'effect'; kind: Kind; effect: Effect }
  | { action: 'all'; effect: Effect }
  | { action: 'pattern'; kind: Kind; pattern: string; on: boolean }
  | { action: 'add'; kind: Kind | null; type: Entry['type']; value: string; effect?: Effect }
  | { action: 'ownEffect'; id: string; effect: Effect }
  | { action: 'remove'; id: string }

const empty = (): ApprovalSettings => ({ version: 1, kinds: {}, own: [] })
const emptyKind = (): KindSettings => ({ effect: 'off', off: [], add: [] })

const isEntry = (entry: Entry) =>
  Boolean(entry) && typeof entry.id === 'string' && (entry.type === 'tool' || entry.type === 'command') &&
  typeof entry.value === 'string' && entry.value.trim() !== ''

/** The same test as the hook's `parseApprovals`. */
function isSettings(data: any): data is ApprovalSettings {
  if (!data || data.version !== 1 || typeof data.kinds !== 'object' || !data.kinds || !Array.isArray(data.own)) return false
  const kindsOk = Object.entries(data.kinds as Record<string, KindSettings>).every(([name, kind]) =>
    (KINDS as readonly string[]).includes(name) && Boolean(kind) && EFFECTS.includes(kind.effect) &&
    Array.isArray(kind.off) && Array.isArray(kind.add) && kind.add.every(isEntry))
  return kindsOk && data.own.every((rule: ApprovalSettings['own'][number]) => isEntry(rule) && EFFECTS.includes(rule.effect))
}

/** Nothing set when there is no file. Throws if the file is there and broken. */
export function readApprovals(): ApprovalSettings {
  try {
    const file = fs.statSync(approvalsPath())
    // Only a plain file is read: a pipe would keep the app waiting.
    if (file.isFile() && file.size <= MAX_BYTES) {
      const data = JSON.parse(fs.readFileSync(approvalsPath(), 'utf8'))
      if (isSettings(data)) return data
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty()
  }
  throw new BrokenApprovalsError()
}

function locked<T>(work: () => T): T {
  fs.mkdirSync(offSwitchDir(), { recursive: true, mode: 0o700 })
  const release = acquireFileLockSync(approvalsPath())
  try {
    return work()
  } finally {
    release()
  }
}

function write(settings: ApprovalSettings) {
  const text = `${JSON.stringify(settings, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_BYTES) throw new InvalidRuleError('Too many rules')
  atomicReplaceFileSync(approvalsPath(), text, 0o600)
}

function apply(settings: ApprovalSettings, change: Change, patterns: Record<Kind, string[]>) {
  const kindOf = (kind: Kind) => (settings.kinds[kind] ??= emptyKind())
  switch (change.action) {
    case 'effect':
      kindOf(change.kind).effect = change.effect
      return
    case 'all':
      for (const kind of KINDS) kindOf(kind).effect = change.effect
      for (const rule of settings.own) rule.effect = change.effect
      return
    case 'pattern': {
      if (!patterns[change.kind].includes(change.pattern)) throw new InvalidRuleError('No such pattern')
      const kind = kindOf(change.kind)
      kind.off = kind.off.filter(id => id !== change.pattern)
      if (!change.on) kind.off.push(change.pattern)
      return
    }
    case 'add': {
      const value = checkValue(change.type, change.value)!
      const list: Entry[] = change.kind ? kindOf(change.kind).add : settings.own
      if (list.some(each => each.type === change.type && each.value === value)) throw new InvalidRuleError('There is already such a rule')
      if (list.length >= MAX_ENTRIES) throw new InvalidRuleError('Too many rules')
      const entry: Entry = { id: `a-${randomBytes(4).toString('hex')}`, type: change.type, value }
      if (change.kind) list.push(entry)
      else settings.own.push({ ...entry, effect: change.effect ?? 'record' })
      return
    }
    case 'ownEffect': {
      const rule = settings.own.find(each => each.id === change.id)
      if (!rule) throw new InvalidRuleError('No such rule')
      rule.effect = change.effect
      return
    }
    case 'remove': {
      const lists: Entry[][] = [settings.own, ...Object.values(settings.kinds).map(kind => kind.add)]
      for (const list of lists) {
        const at = list.findIndex(each => each.id === change.id)
        if (at >= 0) return void list.splice(at, 1)
      }
      throw new InvalidRuleError('No such rule')
    }
  }
}

export function changeApprovals(change: Change, patterns: Record<Kind, string[]>): ApprovalSettings {
  return locked(() => {
    const settings = readApprovals()
    apply(settings, change, patterns)
    write(settings)
    return settings
  })
}

/** Replace a broken approvals file with an empty one, keeping the broken one beside it. */
export function resetApprovals(): void {
  locked(() => {
    try {
      fs.copyFileSync(approvalsPath(), `${approvalsPath()}.broken`)
    } catch {
      // It could not be read, so there is nothing to keep.
    }
    write(empty())
  })
}
