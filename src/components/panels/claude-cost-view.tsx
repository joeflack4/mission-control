'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Loader } from '@/components/ui/loader'
import { Button } from '@/components/ui/button'
import type { ClaudeUsageReport } from '@/lib/claude-usage-report'

/** Rows shown in the model and project lists; the rest are added up as "Other". */
const MAX_ROWS = 8

function formatUsd(locale: string, usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return '$' + usd.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const formatCount = (locale: string, value: number) =>
  value.toLocaleString(locale, { notation: 'compact', maximumFractionDigits: 1 })

/** `YYYY-MM-DD` as a short date, without shifting it into the browser's time zone. */
function formatDay(locale: string, date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
}

function Tile({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="bg-card border border-border rounded-lg p-5">
      <div className="text-3xl font-bold text-foreground break-words">{value}</div>
      <div className="text-sm text-muted-foreground">{label}</div>
      {detail && <div className="text-xs text-muted-foreground mt-1">{detail}</div>}
    </div>
  )
}

/** Ranked bars, one colour, each with its amount beside it. */
function CostList({ title, rows }: { title: string; rows: Array<{ key: string; label: string; detail?: string; cost: number }> }) {
  const locale = useLocale()
  const t = useTranslations('costTracker.claude')
  const rest = rows.slice(MAX_ROWS)
  const shown = rest.length === 0 ? rows : [
    ...rows.slice(0, MAX_ROWS),
    { key: ' other', label: t('other', { count: rest.length }), cost: rest.reduce((sum, row) => sum + row.cost, 0) },
  ]
  const max = Math.max(...shown.map(row => row.cost), 0)

  return (
    <div className="bg-card border border-border rounded-lg p-6">
      <h2 className="text-xl font-semibold mb-4">{title}</h2>
      <ul className="space-y-3">
        {shown.map(row => (
          <li key={row.key}>
            <div className="flex items-baseline justify-between gap-3 text-sm mb-1">
              <span className="min-w-0 truncate text-foreground" title={row.label}>
                {row.label}
                {row.detail && <span className="text-xs text-muted-foreground ml-2">{row.detail}</span>}
              </span>
              <span className="shrink-0 font-medium text-foreground tabular-nums">{formatUsd(locale, row.cost)}</span>
            </div>
            <div className="h-2 w-full rounded-sm bg-secondary">
              <div className="h-2 rounded-r bg-primary" style={{ width: `${max > 0 ? (row.cost / max) * 100 : 0}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function ClaudeCostView({ report, failed, onRetry }: {
  report: ClaudeUsageReport | null
  failed: boolean
  onRetry: () => void
}) {
  const t = useTranslations('costTracker.claude')
  const tPanel = useTranslations('costTracker')
  const locale = useLocale()

  if (!report) {
    return failed ? (
      <div className="text-center text-muted-foreground py-12">
        <div className="text-lg mb-2">{t('loadFailed')}</div>
        <Button onClick={onRetry} variant="outline" size="sm">{tPanel('refresh')}</Button>
      </div>
    ) : <Loader variant="panel" label={tPanel('loadingCostData')} />
  }

  const { totals } = report
  const usd = (value: number) => formatUsd(locale, value)
  const count = (value: number) => formatCount(locale, value)
  const unpriced = report.byModel.filter(m => m.unpricedTokens > 0)

  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-border bg-secondary px-4 py-3 text-sm text-foreground">
        <p>{t('listPrices')}</p>
        {totals.unpricedTokens > 0 && (
          <p className="mt-1">
            {t('unpriced', {
              tokens: count(totals.unpricedTokens),
              models: unpriced.map(m => `${m.model} (${count(m.unpricedTokens)})`).join(', '),
            })}
          </p>
        )}
      </div>

      {totals.responses === 0 ? (
        <div className="text-center text-muted-foreground py-12">{t('noData')}</div>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Tile label={t('totalCost')} value={usd(totals.cost)} />
            <Tile
              label={t('subagentCost')}
              value={usd(totals.subagentCost)}
              detail={t('shareOfTotal', { percent: totals.cost > 0 ? Math.round((totals.subagentCost / totals.cost) * 100) : 0 })}
            />
            <Tile label={t('responses')} value={count(totals.responses)} />
            <Tile
              label={tPanel('totalTokens')}
              value={count(totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens)}
              detail={t('tokenBreakdown', {
                input: count(totals.inputTokens),
                output: count(totals.outputTokens),
                cacheRead: count(totals.cacheReadTokens),
                cacheWrite: count(totals.cacheWriteTokens),
              })}
            />
          </div>

          <div className="bg-card border border-border rounded-lg p-6">
            <h2 className="text-xl font-semibold mb-1">{t('costPerDay')}</h2>
            <p className="text-xs text-muted-foreground mb-4">{t('serverTime')}</p>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={report.byDay} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
                  <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
                  <XAxis
                    dataKey="date" tickFormatter={date => formatDay(locale, date)} minTickGap={16}
                    tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }}
                    tickLine={false} axisLine={{ stroke: 'hsl(var(--border))' }}
                  />
                  <YAxis
                    width={64} tickFormatter={value => '$' + formatCount(locale, Number(value))}
                    tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }}
                    tickLine={false} axisLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'hsl(var(--secondary))' }}
                    labelFormatter={date => formatDay(locale, String(date))}
                    formatter={value => [usd(Number(value)), t('cost')]}
                    contentStyle={{ background: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', borderRadius: 6 }}
                    labelStyle={{ color: 'hsl(var(--foreground))' }}
                    itemStyle={{ color: 'hsl(var(--foreground))' }}
                  />
                  <Bar dataKey="cost" fill="hsl(var(--primary))" maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="grid lg:grid-cols-2 gap-6">
            <CostList
              title={t('costByModel')}
              rows={report.byModel.map(m => ({
                key: m.model,
                label: m.model,
                detail: m.unpricedTokens > 0 ? t('noPrice') : undefined,
                cost: m.cost,
              }))}
            />
            <CostList
              title={t('costByProject')}
              rows={report.byProject.map(p => ({
                key: p.project,
                label: p.project,
                detail: t('sessionCount', { count: p.sessions }),
                cost: p.cost,
              }))}
            />
          </div>

          <div className="bg-card border border-border rounded-lg p-6">
            <h2 className="text-xl font-semibold mb-4">{t('topSessions')}</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th className="text-start font-medium py-2 pe-4">{t('session')}</th>
                    <th className="text-start font-medium py-2 pe-4">{t('project')}</th>
                    <th className="text-start font-medium py-2 pe-4">{t('model')}</th>
                    <th className="text-end font-medium py-2 pe-4">{t('cost')}</th>
                    <th className="text-end font-medium py-2">{t('subagentCost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.topSessions.map(session => (
                    <tr key={session.id} className="border-b border-border/50 last:border-0">
                      <td className="py-2 pe-4 font-mono text-xs text-muted-foreground" title={session.id}>{session.id.slice(0, 8)}</td>
                      <td className="py-2 pe-4 text-foreground">{session.project}</td>
                      <td className="py-2 pe-4 text-muted-foreground whitespace-nowrap">{session.model}</td>
                      <td className="py-2 pe-4 text-end font-medium text-foreground tabular-nums">{usd(session.cost)}</td>
                      <td className="py-2 text-end text-muted-foreground tabular-nums">{usd(session.subagentCost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
