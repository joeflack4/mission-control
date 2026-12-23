/**
 * Claims that Claude Code sessions made about finished work, and what checking found.
 *
 * Reading transcripts is local. Checking contacts GitHub and the pages an agent named,
 * so it only runs when someone asks for it.
 */

import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { config } from '@/lib/config'
import { getDatabase } from '@/lib/db'
import { runCommand } from '@/lib/command'
import { logger } from '@/lib/logger'
import { checkClaim, defaultDeps, type CheckDeps, type ClaimResult } from './check'
import { extractClaims, targetKey, type ClaimKind, type ClaimTarget } from './extract'

const MAX_FILE_BYTES = 100 * 1024 * 1024
const MAX_CHECKS_PER_RUN = 200
const PARALLEL_CHECKS = 4
const MAX_REPOS_PER_COMMIT = 12

export interface FoundClaim {
  id: string
  sessionId: string
  cwd: string | null
  kind: ClaimKind
  target: ClaimTarget
  sentence: string
  claimedAt: number
  /** Repos it may be about when the sentence doesn't say, likeliest first. */
  mentionedRepos: string[]
}

export interface ClaimRow {
  id: string
  session_id: string
  cwd: string | null
  kind: ClaimKind
  target: string
  mentioned_repos: string
  sentence: string
  claimed_at: number
  result: ClaimResult | null
  reason: string | null
  evidence_url: string | null
  checked_at: number | null
  dismissed: number
}

interface FinalMessage {
  text: string
  at: number
  cwd: string | null
}

const GITHUB_REPO = /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)/g
const NUMBERED_LINK = /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/(pull|issues)\/(\d+)/g

function reposIn(text: string): string[] {
  return [...new Set([...text.matchAll(GITHUB_REPO)].map(m => m[1].replace(/\.git$/, '')))]
}

/** The agent's last message of each turn. Lines copied from another session are skipped. */
export function readFinalMessages(transcript: string, sessionId: string): FinalMessage[] {
  const messages: FinalMessage[] = []
  for (const line of transcript.split('\n')) {
    if (!line.includes('"end_turn"')) continue
    let entry: any
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.type !== 'assistant' || entry.isSidechain || entry.sessionId !== sessionId) continue
    if (entry.message?.stop_reason !== 'end_turn' || !Array.isArray(entry.message.content)) continue
    const text = entry.message.content
      .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
      .map((block: any) => block.text)
      .join('\n')
    const at = Date.parse(entry.timestamp)
    if (text && Number.isFinite(at)) messages.push({ text, at, cwd: typeof entry.cwd === 'string' ? entry.cwd : null })
  }
  return messages
}

/** Claims of one session. A claim repeated later in the session counts once, at its first mention. */
export function findSessionClaims(messages: FinalMessage[], sessionId: string): FoundClaim[] {
  // Links elsewhere in the session hint at which repo a bare "PR 12" is in.
  const linkedRepos = new Map<string, Set<string>>()
  for (const { text } of messages) {
    for (const [, repo, type, number] of text.matchAll(NUMBERED_LINK)) {
      const key = `${type}/${number}`
      if (!linkedRepos.has(key)) linkedRepos.set(key, new Set())
      linkedRepos.get(key)!.add(repo)
    }
  }
  const sessionRepos = [...new Set(messages.flatMap(m => reposIn(m.text)))]

  const claims = new Map<string, FoundClaim>()
  for (const message of messages) {
    for (const claim of extractClaims(message.text)) {
      const { target } = claim
      const linked = linkedRepos.get(`${claim.kind.startsWith('issue_') ? 'issues' : 'pull'}/${target.number}`)
      const key = targetKey(claim.kind, target)
      if (claims.has(key)) continue
      claims.set(key, {
        id: createHash('sha256').update(`${sessionId}|${key}`).digest('hex').slice(0, 24),
        sessionId,
        cwd: message.cwd,
        kind: claim.kind,
        target,
        sentence: claim.sentence,
        claimedAt: message.at,
        mentionedRepos: target.number !== undefined
          ? [...(linked ?? [])]
          : [...new Set([...reposIn(message.text), ...sessionRepos])],
      })
    }
  }
  return [...claims.values()]
}

const fileCache = new Map<string, { mtimeMs: number; size: number; claims: FoundClaim[] }>()

export async function scanClaims(claudeHome = config.claudeHome): Promise<{ claims: FoundClaim[]; sessionIds: Set<string> }> {
  const claims: FoundClaim[] = []
  const sessionIds = new Set<string>()
  const projectsDir = join(claudeHome, 'projects')
  for (const project of await readdir(projectsDir).catch(() => [] as string[])) {
    for (const file of await readdir(join(projectsDir, project)).catch(() => [] as string[])) {
      if (!file.endsWith('.jsonl')) continue
      const filePath = join(projectsDir, project, file)
      try {
        const info = await stat(filePath)
        if (info.size > MAX_FILE_BYTES) continue
        const sessionId = basename(file, '.jsonl')
        let hit = fileCache.get(filePath)
        if (!hit || hit.mtimeMs !== info.mtimeMs || hit.size !== info.size) {
          const messages = readFinalMessages(await readFile(filePath, 'utf8'), sessionId)
          hit = { mtimeMs: info.mtimeMs, size: info.size, claims: findSessionClaims(messages, sessionId) }
          fileCache.set(filePath, hit)
        }
        sessionIds.add(sessionId)
        claims.push(...hit.claims)
      } catch (err) {
        logger.warn({ err, filePath }, 'Could not read a transcript for claims')
      }
    }
  }
  return { claims, sessionIds }
}

/** Bring the table in line with the transcripts. Claims of deleted transcripts are kept. */
export async function syncClaims(): Promise<void> {
  const { claims, sessionIds } = await scanClaims()
  const db = getDatabase()
  const insert = db.prepare(`
    INSERT INTO claude_claims (id, session_id, cwd, kind, target, mentioned_repos, sentence, claimed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET mentioned_repos = excluded.mentioned_repos, sentence = excluded.sentence
    WHERE claude_claims.mentioned_repos IS NOT excluded.mentioned_repos OR claude_claims.sentence IS NOT excluded.sentence
  `)
  const remove = db.prepare('DELETE FROM claude_claims WHERE id = ?')
  db.transaction(() => {
    const found = new Set(claims.map(c => c.id))
    for (const c of claims) {
      insert.run(c.id, c.sessionId, c.cwd, c.kind, JSON.stringify(c.target), JSON.stringify(c.mentionedRepos), c.sentence, c.claimedAt)
    }
    // The finder may have improved since a claim was stored.
    for (const row of db.prepare('SELECT id, session_id FROM claude_claims').all() as Array<{ id: string; session_id: string }>) {
      if (sessionIds.has(row.session_id) && !found.has(row.id)) remove.run(row.id)
    }
  })()
}

/** GitHub repo of a folder, or of its nearest parent that still exists (worktrees get deleted). */
async function repoOfFolder(folder: string): Promise<string | null> {
  let dir = folder
  while (!existsSync(dir)) {
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  try {
    const { stdout } = await runCommand('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeoutMs: 5_000 })
    return /github\.com[/:]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\s*$/.exec(stdout)?.[1] ?? null
  } catch {
    return null
  }
}

let running: Promise<number> | null = null

/** Check claims that aren't settled yet: new ones first, then the longest since a check. Returns how many were checked. */
export function checkOpenClaims(deps: CheckDeps = defaultDeps()): Promise<number> {
  running ??= runChecks(deps).finally(() => { running = null })
  return running
}

async function runChecks(deps: CheckDeps): Promise<number> {
  await syncClaims()
  const db = getDatabase()
  const rows = db.prepare(`
    SELECT * FROM claude_claims
    WHERE dismissed = 0 AND (result IS NULL OR result = 'unchecked')
    ORDER BY checked_at IS NOT NULL, checked_at, claimed_at DESC
    LIMIT ?
  `).all(MAX_CHECKS_PER_RUN) as ClaimRow[]
  const save = db.prepare('UPDATE claude_claims SET result = ?, reason = ?, evidence_url = ?, checked_at = ? WHERE id = ?')

  const folderRepos = new Map<string, Promise<string | null>>()
  const knownRepos = [...new Set(rows.flatMap(row => {
    const { repo } = JSON.parse(row.target) as ClaimTarget
    return [...(repo ? [repo] : []), ...(JSON.parse(row.mentioned_repos) as string[])]
  }))]
  const queue = [...rows]
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      let folderRepo: string | null = null
      if (row.cwd) {
        if (!folderRepos.has(row.cwd)) folderRepos.set(row.cwd, repoOfFolder(row.cwd))
        folderRepo = await folderRepos.get(row.cwd)!
      }
      const mentioned = JSON.parse(row.mentioned_repos) as string[]
      const target = JSON.parse(row.target) as ClaimTarget
      const outcome = await checkClaim({
        kind: row.kind,
        target,
        claimedAt: row.claimed_at,
        cwd: row.cwd,
        // A hash belongs to one repo, so finding it anywhere settles it. A number doesn't,
        // so only the likeliest repo is tried.
        repoCandidates: target.sha
          ? [...new Set([...mentioned, ...(folderRepo ? [folderRepo] : []), ...knownRepos])].slice(0, MAX_REPOS_PER_COMMIT)
          : [...(mentioned.length === 1 ? mentioned : []), ...(folderRepo ? [folderRepo] : [])].slice(0, 1),
      }, deps)
      save.run(outcome.result, outcome.reason, outcome.evidenceUrl, deps.now(), row.id)
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_CHECKS }, worker))
  return rows.length
}

export interface ClaimSummary {
  /** Claims found, without the ones marked as not a claim. */
  total: number
  confirmed: number
  contradicted: number
  /** Checked, but the check couldn't settle it. */
  unchecked: number
  /** Not checked yet. */
  waiting: number
  dismissed: number
}

export function listClaims(sinceMs: number): { claims: ClaimRow[]; summary: ClaimSummary } {
  const claims = getDatabase()
    .prepare('SELECT * FROM claude_claims WHERE claimed_at >= ? ORDER BY claimed_at DESC')
    .all(sinceMs) as ClaimRow[]
  const count = (test: (c: ClaimRow) => boolean) => claims.filter(test).length
  return {
    claims,
    summary: {
      total: count(c => !c.dismissed),
      confirmed: count(c => !c.dismissed && c.result === 'confirmed'),
      contradicted: count(c => !c.dismissed && c.result === 'contradicted'),
      unchecked: count(c => !c.dismissed && c.result === 'unchecked'),
      waiting: count(c => !c.dismissed && c.result === null),
      dismissed: count(c => c.dismissed === 1),
    },
  }
}

export function setClaimDismissed(id: string, dismissed: boolean): boolean {
  return getDatabase().prepare('UPDATE claude_claims SET dismissed = ? WHERE id = ?').run(dismissed ? 1 : 0, id).changes > 0
}
