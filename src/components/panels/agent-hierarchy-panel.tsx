'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { HookStatus } from '@/lib/off-switch/install'
import type { Rule } from '@/lib/off-switch/rules'
import { useMissionControl } from '@/store'
import { GroupedSessions, GroupMenu, GroupSettings, useAgentGroups } from './agent-groups'
import { OffSwitchSessionButton } from './off-switch-session-button'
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

function fmtUsd(n: number): string {
  return n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`
}

function costText(node: HierarchyNode): string {
  const usd = fmtUsd(node.costUsd)
  const estimate = usd.startsWith('<') ? usd : `~${usd}`
  if (node.unpricedTokens === 0) return node.costUsd > 0 ? estimate : '-'
  return node.costUsd > 0 ? `${estimate} + no price` : 'no price'
}

function costHint(node: HierarchyNode): string {
  const lines = [
    node.kind === 'session'
      ? 'Estimate at API list prices: this session and all of its sub-agents.'
      : 'Estimate at API list prices: this sub-agent only.',
  ]
  if (node.unpricedTokens > 0) lines.push(`${node.unpricedTokens.toLocaleString()} tokens are from a model with no known price.`)
  if (node.claudeCodeTotalUsd !== null) lines.push(`Claude Code's own total: ${fmtUsd(node.claudeCodeTotalUsd)}`)
  return lines.join('\n')
}

/** Present only for an admin, and only while the off switch's hook works. */
interface Switch {
  rules: Rule[]
  change: (body: object) => void
}

function NodeRow({ node, depth, now, offSwitch, menu }: { node: HierarchyNode; depth: number; now: number; offSwitch?: Switch | null; menu?: ReactNode }) {
  const [open, setOpen] = useState(false)
  const hasKids = node.children.length > 0
  return (
    <div>
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5 border-b border-border/40 text-sm"
        style={{ paddingLeft: (depth - 1) * 20 }}
        data-testid={`hierarchy-node-${node.id}`}
      >
        <div className="flex flex-1 items-center gap-2 min-w-[20rem]">
          {hasKids ? (
            <button
              type="button"
              className="w-5 shrink-0 rounded text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
              aria-label={`Sub-agents of ${node.name}`}
            >
              {open ? '▾' : '▸'}
            </button>
          ) : (
            <span className="w-5 shrink-0 text-center text-muted-foreground" aria-hidden="true">·</span>
          )}
          <span className="text-xs text-muted-foreground w-24 shrink-0 truncate">{node.kind === 'session' ? 'session' : (node.subagentType ?? 'sub-agent')}</span>
          <span className="font-medium truncate min-w-0" title={node.fullName}>{node.name}</span>
          <span className="font-mono text-xs text-muted-foreground shrink-0" title={node.id}>{node.id.slice(0, 8)}</span>
          <span className={`px-1.5 py-0.5 rounded text-xs shrink-0 ${STATUS_STYLE[node.status] ?? ''}`}>{node.status}</span>
          {node.unread && <span className="px-1.5 py-0.5 rounded text-xs shrink-0 bg-purple-500/20 text-purple-400" title="Agent replied and the session has been quiet for 5+ min (heuristic)">unread</span>}
          {node.needsInput && <span className="px-1.5 py-0.5 rounded text-xs shrink-0 bg-red-500/20 text-red-400 whitespace-nowrap">needs input</span>}
        </div>
        <div className="ml-auto flex flex-wrap justify-end items-center gap-x-4 text-xs text-muted-foreground whitespace-nowrap">
          <span>{node.model ?? '-'}</span>
          <span title={`in ${node.tokens.input} / out ${node.tokens.output} (shown). Cache read ${node.tokens.cacheRead.toLocaleString()} / cache write ${node.tokens.cacheCreate.toLocaleString()} (not counted)`}>
            {fmtTokens(node.tokens.total)} tok +{fmtTokens(node.tokens.cacheRead + node.tokens.cacheCreate)} cache
          </span>
          <span title={`Last request: ${(node.contextTokens ?? 0).toLocaleString()} tokens of a ${fmtTokens(node.contextLimit)} window`}>
            ctx {node.contextPercent === null ? '-' : `${node.contextPercent}%`}
          </span>
          <span title={costHint(node)}>{costText(node)}</span>
          <span>{fmtAgo(node.lastActivityAt, now)}</span>
          {menu}
          {offSwitch && node.kind === 'session' && (
            <OffSwitchSessionButton
              name={node.name}
              ruleId={offSwitch.rules.find((rule) => rule.kind === 'session' && rule.value === node.id)?.id ?? null}
              onStop={() => offSwitch.change({ action: 'stop', kind: 'session', value: node.id })}
              onResume={(id) => offSwitch.change({ action: 'resume', id })}
            />
          )}
        </div>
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

  const role = useMissionControl((state) => state.currentUser?.role)
  const isAdmin = role === 'admin'
  const canSort = isAdmin || role === 'operator'
  const { groups, load: loadGroups, change: changeGroups } = useAgentGroups(setError)
  const [rules, setRules] = useState<Rule[] | null>(null)

  const loadSwitch = useCallback(async () => {
    try {
      const state = await apiFetch<{ hook: HookStatus; rules: Rule[]; broken: boolean }>('/api/off-switch')
      setRules(state.hook.works && !state.broken ? state.rules : null)
    } catch {
      setRules(null)
    }
  }, [])

  const offSwitch = isAdmin && rules ? {
    rules,
    change: async (body: object) => {
      try {
        await apiFetch('/api/off-switch', { method: 'POST', body: JSON.stringify(body) })
        setError(null)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to change the off switch')
      }
      await loadSwitch()
    },
  } : null

  const load = useCallback(async () => {
    loadSwitch()
    loadGroups()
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
  }, [days, loadSwitch, loadGroups])

  useEffect(() => {
    load()
    const t = setInterval(load, 30_000)
    return () => clearInterval(t)
  }, [load])

  return (
    <div className="p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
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
            Unread is a heuristic. Costs are estimates at API list prices.
          </div>
          {canSort && groups && <GroupSettings groups={groups} change={changeGroups} />}
          {data.machines.map((m) => (
            <div key={m.id}>
              <div className="font-semibold py-1 border-b border-border">{m.name}</div>
              {m.sessions.length === 0 && <div className="text-sm text-muted-foreground py-2">No sessions in this window.</div>}
              <GroupedSessions
                sessions={m.sessions}
                groups={groups}
                row={(s) => (
                  <NodeRow key={s.id} node={s} depth={1} now={data.generatedAt} offSwitch={offSwitch}
                    menu={canSort && groups && <GroupMenu session={s} groups={groups} change={changeGroups} />} />
                )}
              />
            </div>
          ))}
        </>
      )}
    </div>
  )
}
