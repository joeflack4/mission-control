/**
 * Claude Code Local Session Scanner
 *
 * Discovers and tracks local Claude Code sessions by scanning ~/.claude/projects/.
 * Each project directory contains JSONL session transcripts that record every
 * user message, assistant response, and tool call with timestamps and token usage.
 *
 * This module parses those JSONL files to extract:
 * - Session metadata (model, project, git branch, timestamps)
 * - Message counts (user, assistant, tool uses)
 * - Token usage and cost, sub-agents included (see claude-usage.ts for how it is counted)
 * - Activity status (active if last message < 5 minutes ago)
 */

import { createReadStream, readdirSync, statSync } from 'fs'
import { readFile } from 'fs/promises'
import { createInterface } from 'readline'
import { basename, join } from 'path'
import { config } from './config'
import { getDatabase } from './db'
import { logger } from './logger'
import { resolveSkills, scheduledTaskName, skillReader, type SkillFile } from './claude-skills'
import { attributeUsage, chargeResponses, toUsageRecord, type ChargedResponse, type TranscriptUsage, type UsageRecord } from './claude-usage'

// Skip JSONL files larger than this to avoid excessive I/O
const DEFAULT_MAX_SESSION_FILE_BYTES = 50 * 1024 * 1024 // 50 MB

function getEnvPositiveInt(key: string, defaultValue: number): number {
  const raw = process.env[key]
  if (!raw) return defaultValue

  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value > 0 ? value : defaultValue
}

// Like getEnvPositiveInt, but accepts 0 so a window can be explicitly disabled
// (0 = "no window", scan everything, matching pre-window behavior).
function getEnvNonNegativeInt(key: string, defaultValue: number): number {
  const raw = process.env[key]
  if (!raw) return defaultValue

  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= 0 ? value : defaultValue
}

const MAX_SESSION_FILE_BYTES = getEnvPositiveInt('MC_MAX_SESSION_FILE_BYTES', DEFAULT_MAX_SESSION_FILE_BYTES)

// Skip JSONL files whose mtime is older than this window, before they are
// even opened. The size cap above only bounds the largest file scanned per
// cycle; it does nothing about a project directory that accumulates
// thousands of small-enough files over months, which is the growth path
// that actually drives scan time up over time. Default 0 disables the
// window, preserving today's behavior for anyone not setting this.
const SESSION_SCAN_WINDOW_MS = getEnvNonNegativeInt('MC_SESSION_SCAN_WINDOW_MS', 0)

// "Active" window. Upstream default was 90 minutes which surfaced too many
// stale jsonls; 2 minutes was too tight (any pause >2 min in an active host
// CLI dropped the session out of "active"). 15 minutes covers normal think
// time between user prompts in a live `claude` session.
const ACTIVE_THRESHOLD_MS = 15 * 60 * 1000
const FUTURE_TOLERANCE_MS = 60 * 1000

interface SessionStats {
  sessionId: string
  projectSlug: string
  projectPath: string | null
  model: string | null
  gitBranch: string | null
  userMessages: number
  assistantMessages: number
  toolUses: number
  /** Prompt tokens including cache, plus sub-agents. */
  inputTokens: number
  outputTokens: number
  /** USD at API list prices, sub-agents included. */
  estimatedCost: number
  /** The part of `estimatedCost` spent by sub-agents. */
  subagentCost: number
  /** Tokens left out of `estimatedCost` because their model has no known price. */
  unpricedTokens: number
  firstMessageAt: string | null
  lastMessageAt: string | null
  lastUserPrompt: string | null
  isActive: boolean
}

/** What one transcript file says on its own, before usage is shared out between sessions. */
interface ParsedSessionFile {
  stats: Omit<SessionStats, 'inputTokens' | 'outputTokens' | 'estimatedCost' | 'subagentCost' | 'unpricedTokens' | 'isActive'>
  records: UsageRecord[]
  sidechainRecords: UsageRecord[]
  /** Set when the session is a scheduled run. */
  task: string | null
  lastActivityMs: number
}

interface JSONLEntry {
  type?: string
  sessionId?: string
  timestamp?: string
  isSidechain?: boolean
  gitBranch?: string
  cwd?: string
  message?: {
    id?: string
    role?: string
    content?: string | Array<{ type: string; text?: string; id?: string }>
    model?: string
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    }
  }
}

/** Parse a single JSONL file and extract session stats */
function clampTimestamp(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0
  const now = Date.now()
  if (ms > now + FUTURE_TOLERANCE_MS) return now
  return ms
}

// Track which oversized files we've already warned about to avoid log spam.
// scanClaudeSessions() runs every 30s; without this each big jsonl prints a
// WARN every cycle. Reset on process restart.
const warnedOversized = new Set<string>()

async function parseSessionFile(filePath: string, projectSlug: string, fileMtimeMs: number, fileSizeBytes: number): Promise<ParsedSessionFile | null> {
  try {
    if (fileSizeBytes > MAX_SESSION_FILE_BYTES) {
      if (!warnedOversized.has(filePath)) {
        warnedOversized.add(filePath)
        logger.info(
          { filePath, fileSizeBytes },
          'Skipping oversized Claude session file (logged once per process)',
        )
      }
      return null
    }

    // The file name is the session's own ID. The IDs inside can be another session's:
    // a fork starts with lines copied from the session it came from.
    const sessionId = basename(filePath, '.jsonl')
    let model: string | null = null
    let gitBranch: string | null = null
    let projectPath: string | null = null
    let userMessages = 0
    const assistantMessageIds = new Set<string>()
    const records: UsageRecord[] = []
    const sidechainRecords: UsageRecord[] = []
    let toolUses = 0
    let firstMessageAt: string | null = null
    let lastMessageAt: string | null = null
    let lastUserPrompt: string | null = null
    let hasLines = false
    let task: string | null = null
    let replied = false
    const readSkill = skillReader()
    const readSidechainSkill = skillReader()

    const rl = createInterface({
      input: createReadStream(filePath, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    })

    try {
      for await (const line of rl) {
        if (!line) continue
        hasLines = true

        let entry: JSONLEntry
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }

        if (!gitBranch && entry.gitBranch) {
          gitBranch = entry.gitBranch
        }

        if (!projectPath && entry.cwd) {
          projectPath = entry.cwd
        }

        if (entry.timestamp) {
          if (!firstMessageAt) firstMessageAt = entry.timestamp
          lastMessageAt = entry.timestamp
        }

        if (entry.isSidechain) {
          // Older Claude Code versions wrote sub-agent lines into the session's own file.
          const record = toUsageRecord(entry, `${filePath}#sidechain-${sidechainRecords.length}`)
          readSidechainSkill(entry, record)
          if (record) sidechainRecords.push(record)
          continue
        }

        if (entry.type === 'user' && entry.message) {
          // A run counts as scheduled only when that is how it began.
          if (!task && !replied) task = scheduledTaskName(entry)
          userMessages++
          const msg = entry.message
          if (typeof msg.content === 'string' && msg.content.length > 0) {
            lastUserPrompt = msg.content.slice(0, 500)
          }
        }

        if (entry.type === 'assistant' && entry.message) {
          // One response spans several lines, one per content block.
          const fallbackId = `${filePath}#${assistantMessageIds.size}`
          assistantMessageIds.add(entry.message.id || fallbackId)

          if (entry.message.model && entry.message.model !== '<synthetic>') {
            model = entry.message.model
          }

          const record = toUsageRecord(entry, fallbackId)
          readSkill(entry, record)
          if (record) {
            records.push(record)
            if (record.model !== '<synthetic>') replied = true
          }

          if (Array.isArray(entry.message.content)) {
            for (const block of entry.message.content) {
              if (block.type === 'tool_use') toolUses++
            }
          }
        }
      }
    } finally {
      rl.close()
    }

    if (!hasLines || (userMessages === 0 && assistantMessageIds.size === 0)) return null

    const parsedFirstMs = firstMessageAt ? clampTimestamp(new Date(firstMessageAt).getTime()) : 0
    const parsedLastMs = lastMessageAt ? clampTimestamp(new Date(lastMessageAt).getTime()) : 0
    const mtimeMs = clampTimestamp(fileMtimeMs)
    const effectiveLastMs = Math.max(parsedLastMs, mtimeMs)
    const effectiveFirstMs = parsedFirstMs || mtimeMs

    return {
      stats: {
        sessionId,
        projectSlug,
        projectPath,
        model,
        gitBranch,
        userMessages,
        assistantMessages: assistantMessageIds.size,
        toolUses,
        firstMessageAt: effectiveFirstMs ? new Date(effectiveFirstMs).toISOString() : null,
        lastMessageAt: effectiveLastMs ? new Date(effectiveLastMs).toISOString() : null,
        lastUserPrompt,
      },
      records,
      sidechainRecords,
      task,
      lastActivityMs: effectiveLastMs,
    }
  } catch (err) {
    logger.warn({ err, filePath }, 'Failed to parse Claude session file')
    return null
  }
}

// Transcripts are append-only and most never change again, so keep what each one said
// until its size or modification time moves.
const fileCache = new Map<string, { mtimeMs: number; size: number; value: unknown }>()

async function cached<T>(filePath: string, stat: { mtimeMs: number; size: number }, read: () => Promise<T | null>): Promise<T | null> {
  const hit = fileCache.get(filePath)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value as T
  const value = await read()
  // null means the read failed or the file has nothing yet, so try again next time.
  if (value !== null) fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value })
  return value
}

async function readSubagentUsage(filePath: string): Promise<UsageRecord[] | null> {
  const records: UsageRecord[] = []
  const readSkill = skillReader()
  const rl = createInterface({ input: createReadStream(filePath, { encoding: 'utf-8' }), crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      // "promptId" marks the sub-agent's instructions, which end a skill it loaded.
      if (!line.includes('"usage"') && !line.includes('"promptId"')) continue
      try {
        const entry = JSON.parse(line)
        const record = toUsageRecord(entry, `${filePath}#${records.length}`)
        readSkill(entry, record)
        if (record) records.push(record)
      } catch {
        continue
      }
    }
  } catch (err) {
    logger.warn({ err, filePath }, 'Failed to read Claude sub-agent file')
    return null
  } finally {
    rl.close()
  }
  return records
}

/** The tool call that started a sub-agent, as recorded beside its transcript. */
async function parentToolUse(subagentPath: string): Promise<string | null> {
  const metaPath = subagentPath.replace(/\.jsonl$/, '.meta.json')
  try {
    const meta = await cached(metaPath, statSync(metaPath), async () => {
      const { toolUseId } = JSON.parse(await readFile(metaPath, 'utf-8'))
      return { toolUseId: typeof toolUseId === 'string' ? toolUseId : null }
    })
    return meta?.toolUseId ?? null
  } catch {
    return null
  }
}

/** Sub-agent transcripts of one session, at any depth below its `subagents` folder. */
function listSubagentFiles(sessionDir: string): string[] {
  try {
    return readdirSync(join(sessionDir, 'subagents'), { withFileTypes: true, recursive: true })
      .filter(entry => entry.isFile() && /^agent-.+\.jsonl$/.test(entry.name))
      .map(entry => join(entry.parentPath, entry.name))
      .sort()
  } catch {
    return [] // no sub-agents
  }
}

/** Read every transcript (unchanged ones come from the cache). */
async function readTranscripts(): Promise<{ parsedFiles: ParsedSessionFile[]; usageFiles: TranscriptUsage[] }> {
  const none = { parsedFiles: [], usageFiles: [] }
  const claudeHome = config.claudeHome
  if (!claudeHome) return none

  const projectsDir = join(claudeHome, 'projects')
  let projectDirs: string[]
  try {
    projectDirs = readdirSync(projectsDir)
  } catch {
    return none // No projects directory — Claude Code not installed or never used
  }

  const parsedFiles: ParsedSessionFile[] = []
  const usageFiles: TranscriptUsage[] = []
  const seenFiles = new Set<string>()

  for (const projectSlug of projectDirs) {
    const projectDir = join(projectsDir, projectSlug)

    let stat
    try {
      stat = statSync(projectDir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue

    let files: string[]
    try {
      files = readdirSync(projectDir).filter(f => f.endsWith('.jsonl'))
    } catch {
      continue
    }

    for (const file of files) {
      const filePath = join(projectDir, file)
      let fileStat
      try {
        fileStat = statSync(filePath)
      } catch {
        continue // file disappeared between readdir and stat
      }
      if (SESSION_SCAN_WINDOW_MS > 0 && (Date.now() - fileStat.mtimeMs) > SESSION_SCAN_WINDOW_MS) {
        continue // outside the configured window, skip before opening/parsing
      }
      seenFiles.add(filePath)
      const parsed = await cached(filePath, fileStat, () =>
        parseSessionFile(filePath, projectSlug, fileStat.mtimeMs, fileStat.size))
      if (!parsed) continue
      parsedFiles.push(parsed)
      const { sessionId, projectPath } = parsed.stats
      const project = projectPath?.split(/[\\/]/).filter(Boolean).pop() || projectSlug
      const { task } = parsed
      usageFiles.push({ sessionId, project, task, subagent: false, records: parsed.records })
      usageFiles.push({ sessionId, project, task, subagent: true, records: parsed.sidechainRecords })
      const skillFiles: SkillFile[] = [
        { agent: null, parentToolUse: null, records: parsed.records },
        { agent: null, parentToolUse: null, records: parsed.sidechainRecords },
      ]

      for (const subagentPath of listSubagentFiles(join(projectDir, sessionId))) {
        try {
          const subagentStat = statSync(subagentPath)
          if (subagentStat.size > MAX_SESSION_FILE_BYTES) continue
          seenFiles.add(subagentPath)
          const records = await cached(subagentPath, subagentStat, () => readSubagentUsage(subagentPath))
          if (!records) continue
          seenFiles.add(subagentPath.replace(/\.jsonl$/, '.meta.json'))
          skillFiles.push({ agent: subagentPath, parentToolUse: await parentToolUse(subagentPath), records })
          usageFiles.push({ sessionId, project, task, subagent: true, records })
        } catch {
          continue // file disappeared between readdir and stat
        }
      }
      // Needs the whole session: a sub-agent's skill can come from the response that started it.
      resolveSkills(skillFiles)
    }
  }

  for (const filePath of fileCache.keys()) {
    if (!seenFiles.has(filePath)) fileCache.delete(filePath)
  }

  return { parsedFiles, usageFiles }
}

/** Every response in every transcript, each charged to exactly one session. */
export async function scanClaudeResponses(): Promise<ChargedResponse[]> {
  return chargeResponses((await readTranscripts()).usageFiles)
}

/** Scan all Claude Code projects and discover sessions */
export async function scanClaudeSessions(): Promise<SessionStats[]> {
  const { parsedFiles, usageFiles } = await readTranscripts()
  const usage = attributeUsage(usageFiles)
  const round = (usd: number) => Math.round(usd * 10000) / 10000
  return parsedFiles.map(({ stats, lastActivityMs }) => {
    const used = usage.get(stats.sessionId)
    return {
      ...stats,
      inputTokens: (used?.own.inputTokens ?? 0) + (used?.subagents.inputTokens ?? 0),
      outputTokens: (used?.own.outputTokens ?? 0) + (used?.subagents.outputTokens ?? 0),
      estimatedCost: round((used?.own.cost ?? 0) + (used?.subagents.cost ?? 0)),
      subagentCost: round(used?.subagents.cost ?? 0),
      unpricedTokens: (used?.own.unpricedTokens ?? 0) + (used?.subagents.unpricedTokens ?? 0),
      isActive: lastActivityMs > 0 && (Date.now() - lastActivityMs) < ACTIVE_THRESHOLD_MS,
    }
  })
}

// Throttle full disk scans — at most once per 30 seconds
let lastSyncAt = 0
let lastSyncResult: { ok: boolean; message: string } = { ok: true, message: 'Not yet scanned' }
const SYNC_THROTTLE_MS = 30_000

/** Scan and upsert sessions into the database (throttled to avoid repeated disk scans) */
export async function syncClaudeSessions(force = false): Promise<{ ok: boolean; message: string }> {
  const nowMs = Date.now()
  if (!force && lastSyncAt > 0 && (nowMs - lastSyncAt) < SYNC_THROTTLE_MS) {
    return lastSyncResult
  }
  try {
    const sessions = await scanClaudeSessions()
    if (sessions.length === 0) {
      lastSyncAt = Date.now()
      lastSyncResult = { ok: true, message: 'No Claude sessions found' }
      return lastSyncResult
    }

    const db = getDatabase()
    const nowSec = Math.floor(Date.now() / 1000)

    const upsert = db.prepare(`
      INSERT INTO claude_sessions (
        session_id, project_slug, project_path, model, git_branch,
        user_messages, assistant_messages, tool_uses,
        input_tokens, output_tokens, estimated_cost, subagent_cost, unpriced_tokens,
        first_message_at, last_message_at, last_user_prompt,
        is_active, scanned_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        model = excluded.model,
        git_branch = excluded.git_branch,
        user_messages = excluded.user_messages,
        assistant_messages = excluded.assistant_messages,
        tool_uses = excluded.tool_uses,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        estimated_cost = excluded.estimated_cost,
        subagent_cost = excluded.subagent_cost,
        unpriced_tokens = excluded.unpriced_tokens,
        last_message_at = excluded.last_message_at,
        last_user_prompt = excluded.last_user_prompt,
        is_active = excluded.is_active,
        scanned_at = excluded.scanned_at,
        updated_at = excluded.updated_at
    `)

    let upserted = 0
    let removed = 0
    db.transaction(() => {
      // Mark all sessions inactive before scanning
      db.prepare('UPDATE claude_sessions SET is_active = 0').run()

      for (const s of sessions) {
        upsert.run(
          s.sessionId, s.projectSlug, s.projectPath, s.model, s.gitBranch,
          s.userMessages, s.assistantMessages, s.toolUses,
          s.inputTokens, s.outputTokens, s.estimatedCost, s.subagentCost, s.unpricedTokens,
          s.firstMessageAt, s.lastMessageAt, s.lastUserPrompt,
          s.isActive ? 1 : 0, nowSec, nowSec,
        )
        upserted++
      }

      // Delete rows whose jsonl no longer exists on disk. Without this, removed
      // session files (manual cleanup, project rename, claude --resume that
      // creates a new id) leave phantom rows that the API still surfaces as
      // "Active" via the derivedActive mtime fallback.
      const liveIds = new Set(sessions.map(s => s.sessionId))
      const allRows = db.prepare('SELECT session_id FROM claude_sessions').all() as Array<{ session_id: string }>
      const del = db.prepare('DELETE FROM claude_sessions WHERE session_id = ?')
      for (const row of allRows) {
        if (!liveIds.has(row.session_id)) {
          del.run(row.session_id)
          removed++
        }
      }
    })()

    const active = sessions.filter(s => s.isActive).length
    lastSyncAt = Date.now()
    lastSyncResult = {
      ok: true,
      message: `Scanned ${upserted} session(s), ${active} active${removed ? `, removed ${removed} orphan(s)` : ''}`,
    }
    return lastSyncResult
  } catch (err: any) {
    logger.error({ err }, 'Claude session sync failed')
    lastSyncAt = Date.now()
    lastSyncResult = { ok: false, message: `Scan failed: ${err.message}` }
    return lastSyncResult
  }
}
