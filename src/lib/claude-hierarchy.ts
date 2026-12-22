/**
 * Claude Code agent hierarchy scanner (read-only).
 *
 * Builds machine -> sessions -> sub-agents -> nested sub-agents from the local
 * transcript layout used by Claude Code:
 *
 *   <claudeHome>/projects/<encoded-cwd>/<sessionId>.jsonl                  main session
 *   <claudeHome>/projects/<encoded-cwd>/<sessionId>/subagents/agent-<id>.jsonl   sub-agent transcript
 *   <claudeHome>/projects/<encoded-cwd>/<sessionId>/subagents/agent-<id>.meta.json
 *   <claudeHome>/projects/<encoded-cwd>/<sessionId>/custom-title.json
 *
 * Parent links come from `toolUseResult.agentId` entries in the spawning
 * transcript (main session or another sub-agent), which makes nesting work at any
 * depth. Sub-agent files nobody references are attached to their session root.
 *
 * Cost is counted as claude-usage.ts counts it: once per API response, and lines a
 * forked session copied from another session stay with that session.
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { toUsageRecord, type UsageRecord } from '@/lib/claude-usage'
import { config } from '@/lib/config'
import { calculateClaudeUsageCost, findClaudePricing } from '@/lib/token-pricing'

export type AgentStatus = 'running' | 'idle' | 'asleep' | 'finished'

export interface HierarchyNode {
  id: string
  kind: 'session' | 'subagent'
  /** Human title (cleaned, <= ~60 chars): custom title, agent name, spawn description or first prompt. */
  name: string
  /** Untruncated source of `name` (for tooltips). */
  fullName: string
  /** A title someone set (custom title or agent name), never taken from a prompt. Sessions only. */
  explicitTitle: string | null
  sessionId: string
  project: string | null
  gitBranch: string | null
  model: string | null
  status: AgentStatus
  /** Waiting on the user (pending AskUserQuestion, or turn ended with a question). */
  needsInput: boolean
  /**
   * Best-effort "unread" heuristic (sessions only; null for sub-agents). True when the
   * last real (non tool-result) user message is older than the last assistant message,
   * that assistant message finished its turn (stop_reason end_turn, no pending tool
   * use), and the transcript has been quiet for UNREAD_QUIET_MS. Transcripts record no
   * read receipts, so this means "agent replied and you probably haven't answered".
   */
  unread: boolean | null
  startedAt: number | null
  lastActivityAt: number | null
  messageCount: number
  /** Deduplicated per API message. `total` = input + output only; cache is reported separately. */
  tokens: { input: number; output: number; cacheRead: number; cacheCreate: number; total: number }
  /**
   * USD at API list prices. A session: its own responses plus all of its sub-agents'.
   * A sub-agent: its own. Leaves out responses counted in `unpricedTokens`.
   */
  costUsd: number
  /** Tokens (of the same responses as `costUsd`) from models with no known price. */
  unpricedTokens: number
  /** The total in this session's own cost-state record. Forks inherit their parent's. */
  claudeCodeTotalUsd: number | null
  /** Tokens in the last request context (input + cache read + cache create). */
  contextTokens: number | null
  contextLimit: number
  contextPercent: number | null
  subagentType: string | null
  filePath: string
  children: HierarchyNode[]
}

export interface HierarchyMachine {
  id: string
  name: string
  kind: 'local'
  sessions: HierarchyNode[]
}

export interface HierarchyResult {
  generatedAt: number
  machines: HierarchyMachine[]
  totals: { sessions: number; subagents: number; running: number; needsInput: number }
}

export interface HierarchyOptions {
  claudeHome?: string
  machineName?: string
  now?: number
  /** Skip transcript files not modified within this many ms (0 = no limit). */
  windowMs?: number
  maxFileBytes?: number
  runningMs?: number
  idleMs?: number
  unreadQuietMs?: number
}

const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024
const RUNNING_MS = 2 * 60 * 1000
const IDLE_MS = 60 * 60 * 1000
const UNREAD_QUIET_MS = 5 * 60 * 1000
const TITLE_MAX = 60

/** What one transcript file says on its own. Cached, so nothing may modify it. */
interface ParsedFile {
  /** `sessionId` of the first line that has one. Differs from the file's own in a copy. */
  firstSessionId: string | null
  records: readonly UsageRecord[]
  /** Older Claude Code versions wrote sub-agent lines into the session's own file. */
  sidechainRecords: readonly UsageRecord[]
  spawns: ReadonlyArray<{ agentId: string; description: string | null; subagentType: string | null }>
  customTitle: string | null
  firstPrompt: string | null
  project: string | null
  gitBranch: string | null
  model: string | null
  startedAt: number | null
  lastTs: number | null
  messageCount: number
  contextTokens: number | null
  needsInput: boolean
  /** The last response ended its turn after the last real user message. */
  awaitsReading: boolean
  claudeCodeTotalUsd: number | null
}

interface LastResponse {
  id: string
  askUser: boolean
  hasToolUse: boolean
  endTurn: boolean
  text: string
  at: number | null
}

interface TranscriptFile {
  path: string
  mtimeMs: number
  size: number
}

/** Clean raw prompt text into a short title: slash-command tags become "/cmd args", other tags are stripped. */
export function cleanTitle(raw: string, max = TITLE_MAX): string {
  let t = raw
  const cmd = /<command-name>\s*([^<]*?)\s*<\/command-name>/i.exec(t)
  if (cmd) {
    const args = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/i.exec(t)
    t = `${cmd[1]} ${args ? args[1] : ''}`
  }
  t = t.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: string }).text ?? '') : ''))
      .join(' ')
  }
  return ''
}

/**
 * Context window of a model: 1M for Claude 4.6 and later (Haiku 5.5 included), 200k for
 * older and unknown ones. https://platform.claude.com/docs/en/build-with-claude/context-windows
 */
export function contextWindowFor(model: string | null): number {
  if (!model) return 200_000
  if (/\[1m\]/i.test(model)) return 1_000_000
  if (!findClaudePricing(model)) return 200_000
  const version = /claude-[a-z]+-(\d+)(?:-(\d{1,2})(?!\d))?/i.exec(model)
  if (!version) return 200_000
  const major = Number(version[1])
  return major > 4 || (major === 4 && Number(version[2] ?? 0) >= 6) ? 1_000_000 : 200_000
}

async function parseTranscript(filePath: string, sessionId: string): Promise<ParsedFile> {
  const parsed: Omit<ParsedFile, 'records' | 'sidechainRecords' | 'spawns'> = {
    firstSessionId: null,
    customTitle: null,
    firstPrompt: null,
    project: null,
    gitBranch: null,
    model: null,
    startedAt: null,
    lastTs: null,
    messageCount: 0,
    contextTokens: null,
    needsInput: false,
    awaitsReading: false,
    claudeCodeTotalUsd: null,
  }
  const spawns: Array<ParsedFile['spawns'][number]> = []
  // One response spans several lines, one per content block, each repeating its usage.
  const records = new Map<string, UsageRecord>()
  const sidechain = new Map<string, UsageRecord>()
  const assistantIds = new Set<string>()
  let userMessages = 0
  let anon = 0
  let last = null as LastResponse | null
  let userAfterAssistant = false
  let lastRealUserTs: number | null = null

  const rl = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line || line.charCodeAt(0) !== 123) continue
    // Cheap skip of very large bookkeeping rows we never read.
    if (line.startsWith('{"type":"api-request') || line.startsWith('{"type":"data-flow')) continue
    let o: Record<string, any>
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const type = o.type as string | undefined
    const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
    const ts = Number.isFinite(at) ? at : null
    if (ts !== null) {
      if (parsed.startedAt === null || ts < parsed.startedAt) parsed.startedAt = ts
      if (parsed.lastTs === null || ts > parsed.lastTs) parsed.lastTs = ts
    }
    if (!parsed.firstSessionId && typeof o.sessionId === 'string') parsed.firstSessionId = o.sessionId
    if (typeof o.cwd === 'string' && !parsed.project) parsed.project = o.cwd
    if (typeof o.gitBranch === 'string' && o.gitBranch && !parsed.gitBranch) parsed.gitBranch = o.gitBranch

    if (type === 'custom-title' && typeof o.customTitle === 'string') parsed.customTitle = o.customTitle
    else if (type === 'agent-name' && typeof o.agentName === 'string' && !parsed.customTitle) parsed.customTitle = o.agentName
    else if (
      type === 'cost-state' &&
      typeof o.totalCostUSD === 'number' &&
      (typeof o.sessionId !== 'string' || o.sessionId === sessionId)
    ) {
      // Resumed sessions copy the parent's cost-state row (it carries the parent's
      // sessionId); only trust rows that belong to this session.
      parsed.claudeCodeTotalUsd = o.totalCostUSD
    }

    const tur = o.toolUseResult
    if (tur && typeof tur === 'object' && typeof tur.agentId === 'string') {
      spawns.push({
        agentId: tur.agentId,
        description: typeof tur.description === 'string' ? tur.description : null,
        subagentType: typeof tur.agentType === 'string' ? tur.agentType : null,
      })
    }

    // In a sub-agent's own file every line is a sidechain line; in a session's file
    // they belong to a sub-agent and say nothing about the session itself.
    if (o.isSidechain === true && !o.agentId) {
      const record = toUsageRecord(o, `${filePath}#sidechain-${anon++}`)
      if (record) sidechain.set(record.id, record)
      continue
    }

    if (type === 'user' && o.message) {
      userMessages++
      const content = o.message.content
      const isToolResult = Array.isArray(content) && content.some((c: any) => c?.type === 'tool_result')
      if (!isToolResult && !o.isMeta) {
        const text = textOf(content).trim()
        if (text && !parsed.firstPrompt) parsed.firstPrompt = text.slice(0, 600)
        if (ts !== null) lastRealUserTs = ts
      }
      if (last) userAfterAssistant = true
    } else if (type === 'assistant' && o.message) {
      const m = o.message
      const fallbackId = `${filePath}#${anon++}`
      const id: string = typeof m.id === 'string' && m.id ? m.id : fallbackId
      assistantIds.add(id)
      const synthetic = m.model === '<synthetic>'
      if (typeof m.model === 'string' && m.model && !synthetic) parsed.model = m.model
      const record = toUsageRecord(o, fallbackId)
      if (record && !synthetic) {
        records.set(record.id, record)
        // Context = the last request's prompt: fresh input, cache read and cache write.
        parsed.contextTokens = record.usage.input + record.usage.cacheRead + record.usage.cacheWrite
      }
      const blocks: any[] = Array.isArray(m.content) ? m.content : []
      const previous = last?.id === id ? last : null
      last = {
        id,
        askUser: !!previous?.askUser || blocks.some((b) => b?.type === 'tool_use' && (b.name === 'AskUserQuestion' || b.name === 'ExitPlanMode')),
        hasToolUse: !!previous?.hasToolUse || blocks.some((b) => b?.type === 'tool_use'),
        endTurn: m.stop_reason === 'end_turn',
        text: textOf(blocks).trim() || previous?.text || '',
        at: ts,
      }
      userAfterAssistant = false
    }
  }

  parsed.messageCount = userMessages + assistantIds.size
  if (last) {
    parsed.needsInput = !userAfterAssistant && (last.askUser || (last.endTurn && last.text.endsWith('?')))
    parsed.awaitsReading = last.at !== null && last.endTurn && !last.hasToolUse && (lastRealUserTs === null || last.at > lastRealUserTs)
  }
  return { ...parsed, records: [...records.values()], sidechainRecords: [...sidechain.values()], spawns }
}

// Transcripts are append-only and most never change again, so keep what each one said
// until its size or modification time moves.
const fileCache = new Map<string, { mtimeMs: number; size: number; value: ParsedFile }>()

async function cachedTranscript(file: TranscriptFile, sessionId: string): Promise<ParsedFile | null> {
  const hit = fileCache.get(file.path)
  if (hit && hit.mtimeMs === file.mtimeMs && hit.size === file.size) return hit.value
  try {
    const value = await parseTranscript(file.path, sessionId)
    fileCache.set(file.path, { mtimeMs: file.mtimeMs, size: file.size, value })
    return value
  } catch {
    return null // file disappeared or became unreadable
  }
}

function setName(n: HierarchyNode, raw: string) {
  n.fullName = cleanTitle(raw, Infinity) || raw
  n.name = cleanTitle(raw)
}

function listFiles(dir: string, pred: (name: string) => boolean): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (pred(e.name)) out.push(p)
    }
  }
  walk(dir)
  return out
}

function statFile(filePath: string): TranscriptFile | null {
  try {
    const st = fs.statSync(filePath)
    return { path: filePath, mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

function readJson(p: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

interface SessionFiles {
  id: string
  dir: string
  main: TranscriptFile
  subs: Map<string, TranscriptFile>
}

/** Every session transcript on disk and its sub-agent files. Reads no contents. */
function discover(projectsDir: string): SessionFiles[] {
  let projectDirs: string[] = []
  try {
    projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(projectsDir, d.name))
  } catch {
    return []
  }
  const found: SessionFiles[] = []
  for (const pd of projectDirs) {
    let names: string[] = []
    try {
      names = fs.readdirSync(pd)
    } catch {
      continue
    }
    for (const name of names.filter((n) => n.endsWith('.jsonl'))) {
      const id = name.slice(0, -'.jsonl'.length)
      const main = statFile(path.join(pd, name))
      if (!main) continue
      const dir = path.join(pd, id)
      const subs = new Map<string, TranscriptFile>()
      for (const f of listFiles(path.join(dir, 'subagents'), (n) => /^agent-.+\.jsonl$/.test(n))) {
        const file = statFile(f)
        if (file) subs.set(path.basename(f).slice('agent-'.length, -'.jsonl'.length), file)
      }
      found.push({ id, dir, main, subs })
    }
  }
  return found
}

interface LoadedSession {
  files: SessionFiles
  main: ParsedFile
  subs: Map<string, ParsedFile>
}

/**
 * Give every response to one transcript. A line naming another session is a copy made
 * by a fork: it counts only when that session's transcript is gone, and then once.
 */
function chargeResponses(loaded: LoadedSession[], sessionIds: Set<string>): Map<readonly UsageRecord[], UsageRecord[]> {
  const owners = new Map<string, { list: readonly UsageRecord[]; record: UsageRecord }>()
  const copies: Array<{ list: readonly UsageRecord[]; record: UsageRecord }> = []
  for (const s of loaded) {
    const lists = [s.main.records, s.main.sidechainRecords, ...[...s.subs.values()].map((p) => p.records)]
    for (const list of lists) {
      for (const record of list) {
        if (record.sessionId === null || record.sessionId === s.files.id) owners.set(record.id, { list, record })
        else if (!sessionIds.has(record.sessionId)) copies.push({ list, record })
      }
    }
  }
  for (const copy of copies) if (!owners.has(copy.record.id)) owners.set(copy.record.id, copy)

  const charged = new Map<readonly UsageRecord[], UsageRecord[]>()
  for (const { list, record } of owners.values()) {
    const own = charged.get(list)
    if (own) own.push(record)
    else charged.set(list, [record])
  }
  return charged
}

function addUsage(node: HierarchyNode, records: UsageRecord[]) {
  for (const { model, usage, at } of records) {
    const cost = calculateClaudeUsageCost(model ?? '', usage, at)
    if (cost === null) node.unpricedTokens += usage.input + usage.cacheRead + usage.cacheWrite + usage.output
    else node.costUsd += cost
  }
}

function addTokens(node: HierarchyNode, records: UsageRecord[]) {
  for (const { usage } of records) {
    node.tokens.input += usage.input
    node.tokens.output += usage.output
    node.tokens.cacheRead += usage.cacheRead
    node.tokens.cacheCreate += usage.cacheWrite
  }
  node.tokens.total = node.tokens.input + node.tokens.output
}

interface Times {
  now: number
  runningMs: number
  idleMs: number
  unreadQuietMs: number
}

/** A new node from a cached parse. Everything that depends on the current time is worked out here. */
function buildNode(
  base: { id: string; kind: 'session' | 'subagent'; sessionId: string },
  parsed: ParsedFile,
  file: TranscriptFile,
  records: UsageRecord[],
  times: Times,
): HierarchyNode {
  const lastActivityAt = Math.max(parsed.lastTs ?? 0, file.mtimeMs)
  const age = times.now - lastActivityAt
  let contextLimit = contextWindowFor(parsed.model)
  if (parsed.contextTokens !== null && parsed.contextTokens > contextLimit) contextLimit = 1_000_000
  const node: HierarchyNode = {
    ...base,
    name: base.id,
    fullName: base.id,
    explicitTitle: null,
    project: parsed.project,
    gitBranch: parsed.gitBranch,
    model: parsed.model,
    status: age < times.runningMs ? 'running' : age < times.idleMs ? 'idle' : 'asleep',
    needsInput: parsed.needsInput,
    unread: base.kind === 'session' ? parsed.awaitsReading && age >= times.unreadQuietMs : null,
    startedAt: parsed.startedAt,
    lastActivityAt,
    messageCount: parsed.messageCount,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, total: 0 },
    costUsd: 0,
    unpricedTokens: 0,
    claudeCodeTotalUsd: base.kind === 'session' ? parsed.claudeCodeTotalUsd : null,
    contextTokens: parsed.contextTokens,
    contextLimit,
    contextPercent: parsed.contextTokens === null ? null : Math.round((parsed.contextTokens / contextLimit) * 1000) / 10,
    subagentType: null,
    filePath: file.path,
    children: [],
  }
  addTokens(node, records)
  addUsage(node, records)
  return node
}

export async function scanClaudeHierarchy(options: HierarchyOptions = {}): Promise<HierarchyResult> {
  const claudeHome = options.claudeHome ?? config.claudeHome
  const now = options.now ?? Date.now()
  const windowMs = options.windowMs ?? 0
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const times: Times = { now, runningMs: options.runningMs ?? RUNNING_MS, idleMs: options.idleMs ?? IDLE_MS, unreadQuietMs: options.unreadQuietMs ?? UNREAD_QUIET_MS }
  const projectsDir = path.join(claudeHome, 'projects')

  const found = discover(projectsDir)
  const onDisk = new Set(found.flatMap((s) => [s.main.path, ...[...s.subs.values()].map((f) => f.path)]))
  for (const key of fileCache.keys()) {
    if (key.startsWith(projectsDir + path.sep) && !onDisk.has(key)) fileCache.delete(key)
  }

  const inWindow = (f: TranscriptFile) => windowMs <= 0 || now - f.mtimeMs <= windowMs
  const loaded: LoadedSession[] = []
  for (const files of found) {
    if (files.main.size > maxBytes) continue
    if (!inWindow(files.main) && ![...files.subs.values()].some(inWindow)) continue
    const main = await cachedTranscript(files.main, files.id)
    if (!main) continue
    // All sub-agents are read, so that a session's cost does not depend on the window.
    const subs = new Map<string, ParsedFile>()
    for (const [agentId, file] of files.subs) {
      if (file.size > maxBytes) continue
      const parsed = await cachedTranscript(file, files.id)
      if (parsed) subs.set(agentId, parsed)
    }
    loaded.push({ files, main, subs })
  }

  const byId = new Map(found.map((s) => [s.id, s]))
  const charged = chargeResponses(loaded, new Set(byId.keys()))
  const chargedTo = (list: readonly UsageRecord[]) => charged.get(list) ?? []

  // A fork or resume copies sub-agent files. Show each agent once: under the session it
  // was copied from, or failing that the earliest-started session that has it.
  const shownAgents = new Set<string>()
  const sessions: HierarchyNode[] = []
  for (const { files, main, subs } of [...loaded].sort((a, b) => (a.main.startedAt ?? 0) - (b.main.startedAt ?? 0) || a.files.id.localeCompare(b.files.id))) {
    const sessionId = files.id
    const root = buildNode({ id: sessionId, kind: 'session', sessionId }, main, files.main, chargedTo(main.records), times)
    addUsage(root, chargedTo(main.sidechainRecords))
    const titleFile = readJson(path.join(files.dir, 'custom-title.json'))
    const titleFromFile = typeof titleFile?.customTitle === 'string' ? titleFile.customTitle : null
    root.explicitTitle = main.customTitle || titleFromFile
    setName(root, root.explicitTitle || main.firstPrompt || sessionId)

    const shown = new Map<string, { node: HierarchyNode; parsed: ParsedFile; meta: Record<string, any> | null }>()
    for (const [agentId, parsed] of subs) {
      const file = files.subs.get(agentId)!
      const records = chargedTo(parsed.records)
      addUsage(root, records)
      const origin = parsed.firstSessionId
      const copiedFromElsewhere = origin !== null && origin !== sessionId && byId.get(origin)?.subs.has(agentId)
      if (!inWindow(file) || copiedFromElsewhere || shownAgents.has(agentId)) continue
      shownAgents.add(agentId)
      const node = buildNode({ id: agentId, kind: 'subagent', sessionId }, parsed, file, records, times)
      const meta = readJson(file.path.replace(/\.jsonl$/, '.meta.json'))
      if (meta?.finished === true) node.status = 'finished'
      if (typeof meta?.agentType === 'string') node.subagentType = meta.agentType
      shown.set(agentId, { node, parsed, meta })
    }

    // Link children using spawn records from any transcript in this session.
    const attached = new Set<string>()
    const link = (parent: HierarchyNode, parsed: ParsedFile) => {
      for (const s of parsed.spawns) {
        const child = shown.get(s.agentId)
        if (!child || attached.has(s.agentId) || child.node === parent) continue
        attached.add(s.agentId)
        setName(child.node, s.description || child.meta?.description || child.parsed.customTitle || child.parsed.firstPrompt || s.agentId)
        child.node.subagentType ??= s.subagentType
        parent.children.push(child.node)
      }
    }
    link(root, main)
    // Repeat so nested links resolve at any depth.
    for (let i = 0; i < shown.size; i++) {
      for (const p of shown.values()) {
        if (attached.has(p.node.id)) link(p.node, p.parsed)
      }
    }
    for (const [id, p] of shown) {
      if (attached.has(id)) continue
      setName(p.node, p.meta?.description || p.parsed.customTitle || p.parsed.firstPrompt || id)
      root.children.push(p.node)
    }
    const finish = (n: HierarchyNode) => {
      n.costUsd = Math.round(n.costUsd * 10000) / 10000
      n.children.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
      n.children.forEach(finish)
    }
    finish(root)
    // A session with a live sub-agent is at least idle.
    const anyRunning = (n: HierarchyNode): boolean => n.children.some((c) => c.status === 'running' || anyRunning(c))
    if (root.status === 'asleep' && anyRunning(root)) root.status = 'idle'
    sessions.push(root)
  }

  sessions.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))

  let subagents = 0
  let running = 0
  let needsInput = 0
  const count = (n: HierarchyNode) => {
    if (n.kind === 'subagent') subagents++
    if (n.status === 'running') running++
    if (n.needsInput) needsInput++
    n.children.forEach(count)
  }
  sessions.forEach(count)

  return {
    generatedAt: now,
    machines: [{ id: 'local', name: options.machineName ?? config.machineName, kind: 'local', sessions }],
    totals: { sessions: sessions.length, subagents, running, needsInput },
  }
}
