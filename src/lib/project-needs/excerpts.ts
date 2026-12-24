/**
 * What a running agent was last asked and last said, so that Claude can describe its work
 * in a sentence. Only for agents of this computer; for others the title has to do.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '@/lib/config'

const TAIL_BYTES = 300_000
const MAX_TEXT = 900

/** Where the Claude desktop app keeps a record of each session, as the skill looks for them. */
function recordRoots(): string[] {
  const own = process.env.PROJECT_NEEDS_SESSIONS
  if (own) return fs.existsSync(own) ? [own] : []
  const list = (dir: string) => { try { return fs.readdirSync(dir).map(name => path.join(dir, name)) } catch { return [] } }
  const home = os.homedir()
  const apps = [path.join(home, 'Library/Application Support'), path.join(home, 'AppData/Local'), path.join(home, 'AppData/Roaming')]
    .flatMap(list).filter(dir => path.basename(dir).startsWith('Claude'))
  return [...apps, ...apps.flatMap(list)].map(dir => path.join(dir, 'claude-code-sessions')).filter(dir => fs.existsSync(dir))
}

/** The transcript's name for each of these app sessions. */
function transcriptIds(wanted: Set<string>): Map<string, string> {
  const found = new Map<string, string>()
  for (const root of recordRoots()) {
    for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
      const id = path.basename(entry, '.json')
      if (!wanted.has(id) || !entry.endsWith('.json')) continue
      try {
        const record = JSON.parse(fs.readFileSync(path.join(root, entry), 'utf8')) as { cliSessionId?: unknown }
        if (typeof record.cliSessionId === 'string' && /^[\w-]{1,80}$/.test(record.cliSessionId)) found.set(id, record.cliSessionId)
      } catch { /* A record being written. The title has to do. */ }
    }
  }
  return found
}

function transcriptFile(id: string): string | null {
  const projects = path.join(config.claudeHome, 'projects')
  try {
    return fs.readdirSync(projects).map(dir => path.join(projects, dir, `${id}.jsonl`)).find(file => fs.existsSync(file)) ?? null
  } catch {
    return null
  }
}

function tail(file: string): string[] {
  const handle = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(handle)
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    fs.readSync(handle, buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n')
    // The first line is cut unless the whole file was read.
    return length < size ? lines.slice(1) : lines
  } finally {
    fs.closeSync(handle)
  }
}

export interface Excerpt { asked: string; said: string }

function excerpt(file: string): Excerpt {
  let asked = ''
  let said = ''
  for (const line of tail(file)) {
    let entry: { type?: string; isSidechain?: boolean; isMeta?: boolean; message?: { content?: unknown } }
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.isSidechain || entry.isMeta || (entry.type !== 'user' && entry.type !== 'assistant')) continue
    const content = entry.message?.content
    const words = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ') : ''
    const plain = words.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/\s+/g, ' ').trim()
    if (!plain) continue
    if (entry.type === 'user') asked = plain
    else said = plain
  }
  return { asked: asked.slice(0, MAX_TEXT), said: said.slice(-MAX_TEXT) }
}

/** By app session ID. Agents that can't be read are left out. */
export function readExcerpts(ids: string[]): Map<string, Excerpt> {
  const excerpts = new Map<string, Excerpt>()
  if (ids.length === 0) return excerpts
  for (const [id, transcript] of transcriptIds(new Set(ids))) {
    try {
      const file = transcriptFile(transcript)
      if (file) excerpts.set(id, excerpt(file))
    } catch { /* The title has to do. */ }
  }
  return excerpts
}
