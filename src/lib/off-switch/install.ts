/**
 * Put the hook into Claude Code's user settings, and take it out again. Only ever when
 * someone asks: the change is shown first, the file is backed up, and every other byte of
 * it stays as it was.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { acquireFileLockSync, atomicReplaceFileSync } from '@/lib/atomic-file'
import { append, member, parseSpans, remove, type Node } from './json-edit'
import { installRecordPath, installedScriptPath, offSwitchDir, settingsPath, sourceScriptPath } from './paths'

export type HookState = 'installed' | 'outdated' | 'changed' | 'missing' | 'unreadable'
export type HookAction = 'install' | 'remove'

export interface HookStatus {
  state: HookState
  /** Whether Claude Code would run the hook now, as far as this file and disk show. */
  works: boolean
  /** `disableAllHooks` is set in the same file. */
  disabled: boolean
  settingsPath: string
  scriptPath: string
}

export interface Preview {
  action: HookAction
  settingsPath: string
  /** Changes when the file does; applying needs the one the preview was made from. */
  version: string
  changed: boolean
  lines: Array<{ sign: ' ' | '+' | '-'; text: string }>
}

export class SettingsError extends Error {
  constructor(message: string, readonly code: 'invalid' | 'stale' | 'failed') {
    super(message)
  }
}

interface Handler {
  type?: unknown
  command?: unknown
  args?: unknown
}
type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Claude Code must not need PATH to find Node, so the path is written out in full. */
export function nodePath(): string {
  // A link that survives Node upgrades is better than the versioned path behind it.
  for (const link of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    try {
      if (fs.realpathSync(link) === fs.realpathSync(process.execPath)) return link
    } catch {
      // Not there.
    }
  }
  return process.execPath
}

/** With `args`, no shell reads the command, so spaces and quotes in paths need no quoting. */
export const hookEntry = () => ({
  matcher: '*',
  hooks: [{ type: 'command', command: nodePath(), args: [installedScriptPath()], timeout: 5 }],
})

/** Ours: a handler that runs a copy of our script from an off-switch data folder. */
function isOurs(handler: Handler): boolean {
  const words = [handler?.command, ...(Array.isArray(handler?.args) ? handler.args : [])]
  return words.some(word => typeof word === 'string' && /[\\/]off-switch[\\/]off-switch\.mjs/.test(word))
}

const groupsOf = (settings: unknown): unknown[] => {
  const groups = isObject(settings) && isObject(settings.hooks) ? settings.hooks.PreToolUse : undefined
  return Array.isArray(groups) ? groups : []
}
const handlersOf = (group: unknown): Handler[] => (isObject(group) && Array.isArray(group.hooks) ? (group.hooks as Handler[]) : [])
const hasOurs = (group: unknown) => handlersOf(group).some(isOurs)

interface Settings {
  /** Where to write: the link's target, when settings.json is a link. */
  target: string
  /** Null when there is no file. */
  raw: string | null
  text: string
  data: Json
  bom: string
}

const versionOf = (raw: string | null) => (raw === null ? 'absent' : createHash('sha256').update(raw).digest('hex'))

function readSettings(): Settings {
  const file = settingsPath()
  let target = file
  let raw: string | null = null
  try {
    target = fs.realpathSync(file)
    raw = fs.readFileSync(target, 'utf8')
  } catch (err) {
    // A link to nothing is not the same as no file: writing would replace the link.
    const dangling = fs.lstatSync(file, { throwIfNoEntry: false })
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || dangling) {
      throw new SettingsError('settings.json cannot be read', 'invalid')
    }
  }
  const bom = raw?.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = raw === null || raw.trim() === '' ? '{}\n' : raw.slice(bom.length)
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new SettingsError('settings.json is not valid JSON. Fix it first; nothing was changed.', 'invalid')
  }
  const hooks = isObject(data) ? data.hooks : null
  const usable = isObject(data) && (hooks === undefined || (isObject(hooks) && (hooks.PreToolUse === undefined || Array.isArray(hooks.PreToolUse))))
  if (!usable) throw new SettingsError('settings.json has hooks in a shape this page does not know. Nothing was changed.', 'invalid')
  return { target, raw, text, data: data as Json, bom }
}

/** What this page added that was not there before, so that removing can undo it. */
interface InstallRecord {
  createdHooks: boolean
  createdPreToolUse: boolean
}

function readRecord(): InstallRecord {
  try {
    const record = JSON.parse(fs.readFileSync(installRecordPath(), 'utf8'))
    return { createdHooks: record.createdHooks === true, createdPreToolUse: record.createdPreToolUse === true }
  } catch {
    return { createdHooks: false, createdPreToolUse: false }
  }
}

/** Take every handler of ours out of the text, and any group that only held ours. */
function removeOurs(text: string, record: InstallRecord): string {
  const at = (node: Node, key: string) => node.children!.findLastIndex(child => child.key === key)
  for (;;) {
    const groups = groupsOf(JSON.parse(text))
    const groupAt = groups.findIndex(hasOurs)
    if (groupAt < 0) return text
    const root = parseSpans(text)
    const hooks = member(root, 'hooks')!
    const preToolUse = member(hooks, 'PreToolUse')!

    const handlers = handlersOf(groups[groupAt])
    if (!handlers.every(isOurs)) {
      const list = member(preToolUse.children![groupAt].value, 'hooks')!
      text = remove(text, list, handlers.findIndex(isOurs))
      continue
    }
    const onlyGroup = preToolUse.children!.length === 1
    if (onlyGroup && record.createdHooks && hooks.children!.length === 1) text = remove(text, root, at(root, 'hooks'))
    else if (onlyGroup && (record.createdPreToolUse || record.createdHooks)) text = remove(text, hooks, at(hooks, 'PreToolUse'))
    else text = remove(text, preToolUse, groupAt)
  }
}

/** The same removal on the parsed value, to check the text edit against. */
function expectedWithoutOurs(data: Json, record: InstallRecord): Json {
  const result = structuredClone(data)
  if (!groupsOf(result).some(hasOurs)) return result
  const hooks = result.hooks as Json
  const groups = (hooks.PreToolUse as unknown[]).flatMap(group => {
    if (!hasOurs(group)) return [group]
    const others = handlersOf(group).filter(handler => !isOurs(handler))
    return others.length > 0 ? [{ ...(group as Json), hooks: others }] : []
  })
  hooks.PreToolUse = groups
  if (groups.length === 0 && (record.createdPreToolUse || record.createdHooks)) delete hooks.PreToolUse
  if (Object.keys(hooks).length === 0 && record.createdHooks) delete result.hooks
  return result
}

const installedAsExpected = (data: Json) => {
  const ours = groupsOf(data).filter(hasOurs)
  return ours.length === 1 && isDeepStrictEqual(ours[0], hookEntry())
}

function plan(action: HookAction, settings: Settings) {
  const record = readRecord()
  let text = settings.text
  let expected: Json = settings.data
  let created = record

  if (action === 'remove') {
    text = removeOurs(text, record)
    expected = expectedWithoutOurs(settings.data, record)
  } else if (!installedAsExpected(settings.data)) {
    // Take out an old or edited entry of ours first, so there is only ever one.
    const had = groupsOf(settings.data).some(hasOurs)
    text = removeOurs(text, record)
    expected = expectedWithoutOurs(settings.data, record)
    const root = parseSpans(text)
    const hooks = member(root, 'hooks')
    const preToolUse = hooks && member(hooks, 'PreToolUse')
    // A replaced entry keeps the record of what the first install added.
    const removedOurContainers = had && (record.createdHooks || record.createdPreToolUse)
    created = removedOurContainers ? record : { createdHooks: !hooks, createdPreToolUse: !preToolUse }
    if (preToolUse) text = append(text, preToolUse, hookEntry())
    else if (hooks) text = append(text, hooks, [hookEntry()], 'PreToolUse')
    else text = append(text, root, { PreToolUse: [hookEntry()] }, 'hooks')

    const next = structuredClone(expected) as { hooks?: Record<string, unknown[]> }
    next.hooks ??= {}
    next.hooks.PreToolUse = [...(next.hooks.PreToolUse ?? []), hookEntry()]
    expected = next as Json
  }

  // The text edit must mean exactly what was intended, or nothing is written.
  if (!isDeepStrictEqual(JSON.parse(text), expected)) {
    throw new SettingsError('Could not work out a safe change to settings.json. Nothing was changed.', 'failed')
  }
  return { text, created, changed: text !== settings.text }
}

const SECRET = /((?:token|key|secret|password|authorization)[\w-]*"\s*:\s*")[^"]*/gi

/** The changed lines in full, with a little around them. Secrets in the rest are hidden. */
function diffLines(before: string, after: string): Preview['lines'] {
  const a = before.split('\n')
  const b = after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const around = (lines: string[]) => lines.map(text => ({ sign: ' ' as const, text: text.replace(SECRET, '$1••••') }))
  return [
    ...around(a.slice(Math.max(0, start - 3), start)),
    ...a.slice(start, a.length - end).map(text => ({ sign: '-' as const, text })),
    ...b.slice(start, b.length - end).map(text => ({ sign: '+' as const, text })),
    ...around(a.slice(a.length - end, a.length - end + 3)),
  ]
}

export function previewHook(action: HookAction): Preview {
  const settings = readSettings()
  const { text, changed } = plan(action, settings)
  return {
    action,
    settingsPath: settingsPath(),
    version: versionOf(settings.raw),
    changed,
    lines: changed ? diffLines(settings.text, text) : [],
  }
}

function copyScript() {
  const source = fs.readFileSync(sourceScriptPath(), 'utf8')
  fs.mkdirSync(offSwitchDir(), { recursive: true, mode: 0o700 })
  atomicReplaceFileSync(installedScriptPath(), source, 0o600)
}

/** Make the change that was previewed. Returns the backup's path, if there was a file. */
export function applyHook(action: HookAction, version: string): { backup: string | null; changed: boolean } {
  // The lock is a folder beside the file, so the folder must be there.
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true, mode: 0o700 })
  const release = acquireFileLockSync(settingsPath())
  try {
    const settings = readSettings()
    const stale = () => new SettingsError('settings.json changed since the preview. Look at the change again.', 'stale')
    if (versionOf(settings.raw) !== version) throw stale()
    const { text, created, changed } = plan(action, settings)
    // The script is in place before anything points at it.
    if (action === 'install') copyScript()

    let backup: string | null = null
    if (changed) {
      const mode = settings.raw === null ? 0o600 : fs.statSync(settings.target).mode & 0o777
      if (settings.raw !== null) {
        backup = `${settings.target}.mc-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`
        fs.writeFileSync(backup, settings.raw, { mode, flag: 'wx' })
        // Claude Code, or the person, may have written while the backup was made.
        if (versionOf(fs.readFileSync(settings.target, 'utf8')) !== version) throw stale()
      }
      atomicReplaceFileSync(settings.target, settings.bom + text, mode)
      fs.chmodSync(settings.target, mode)
      if (fs.readFileSync(settings.target, 'utf8') !== settings.bom + text) {
        throw new SettingsError('settings.json was not saved as expected. The backup has the old file.', 'failed')
      }
    }
    if (action === 'install') atomicReplaceFileSync(installRecordPath(), `${JSON.stringify(created)}\n`, 0o600)
    else fs.rmSync(installRecordPath(), { force: true })
    return { backup, changed }
  } finally {
    release()
  }
}

function scriptIsCurrent(): boolean {
  try {
    return fs.readFileSync(installedScriptPath(), 'utf8') === fs.readFileSync(sourceScriptPath(), 'utf8')
  } catch {
    return false
  }
}

export function hookStatus(): HookStatus {
  const base = { settingsPath: settingsPath(), scriptPath: installedScriptPath(), disabled: false }
  let data: Json
  try {
    data = readSettings().data
  } catch {
    return { ...base, state: 'unreadable', works: false }
  }
  const disabled = data.disableAllHooks === true
  const ours = groupsOf(data).flatMap(group => handlersOf(group).filter(isOurs).map(handler => ({ group, handler })))
  if (ours.length === 0) return { ...base, disabled, state: 'missing', works: false }

  // Would the entry still run our script, which is on disk, for every tool?
  const runs = ours.some(({ group, handler }) => {
    const matcher = (group as Json).matcher
    const script = Array.isArray(handler.args) ? handler.args[0] : undefined
    return (matcher === undefined || matcher === '' || matcher === '*') &&
      handler.type === 'command' &&
      typeof handler.command === 'string' && fs.existsSync(handler.command) &&
      script === installedScriptPath() && fs.existsSync(installedScriptPath()) &&
      !('if' in handler) && !('async' in handler)
  })
  const state: HookState = !installedAsExpected(data) ? 'changed' : scriptIsCurrent() ? 'installed' : 'outdated'
  return { ...base, disabled, state, works: runs && !disabled }
}

/** Run the installed script, as Claude Code would, with a made-up call. */
export function selfTestHook(): { ok: boolean; reason: 'notInstalled' | 'failed' | null } {
  if (!fs.existsSync(installedScriptPath())) return { ok: false, reason: 'notInstalled' }
  try {
    const out = execFileSync(nodePath(), [installedScriptPath(), '--self-test'], {
      input: JSON.stringify({ session_id: 'self-test', cwd: offSwitchDir(), hook_event_name: 'PreToolUse', tool_name: 'SelfTest', tool_input: {} }),
      timeout: 5000,
      encoding: 'utf8',
      env: {} as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const denied = JSON.parse(out).hookSpecificOutput?.permissionDecision === 'deny'
    return { ok: denied, reason: denied ? null : 'failed' }
  } catch {
    return { ok: false, reason: 'failed' }
  }
}
