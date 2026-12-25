/**
 * Read and change the notifications file that the hooks on this computer read. Only the
 * keys the page knows are touched: every other byte of the file stays as it was. Nothing
 * else in the file ever leaves this module, and error messages never quote it.
 */

import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { acquireFileLockSync, atomicReplaceFileSync } from '@/lib/atomic-file'
import { append, member, parseSpans } from '@/lib/off-switch/json-edit'
import { DEFAULTS, KEYS, type FileProblem, type SettingName, type Settings } from './settings'

const MAX_BYTES = 256 * 1024

const MESSAGES: Record<FileProblem, string> = {
  unset: 'MC_NOTIFICATIONS_FILE is not set.',
  relative: 'MC_NOTIFICATIONS_FILE must be a full path.',
  missing: 'The notifications file does not exist.',
  notFile: 'The notifications file is not a regular file.',
  unreadable: 'The notifications file cannot be read.',
  tooLarge: 'The notifications file is too large.',
  invalid: 'The notifications file is not valid JSON.',
  wrongType: 'The notifications file has a value of the wrong type.',
  stale: 'The notifications file changed since the page was loaded.',
  busy: 'The notifications file is being changed. Try again.',
  failed: 'The notifications file could not be saved.',
}

export class NotificationsFileError extends Error {
  constructor(readonly problem: FileProblem, readonly key?: string) {
    super(key ? `${MESSAGES[problem]} (${key})` : MESSAGES[problem])
  }
}

// Keyed, so that the version can't be used to guess what else is in the file.
const versionKey = randomBytes(32)
const versionOf = (bytes: Buffer) => createHmac('sha256', versionKey).update(bytes).digest('hex')

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code

/** The file to read and write: the link's target, when the path is a link. */
function targetPath(): string {
  const configured = process.env.MC_NOTIFICATIONS_FILE
  if (!configured) throw new NotificationsFileError('unset')
  if (!path.isAbsolute(configured)) throw new NotificationsFileError('relative')
  try {
    return fs.realpathSync(configured)
  } catch (err) {
    throw new NotificationsFileError(codeOf(err) === 'ENOENT' ? 'missing' : 'unreadable')
  }
}

/** Look at the file and read it through the same open handle. */
function readBytes(target: string): { bytes: Buffer; mode: number } {
  let descriptor: number
  try {
    // Non-blocking, so that a pipe at this path can't hang the server.
    descriptor = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  } catch (err) {
    throw new NotificationsFileError(codeOf(err) === 'ENOENT' ? 'missing' : 'unreadable')
  }
  try {
    const stat = fs.fstatSync(descriptor)
    if (!stat.isFile()) throw new NotificationsFileError('notFile')
    if (stat.size > MAX_BYTES) throw new NotificationsFileError('tooLarge')
    return { bytes: fs.readFileSync(descriptor), mode: stat.mode & 0o777 }
  } finally {
    fs.closeSync(descriptor)
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isRightType = (name: SettingName, value: unknown) =>
  name === 'reserve_for_voice'
    ? Number.isSafeInteger(value) && (value as number) >= 0
    : typeof value === 'boolean'

function parse(bytes: Buffer): { bom: string; text: string; settings: Settings } {
  let decoded: string
  let parsed: unknown
  try {
    // Fatal: bytes that aren't UTF-8 would be changed when written back.
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    parsed = JSON.parse(decoded.replace(/^\uFEFF/, ''))
  } catch {
    throw new NotificationsFileError('invalid')
  }
  if (!isObject(parsed)) throw new NotificationsFileError('invalid')

  const settings: Settings = { ...DEFAULTS }
  for (const name of Object.keys(KEYS) as SettingName[]) {
    const [section, key] = KEYS[name]
    if (!Object.hasOwn(parsed, section)) continue
    const holder = parsed[section]
    if (!isObject(holder)) throw new NotificationsFileError('wrongType', section)
    if (!Object.hasOwn(holder, key)) continue
    if (!isRightType(name, holder[key])) throw new NotificationsFileError('wrongType', `${section}.${key}`)
    Object.assign(settings, { [name]: holder[key] })
  }
  const bom = decoded.startsWith('\uFEFF') ? '\uFEFF' : ''
  return { bom, text: decoded.slice(bom.length), settings }
}

/** The text with one known key set: its value replaced, or the key added. */
function withValue(text: string, name: SettingName, value: boolean | number): string {
  const [section, key] = KEYS[name]
  const root = parseSpans(text)
  const holder = member(root, section)
  if (!holder) return append(text, root, { [key]: value }, section)
  const node = member(holder, key)
  if (!node) return append(text, holder, value, key)
  return text.slice(0, node.start) + JSON.stringify(value) + text.slice(node.end)
}

export function readSettings(): { settings: Settings; version: string } {
  const { bytes } = readBytes(targetPath())
  return { settings: parse(bytes).settings, version: versionOf(bytes) }
}

/**
 * Write the values that differ from the file's. Returns those, under their names in the
 * file. `version` must be the one the page was loaded with.
 */
export function changeSettings(changes: Partial<Settings>, version: string): Record<string, boolean | number> {
  const target = targetPath()
  let release: () => void
  try {
    release = acquireFileLockSync(target)
  } catch (err) {
    throw new NotificationsFileError(codeOf(err) === 'EBUSY' ? 'busy' : 'failed')
  }
  try {
    const { bytes, mode } = readBytes(target)
    if (versionOf(bytes) !== version) throw new NotificationsFileError('stale')
    const current = parse(bytes)
    let text = current.text
    const changed: Record<string, boolean | number> = {}
    for (const name of Object.keys(KEYS) as SettingName[]) {
      const value = changes[name]
      if (value === undefined || value === current.settings[name]) continue
      text = withValue(text, name, value)
      changed[KEYS[name].join('.')] = value
    }
    if (Object.keys(changed).length > 0) {
      try {
        atomicReplaceFileSync(target, current.bom + text, mode)
        // The umask may have taken bits away from the new file.
        fs.chmodSync(target, mode)
      } catch {
        throw new NotificationsFileError('failed')
      }
    }
    return changed
  } finally {
    release()
  }
}
