'use client'

import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { HierarchyNode, HierarchyResult } from '@/lib/claude-hierarchy'

const STATUS_STYLE: Record<string, string> = {
  running: 'bg-green-500/20 text-green-400',
  idle: 'bg-yellow-500/20 text-yellow-400',
  asleep: 'bg-zinc-500/20 text-zinc-400',
  finished: 'bg-blue-500/20 text-blue-400',
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function fmtAgo(ts: number | null, now: number): string {
  if (!ts) return '-'
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function NodeRow({ node, depth, now }: { node: HierarchyNode; depth: number; now: number }) {
  const [open, setOpen] = useState(depth < 1)
  const hasKids = node.children.length > 0
  return (
    <div>
      <div
        className="flex items-center gap-2 py-1.5 border-b border-border/40 text-sm"
        style={{ paddingLeft: depth * 20 }}
        data-testid={`hierarchy-node-${node.id}`}
      >
        <button
          type="button"
          className="w-5 text-muted-foreground"
          onClick={() => setOpen((o) => !o)}
          aria-label={open ? 'Collapse' : 'Expand'}
          disabled={!hasKids}
        >
          {hasKids ? (open ? '▾' : '▸') : '·'}
        </button>
        <span className="text-xs text-muted-foreground w-16 shrink-0">{node.kind === 'session' ? 'session' : (node.subagentType ?? 'sub-agent')}</span>
        <span className="font-medium truncate max-w-[28rem]" title={node.fullName}>{node.name}</span>
        <span className="font-mono text-xs text-muted-foreground truncate max-w-[10rem]" title={node.id}>{node.id.slice(0, 8)}</span>
        <span className={`px-1.5 py-0.5 rounded text-xs ${STATUS_STYLE[node.status] ?? ''}`}>{node.status}</span>
        {node.unread && <span className="px-1.5 py-0.5 rounded text-xs bg-purple-500/20 text-purple-300" title="Agent replied and the session has been quiet for 5+ min (heuristic)">unread</span>}
        {node.needsInput &&<span className="px-1.5 py-0.5 rounded text-xs bg-red-500/20 text-red-400">needs input</span>}
        <span className="ml-auto flex items-center gap-4 text-xs text-muted-foreground whitespace-nowrap">
          <span>{node.model ?? '-'}</span>
          <span title={`in ${node.tokens.input} / out ${node.tokens.output} (shown). Cache read ${node.tokens.cacheRead.toLocaleString()} / cache write ${node.tokens.cacheCreate.toLocaleString()} (not counted)`}>
            {fmtTokens(node.tokens.total)} tok <span className="opacity-60">+{fmtTokens(node.tokens.cacheRead + node.tokens.cacheCreate)} cache</span>
          </span>
          <span title={`Last request: ${node.contextTokens ?? 0} tokens of ${node.contextLimit} window`}>
            ctx {node.contextPercent === null ? '-' : `${node.contextPercent}%`}
          </span>
          <span title={node.costUsd === null ? 'Estimated from token usage and the price table' : 'Reported by Claude Code (session total incl. sub-agents)'}>
            {node.costUsd !== null ? `$${node.costUsd.toFixed(2)}` : node.costEstimateUsd > 0 ? `~$${node.costEstimateUsd.toFixed(2)}` : ''}
          </span>
          <span>{fmtAgo(node.lastActivityAt, now)}</span>
        </span>
      </div>
      {open && node.children.map((c) => <NodeRow key={c.id} node={c} depth={depth + 1} now={now} />)}
    </div>
  )
}

export function AgentHierarchyPanel() {
  const [data, setData] = useState<HierarchyResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [days, setDays] = useState(14)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await apiFetch<HierarchyResult>(`/api/claude/hierarchy?days=${days}`)
      setData(res)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }, [days])

  useEffect(() => {
    load()
    const t = setInterval(load, 30_000)
    return () => clearInterval(t)
  }, [load])

  return (
    <div className="p-4 space-y-3">
      <div className="flex items-center gap-3">
        <h2 className="text-lg font-semibold">Agent Tree</h2>
        <span className="text-xs text-muted-foreground">machine &gt; sessions &gt; sub-agents (read-only, from local Claude Code transcripts)</span>
        <div className="ml-auto flex items-center gap-2 text-sm">
          <label htmlFor="hier-days">Last</label>
          <select id="hier-days" className="bg-background border border-border rounded px-1 py-0.5" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={1}>1 day</option>
            <option value={3}>3 days</option>
            <option value={14}>14 days</option>
            <option value={60}>60 days</option>
            <option value={0}>all</option>
          </select>
          <button type="button" className="px-2 py-0.5 border border-border rounded" onClick={load} disabled={loading}>
            {loading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </div>
      {error && <div className="text-sm text-red-400">{error}</div>}
      {data && (
        <>
          <div className="text-xs text-muted-foreground">
            {data.totals.sessions} sessions, {data.totals.subagents} sub-agents, {data.totals.running} running, {data.totals.needsInput} need input.
            Unread is a heuristic. Mac, cloud and Duet sources are not available yet.
          </div>
          {data.machines.map((m) => (
            <div key={m.id}>
              <div className="font-semibold py-1 border-b border-border">{m.name}</div>
              {m.sessions.length === 0 && <div className="text-sm text-muted-foreground py-2">No sessions in this window.</div>}
              {m.sessions.map((s) => (
                <NodeRow key={s.id} node={s} depth={1} now={data.generatedAt} />
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  )
}
