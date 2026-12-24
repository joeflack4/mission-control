/**
 * Build what would be sent, from the app's own counting: claude-sessions.ts for responses
 * and sessions, claude-hierarchy.ts for titles and status, and the claims table. Nothing
 * here reads a transcript itself.
 *
 * Every field is picked by name and cleaned. Prompts, replies, commands, file contents,
 * paths, user names and environment values have no field to go in.
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { syncClaims, type ClaimRow } from '@/lib/claims'
import { cleanTitle, scanClaudeHierarchy, type HierarchyNode } from '@/lib/claude-hierarchy'
import { scanClaudeResponses, scanClaudeSessions } from '@/lib/claude-sessions'
import { config } from '@/lib/config'
import { getDatabase } from '@/lib/db'
import { hashed, nameOf, oneLine, sessionIdOf, skillNameOf, timeOf, whole } from './clean'
import {
  CLAIM_KINDS, CLAIM_RESULTS, MAX_NAME, MAX_REASON, MAX_TITLE, hasPath, isGitHubLink, redactPaths,
  type SyncClaim, type SyncResponse, type SyncSession,
} from './schema'

export interface SyncItems {
  sessions: SyncSession[]
  responses: SyncResponse[]
  claims: SyncClaim[]
}

/** A response without an ID of its own gets one made from the file's path, which must not leave. */
const responseIdOf = (raw: string) => (/^[A-Za-z0-9_.:-]{1,120}$/.test(raw) ? raw : hashed(raw))

function titleOf(node: HierarchyNode | undefined): string | null {
  if (!node?.explicitTitle) return null
  return oneLine(redactPaths(cleanTitle(node.explicitTitle, Infinity)), MAX_TITLE) || null
}

/** The last folder name. Null for a home folder, whose name is the user's. */
function projectOf(path: string | null): string | null {
  if (!path) return null
  const trimmed = path.replace(/[/\\]+$/, '')
  if (trimmed === homedir() || /^(?:[A-Za-z]:)?[/\\](?:Users|home)[/\\][^/\\]+$/.test(trimmed)) return null
  return oneLine(trimmed.split(/[/\\]/).pop() ?? '', MAX_NAME) || null
}

const descendants = (node: HierarchyNode): number => node.children.reduce((sum, child) => sum + 1 + descendants(child), 0)

async function collectSessions(): Promise<SyncSession[]> {
  const stats = await scanClaudeSessions()
  const tree = await scanClaudeHierarchy({ claudeHome: config.claudeHome })
  const nodes = new Map(tree.machines.flatMap(machine => machine.sessions).map(node => [node.id, node]))
  return stats.map(s => {
    const node = nodes.get(s.sessionId)
    const startedAt = s.firstMessageAt ? Date.parse(s.firstMessageAt) : NaN
    const lastAt = node?.lastActivityAt ?? (s.lastMessageAt ? Date.parse(s.lastMessageAt) : NaN)
    return {
      id: sessionIdOf(s.sessionId),
      title: titleOf(node),
      project: projectOf(s.projectPath),
      model: nameOf(s.model),
      startedAt: Number.isFinite(startedAt) ? timeOf(startedAt) : null,
      lastActivityAt: Number.isFinite(lastAt) ? timeOf(lastAt) : null,
      status: node?.status ?? 'asleep',
      subagents: node ? descendants(node) : 0,
      needsInput: node?.needsInput === true,
      unread: node?.unread === true,
    }
  })
}

async function collectResponses(): Promise<SyncResponse[]> {
  const responses = new Map<string, SyncResponse>()
  for (const { sessionId, subagent, task, record } of await scanClaudeResponses()) {
    const u = record.usage
    // Claude Code's placeholder replies used nothing.
    if (u.input + u.output + u.cacheRead + u.cacheWrite + u.webSearches === 0) continue
    const id = responseIdOf(record.id)
    responses.set(id, {
      id,
      sessionId: sessionIdOf(sessionId),
      subagent,
      at: timeOf(record.at),
      model: nameOf(record.model),
      usage: {
        input: whole(u.input),
        output: whole(u.output),
        cacheRead: whole(u.cacheRead),
        cacheWrite: whole(u.cacheWrite),
        cacheWrite1h: whole(u.cacheWrite1h),
        webSearches: Math.min(whole(u.webSearches), 1_000_000),
        fast: u.fast === true,
        usOnly: u.usOnly === true,
      },
      skill: skillNameOf(record.skill),
      task: nameOf(task),
    })
  }
  return [...responses.values()]
}

async function collectClaims(): Promise<SyncClaim[]> {
  await syncClaims()
  // Not the sentence, the folder or what the claim was about.
  const rows = getDatabase()
    .prepare('SELECT id, session_id, kind, result, claimed_at, reason, evidence_url, dismissed FROM claude_claims ORDER BY claimed_at, id')
    .all() as Array<Pick<ClaimRow, 'id' | 'session_id' | 'kind' | 'result' | 'claimed_at' | 'reason' | 'evidence_url' | 'dismissed'>>
  return rows
    .filter(row => (CLAIM_KINDS as readonly string[]).includes(row.kind))
    .map(row => {
      // The checker's reasons are its own sentences with repo names; drop one that has a path anyway.
      const reason = row.reason && !hasPath(row.reason) && !row.reason.includes('\\') ? oneLine(row.reason, MAX_REASON) : ''
      const link = row.evidence_url
      return {
        id: row.id,
        sessionId: sessionIdOf(row.session_id),
        kind: row.kind,
        result: row.result && (CLAIM_RESULTS as readonly string[]).includes(row.result) ? row.result : null,
        claimedAt: timeOf(row.claimed_at),
        reason: reason || null,
        evidenceUrl: link && link.length <= MAX_REASON && isGitHubLink(link) ? link : null,
        dismissed: row.dismissed === 1,
      }
    })
}

export async function collectItems(): Promise<SyncItems> {
  return {
    sessions: await collectSessions(),
    responses: await collectResponses(),
    claims: await collectClaims(),
  }
}
