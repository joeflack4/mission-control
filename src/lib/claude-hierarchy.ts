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
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

export type AgentStatus = 'running' | 'idle' | 'asleep' | 'finished'

export interface HierarchyNode {
  id: string
  kind: 'session' | 'subagent'
  /** Human title: custom title, agent name, spawn description or first prompt. */
  name: string
  sessionId: string
  project: string | null
  gitBranch: string | null
  model: string | null
  status: AgentStatus
  /** Waiting on the user (pending AskUserQuestion, or turn ended with a question). */
  needsInput: boolean
  /** Not derivable from transcripts; always null for now. */
  unread: boolean | null
  startedAt: number | null
  lastActivityAt: number | null
  messageCount: number
  tokens: { input: number; output: number; cacheRead: number; cacheCreate: number; total: number }
  /** Authoritative total from a cost-state record when present (main sessions). */
  costUsd: number | null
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
}

const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024
const RUNNING_MS = 2 * 60 * 1000
const IDLE_MS = 60 * 60 * 1000

interface Parsed {
  node: HierarchyNode
  spawns: Array<{ agentId: string; description: string | null; subagentType: string | null }>
  customTitle: string | null
  firstPrompt: string | null
}

function contextLimitFor(model: string | null): number {
  if (model && /1m/i.test(model)) return 1_000_000
  return 200_000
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

async function parseTranscript(
  filePath: string,
  base: { id: string; kind: 'session' | 'subagent'; sessionId: string },
  opts: Required<Pick<HierarchyOptions, 'now' | 'runningMs' | 'idleMs'>>,
): Promise<Parsed> {
  const stat = fs.statSync(filePath)
  const node: HierarchyNode = {
    id: base.id,
    kind: base.kind,
    name: base.id,
    sessionId: base.sessionId,
    project: null,
    gitBranch: null,
    model: null,
    status: 'asleep',
    needsInput: false,
    unread: null,
    startedAt: null,
    lastActivityAt: stat.mtimeMs,
    messageCount: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, total: 0 },
    costUsd: null,
    contextTokens: null,
    contextLimit: 200_000,
    contextPercent: null,
    subagentType: null,
    filePath,
    children: [],
  }
  const spawns: Parsed['spawns'] = []
  let customTitle: string | null = null
  let firstPrompt: string | null = null
  let lastTs: number | null = null
  let lastAssistant: { askUser: boolean; endTurnQuestion: boolean; hasToolUse: boolean } | null = null
  let sawUserAfterAssistant = false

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
    if (typeof o.timestamp === 'string') {
      const t = Date.parse(o.timestamp)
      if (Number.isFinite(t)) {
        if (node.startedAt === null || t < node.startedAt) node.startedAt = t
        if (lastTs === null || t > lastTs) lastTs = t
      }
    }
    if (typeof o.cwd === 'string' && !node.project) node.project = o.cwd
    if (typeof o.gitBranch === 'string' && o.gitBranch && !node.gitBranch) node.gitBranch = o.gitBranch

    if (type === 'custom-title' && typeof o.customTitle === 'string') customTitle = o.customTitle
    else if (type === 'agent-name' && typeof o.agentName === 'string' && !customTitle) customTitle = o.agentName
    else if (type === 'cost-state' && typeof o.totalCostUSD === 'number') node.costUsd = o.totalCostUSD

    const tur = o.toolUseResult
    if (tur && typeof tur === 'object' && typeof tur.agentId === 'string') {
      spawns.push({
        agentId: tur.agentId,
        description: typeof tur.description === 'string' ? tur.description : null,
        subagentType: typeof tur.subagent_type === 'string' ? tur.subagent_type : null,
      })
    }

    if (type === 'user' && o.message) {
      node.messageCount++
      const content = o.message.content
      const isToolResult = Array.isArray(content) && content.some((c: any) => c?.type === 'tool_result')
      if (!isToolResult && !o.isMeta && !firstPrompt) {
        const text = textOf(content).trim()
        if (text) firstPrompt = text.slice(0, 120)
      }
      if (lastAssistant) sawUserAfterAssistant = true
    } else if (type === 'assistant' && o.message) {
      node.messageCount++
      const m = o.message
      const model = typeof m.model === 'string' ? m.model : null
      if (model && model !== '<synthetic>') node.model = model
      const u = m.usage
      if (u && typeof u === 'object') {
        const inp = Number(u.input_tokens) || 0
        const out = Number(u.output_tokens) || 0
        const cr = Number(u.cache_read_input_tokens) || 0
        const cc = Number(u.cache_creation_input_tokens) || 0
        node.tokens.input += inp
        node.tokens.output += out
        node.tokens.cacheRead += cr
        node.tokens.cacheCreate += cc
        node.contextTokens = inp + cr + cc
      }
      const blocks: any[] = Array.isArray(m.content) ? m.content : []
      const askUser = blocks.some((b) => b?.type === 'tool_use' && (b.name === 'AskUserQuestion' || b.name === 'ExitPlanMode'))
      const hasToolUse = blocks.some((b) => b?.type === 'tool_use')
      const text = textOf(blocks).trim()
      lastAssistant = {
        askUser,
        hasToolUse,
        endTurnQuestion: m.stop_reason === 'end_turn' && text.endsWith('?'),
      }
      sawUserAfterAssistant = false
    }
  }

  node.tokens.total = node.tokens.input + node.tokens.output + node.tokens.cacheRead + node.tokens.cacheCreate
  if (lastTs !== null) node.lastActivityAt = Math.max(lastTs, 0) || stat.mtimeMs
  node.lastActivityAt = Math.max(node.lastActivityAt ?? 0, stat.mtimeMs)
  node.contextLimit = contextLimitFor(node.model)
  if (node.contextTokens !== null) {
    if (node.contextTokens > node.contextLimit) node.contextLimit = 1_000_000
    node.contextPercent = Math.round((node.contextTokens / node.contextLimit) * 1000) / 10
  }
  node.needsInput = !!lastAssistant && !sawUserAfterAssistant && (lastAssistant.askUser || lastAssistant.endTurnQuestion)

  const age = opts.now - (node.lastActivityAt ?? 0)
  node.status = age < opts.runningMs ? 'running' : age < opts.idleMs ? 'idle' : 'asleep'
  return { node, spawns, customTitle, firstPrompt }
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

function readJson(p: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export async function scanClaudeHierarchy(options: HierarchyOptions = {}): Promise<HierarchyResult> {
  const claudeHome = options.claudeHome ?? process.env.MC_CLAUDE_HOME ?? path.join(os.homedir(), '.claude')
  const now = options.now ?? Date.now()
  const windowMs = options.windowMs ?? 0
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const popts = { now, runningMs: options.runningMs ?? RUNNING_MS, idleMs: options.idleMs ?? IDLE_MS }
  const projectsDir = path.join(claudeHome, 'projects')
  const sessions: HierarchyNode[] = []

  let projectDirs: string[] = []
  try {
    projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(projectsDir, d.name))
  } catch {
    projectDirs = []
  }

  const fresh = (p: string) => {
    try {
      const st = fs.statSync(p)
      if (st.size > maxBytes) return false
      return windowMs <= 0 || now - st.mtimeMs <= windowMs
    } catch {
      return false
    }
  }

  for (const pd of projectDirs) {
    let names: string[] = []
    try {
      names = fs.readdirSync(pd)
    } catch {
      continue
    }
    for (const name of names.filter((n) => n.endsWith('.jsonl'))) {
      const sessionId = name.slice(0, -'.jsonl'.length)
      const mainFile = path.join(pd, name)
      const sessionDir = path.join(pd, sessionId)
      const subFiles = listFiles(path.join(sessionDir, 'subagents'), (n) => /^agent-.+\.jsonl$/.test(n))
      const anyFresh = fresh(mainFile) || subFiles.some(fresh)
      if (!anyFresh) continue

      const main = fresh(mainFile)
        ? await parseTranscript(mainFile, { id: sessionId, kind: 'session', sessionId }, popts)
        : null
      if (!main) continue
      const titleFile = readJson(path.join(sessionDir, 'custom-title.json'))
      const titleFromFile = typeof titleFile?.customTitle === 'string' ? titleFile.customTitle : null
      main.node.name = main.customTitle || titleFromFile || main.firstPrompt || sessionId

      const parsedSubs = new Map<string, Parsed>()
      for (const f of subFiles) {
        if (!fresh(f)) continue
        const agentId = path.basename(f).slice('agent-'.length, -'.jsonl'.length)
        const p = await parseTranscript(f, { id: agentId, kind: 'subagent', sessionId }, popts)
        const meta = readJson(f.replace(/\.jsonl$/, '.meta.json'))
        if (meta?.finished === true) p.node.status = 'finished'
        parsedSubs.set(agentId, p)
      }

      // Link children using spawn records from any transcript in this session.
      const attached = new Set<string>()
      const link = (parent: Parsed) => {
        for (const s of parent.spawns) {
          const child = parsedSubs.get(s.agentId)
          if (!child || attached.has(s.agentId)) continue
          attached.add(s.agentId)
          child.node.name = s.description || child.customTitle || child.firstPrompt || child.node.id
          child.node.subagentType = s.subagentType
          parent.node.children.push(child.node)
        }
      }
      link(main)
      // Deterministic order so nested links resolve in one pass per level.
      for (let i = 0; i < parsedSubs.size; i++) {
        for (const p of parsedSubs.values()) {
          if (attached.has(p.node.id)) link(p)
        }
      }
      for (const [id, p] of parsedSubs) {
        if (attached.has(id)) continue
        p.node.name = p.customTitle || p.firstPrompt || id
        main.node.children.push(p.node)
      }
      const sortRec = (n: HierarchyNode) => {
        n.children.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
        n.children.forEach(sortRec)
      }
      sortRec(main.node)
      // A session with a live sub-agent is at least idle.
      const anyRunning = (n: HierarchyNode): boolean => n.children.some((c) => c.status === 'running' || anyRunning(c))
      if (main.node.status === 'asleep' && anyRunning(main.node)) main.node.status = 'idle'
      sessions.push(main.node)
    }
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

  const name = options.machineName ?? os.hostname()
  return {
    generatedAt: now,
    machines: [{ id: 'local', name: `${name} (this PC)`, kind: 'local', sessions }],
    totals: { sessions: sessions.length, subagents, running, needsInput },
  }
}
