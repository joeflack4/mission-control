'use client'

/**
 * Claude Code cost per skill, on the cost page. Skill and task names come from transcripts,
 * so they're only ever rendered as text.
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Button } from '@/components/ui/button'
import { useMissionControl } from '@/store'
import { apiFetch } from '@/lib/api-client'
import type { ClaudeUsageReport, RunMode, SkillUsage } from '@/lib/claude-usage-report'
import { formatCount, formatDay, formatUsd } from './claude-format'
import './claude-skills.css'

/** One colour of the charts: a skill of its own, the other skills together, or no skill. */
interface Part {
  key: string
  name: string
  color: string
  cost: number
}

/**
 * The skills with a colour, in colour order (the order the colours were checked in), then
 * the rest together, then usage outside any skill.
 */
function toParts(skills: SkillUsage[], otherName: (count: number) => string, noneName: string) {
  const colored = skills.filter(s => s.slot !== null).sort((a, b) => a.slot! - b.slot!)
  const rest = skills.filter(s => s.slot === null && s.skill !== null)
  const none = skills.find(s => s.skill === null)
  const parts: Part[] = colored.map(s => ({ key: `s${s.slot}`, name: s.skill!, color: `var(--skill-${s.slot})`, cost: s.cost }))
  if (rest.length > 0) {
    parts.push({ key: 'other', name: otherName(rest.length), color: 'var(--skill-other)', cost: rest.reduce((sum, s) => sum + s.cost, 0) })
  }
  if (none) parts.push({ key: 'none', name: noneName, color: 'var(--skill-none)', cost: none.cost })
  const slots = new Map(colored.map(s => [s.skill, `s${s.slot}`]))
  const keyOf = (skill: string | null) => (skill === null ? 'none' : slots.get(skill) ?? 'other')
  return { parts, keyOf }
}

const colorOf = (skill: SkillUsage) =>
  skill.skill === null ? 'var(--skill-none)' : skill.slot === null ? 'var(--skill-other)' : `var(--skill-${skill.slot})`

function Swatch({ color }: { color: string }) {
  return <span aria-hidden="true" className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: color }} />
}

function percent(locale: string, share: number): string {
  if (share > 0 && share < 0.01) return '<1%'
  return share.toLocaleString(locale, { style: 'percent', maximumFractionDigits: 0 })
}

/** The whole cost as one bar. Hover or focus a part to read it. */
function SplitBar({ parts, total }: { parts: Part[]; total: number }) {
  const locale = useLocale()
  const t = useTranslations('costTracker.claude.skills')
  const [picked, setPicked] = useState<string | null>(null)
  const describe = (part: Part) => `${part.name}: ${formatUsd(locale, part.cost)} (${percent(locale, total > 0 ? part.cost / total : 0)})`
  const shown = parts.find(part => part.key === picked)

  return (
    <div>
      <div role="group" aria-label={t('barLabel')} className="flex h-7 w-full gap-0.5">
        {parts.filter(part => part.cost > 0).map(part => (
          <button
            key={part.key}
            type="button"
            aria-label={describe(part)}
            title={describe(part)}
            onMouseEnter={() => setPicked(part.key)}
            onMouseLeave={() => setPicked(null)}
            onFocus={() => setPicked(part.key)}
            onBlur={() => setPicked(null)}
            className="h-7 min-w-[3px] rounded hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
            style={{ background: part.color, flex: `${part.cost} 1 0%` }}
          />
        ))}
      </div>
      <p className="mt-1 min-h-4 text-xs text-foreground [overflow-wrap:anywhere]" aria-hidden="true">
        {shown ? describe(shown) : ''}
      </p>
      <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-foreground">
        {parts.map(part => (
          <li key={part.key} className="flex min-w-0 items-center gap-1.5">
            <Swatch color={part.color} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{part.name}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

interface DayRow {
  date: string
  [part: string]: number | string
}

function DayTooltip({ active, label, payload, parts }: {
  active?: boolean
  label?: string | number
  payload?: ReadonlyArray<{ payload?: DayRow }>
  parts: Part[]
}) {
  const locale = useLocale()
  const day = payload?.[0]?.payload
  if (!active || !day) return null
  return (
    <div className="max-w-64 rounded-md border border-border bg-card p-2 text-xs text-foreground shadow-md">
      <div className="mb-1 font-medium">{formatDay(locale, String(label))}</div>
      <ul className="space-y-0.5">
        {parts.filter(part => Number(day[part.key]) > 0).map(part => (
          <li key={part.key} className="flex items-center gap-1.5">
            <Swatch color={part.color} />
            <span className="font-medium tabular-nums">{formatUsd(locale, Number(day[part.key]))}</span>
            <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{part.name}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CostPerDay({ report, parts, keyOf }: {
  report: ClaudeUsageReport
  parts: Part[]
  keyOf: (skill: string | null) => string
}) {
  const locale = useLocale()
  const t = useTranslations('costTracker.claude.skills')
  const tClaude = useTranslations('costTracker.claude')

  const days = new Map<string, DayRow>(report.byDay.map(d => [d.date, { date: d.date }]))
  for (const { date, skill, cost } of report.byDaySkill) {
    const day = days.get(date)
    if (!day) continue
    const key = keyOf(skill)
    day[key] = Number(day[key] ?? 0) + cost
  }

  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold text-foreground">{t('byDay')}</h3>
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={[...days.values()]} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} accessibilityLayer>
            <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
            <XAxis
              dataKey="date" tickFormatter={date => formatDay(locale, date)} minTickGap={16}
              tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }}
              tickLine={false} axisLine={{ stroke: 'hsl(var(--border))' }}
            />
            <YAxis
              width={56} tickFormatter={value => '$' + formatCount(locale, Number(value))}
              tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }}
              tickLine={false} axisLine={false}
            />
            <Tooltip cursor={{ fill: 'hsl(var(--secondary))', stroke: 'none' }} content={props => <DayTooltip {...props} parts={parts} />} />
            {parts.map(part => (
              <Bar
                key={part.key} dataKey={part.key} stackId="skills" fill={part.color} maxBarSize={24}
                stroke="hsl(var(--card))" strokeWidth={1} isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <details className="mt-2 text-xs">
        <summary className="cursor-pointer text-muted-foreground">{t('dayTable')}</summary>
        <div className="mt-2 max-h-64 overflow-y-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-1 pe-2 text-start font-medium">{t('date')}</th>
                <th className="py-1 pe-2 text-start font-medium">{t('skill')}</th>
                <th className="py-1 text-end font-medium">{tClaude('cost')}</th>
              </tr>
            </thead>
            <tbody>
              {report.byDaySkill.map(row => (
                <tr key={JSON.stringify([row.date, row.skill])} className="border-b border-border/50 text-foreground last:border-0">
                  <td className="whitespace-nowrap py-1 pe-2 align-top">{formatDay(locale, row.date)}</td>
                  <td className="py-1 pe-2 [overflow-wrap:anywhere]">{row.skill ?? t('noSkill')}</td>
                  <td className="py-1 text-end align-top tabular-nums">{formatUsd(locale, row.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

function SkillTable({ skills }: { skills: SkillUsage[] }) {
  const locale = useLocale()
  const t = useTranslations('costTracker.claude.skills')
  const tClaude = useTranslations('costTracker.claude')
  const cell = 'py-2 ps-3 sm:ps-4 text-end tabular-nums align-top whitespace-nowrap'
  // On a phone there's only room for three columns; the other two go under the name.
  const wide = 'hidden sm:table-cell'
  const day = (iso: string | null) =>
    iso ? new Date(iso).toLocaleDateString(locale, { month: 'short', day: 'numeric' }) : '–'

  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border text-xs text-muted-foreground">
          <th className="py-2 text-start font-medium">{t('skill')}</th>
          <th className="py-2 ps-3 sm:ps-4 text-end font-medium">{tClaude('cost')}</th>
          <th className="py-2 ps-3 sm:ps-4 text-end font-medium">{t('share')}</th>
          <th className={`py-2 ps-4 text-end font-medium ${wide}`}>{tClaude('responses')}</th>
          <th className={`py-2 ps-4 text-end font-medium ${wide}`}>{t('lastUsed')}</th>
        </tr>
      </thead>
      <tbody>
        {skills.map(skill => (
          <tr key={JSON.stringify(skill.skill)} className="border-b border-border/50 last:border-0">
            <td className="w-full py-2 align-top text-foreground">
              <span className="flex items-baseline gap-2">
                <Swatch color={colorOf(skill)} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{skill.skill ?? t('noSkill')}</span>
              </span>
              <span className="mt-0.5 block ps-[18px] text-xs text-muted-foreground sm:hidden">
                {tClaude('responses')}: {formatCount(locale, skill.responses)} · {t('lastUsed')}: {day(skill.lastUsed)}
              </span>
            </td>
            <td className={`${cell} font-medium text-foreground`}>{formatUsd(locale, skill.cost)}</td>
            <td className={`${cell} text-muted-foreground`}>{percent(locale, skill.share)}</td>
            <td className={`${cell} text-muted-foreground ${wide}`}>{formatCount(locale, skill.responses)}</td>
            <td className={`${cell} text-muted-foreground ${wide}`}>{day(skill.lastUsed)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

interface NamesData {
  aliases: Array<{ alias: string; skill: string }>
  tasks: Array<{ task: string; skill: string }>
  knownSkills: string[]
  knownTasks: string[]
}

const PATH = '/api/claude/skill-names'
const INPUT = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground'

/** One list of joined names, with a form to add to it. */
function NameList({ title, hint, fromLabel, toLabel, button, entries, fromOptions, toOptions, canWrite, onAdd, onRemove }: {
  title: string
  hint: string
  fromLabel: string
  toLabel: string
  button: string
  entries: Array<{ from: string; to: string }>
  fromOptions: string
  toOptions: string
  canWrite: boolean
  onAdd: (from: string, to: string) => Promise<boolean>
  onRemove: (from: string) => void
}) {
  const t = useTranslations('costTracker.claude.skills')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (await onAdd(from, to)) {
      setFrom('')
      setTo('')
    }
  }

  return (
    <div className="min-w-0">
      <h4 className="text-sm font-semibold text-foreground">{title}</h4>
      <p className="mb-2 text-xs text-muted-foreground">{hint}</p>
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('noNames')}</p>
      ) : (
        <ul className="divide-y divide-border/50">
          {entries.map(entry => (
            <li key={entry.from} className="flex items-center gap-2 py-1.5 text-sm text-foreground">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{entry.from} → {entry.to}</span>
              {canWrite && (
                <Button variant="ghost" size="sm" onClick={() => onRemove(entry.from)} aria-label={t('removeName', { name: entry.from })}>
                  {t('remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canWrite && (
        <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-32 flex-1 text-xs text-muted-foreground">
            {fromLabel}
            <input className={INPUT} value={from} onChange={e => setFrom(e.target.value)} list={fromOptions} required maxLength={120} />
          </label>
          <label className="min-w-32 flex-1 text-xs text-muted-foreground">
            {toLabel}
            <input className={INPUT} value={to} onChange={e => setTo(e.target.value)} list={toOptions} required maxLength={120} />
          </label>
          <Button type="submit" variant="outline" size="sm">{button}</Button>
        </form>
      )}
    </div>
  )
}

function JoinedNames({ onChanged }: { onChanged: () => void }) {
  const t = useTranslations('costTracker.claude.skills')
  const role = useMissionControl(state => state.currentUser?.role)
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<NamesData | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<NamesData>(PATH))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])
  useEffect(() => { if (open) load() }, [open, load])

  const change = async (body: Record<string, string>) => {
    setError(null)
    try {
      await apiFetch(PATH, { method: 'POST', body: JSON.stringify(body) })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    }
    await load()
    onChanged()
    return true
  }
  const canWrite = role === 'operator' || role === 'admin'

  return (
    <details className="border-t border-border pt-3" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-semibold text-foreground">{t('joined')}</summary>
      {error && <p role="alert" className="mt-2 text-sm text-destructive [overflow-wrap:anywhere]">{t('changeFailed', { error })}</p>}
      {data && (
        <div className="mt-3 grid gap-6 lg:grid-cols-2">
          <NameList
            title={t('aliases')} hint={t('aliasesHint')} fromLabel={t('oldName')} toLabel={t('countAs')} button={t('join')}
            entries={data.aliases.map(a => ({ from: a.alias, to: a.skill }))}
            fromOptions="claude-known-skills" toOptions="claude-known-skills" canWrite={canWrite}
            onAdd={(alias, skill) => change({ action: 'set_alias', alias, skill })}
            onRemove={alias => change({ action: 'delete_alias', alias })}
          />
          <NameList
            title={t('tasks')} hint={t('tasksHint')} fromLabel={t('task')} toLabel={t('skill')} button={t('set')}
            entries={data.tasks.map(x => ({ from: x.task, to: x.skill }))}
            fromOptions="claude-known-tasks" toOptions="claude-known-skills" canWrite={canWrite}
            onAdd={(task, skill) => change({ action: 'set_task', task, skill })}
            onRemove={task => change({ action: 'delete_task', task })}
          />
          <datalist id="claude-known-skills">{data.knownSkills.map(name => <option key={name} value={name} />)}</datalist>
          <datalist id="claude-known-tasks">{data.knownTasks.map(name => <option key={name} value={name} />)}</datalist>
        </div>
      )}
    </details>
  )
}

export function ClaudeSkillsSection({ report, runs, onRunsChange, onNamesChanged }: {
  report: ClaudeUsageReport
  runs: RunMode
  onRunsChange: (runs: RunMode) => void
  onNamesChanged: () => void
}) {
  const t = useTranslations('costTracker.claude.skills')
  const locale = useLocale()
  const { parts, keyOf } = toParts(report.bySkill, count => t('other', { count }), t('noSkill'))

  return (
    <section aria-labelledby="claude-skills-title" className="claude-skills space-y-5 rounded-lg border border-border bg-card p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="claude-skills-title" className="text-xl font-semibold">{t('title')}</h2>
          <div className="text-3xl font-bold text-foreground">{formatUsd(locale, report.totals.cost)}</div>
        </div>
        <div role="group" aria-label={t('runs')} className="flex flex-wrap gap-1">
          {(['whole', 'label'] as const).map(mode => (
            <Button
              key={mode} size="sm" variant={runs === mode ? 'default' : 'secondary'}
              aria-pressed={runs === mode} onClick={() => onRunsChange(mode)}
            >
              {mode === 'whole' ? t('runsWhole') : t('runsLabel')}
            </Button>
          ))}
        </div>
      </div>

      <SplitBar parts={parts} total={report.totals.cost} />
      <ul className="list-disc space-y-0.5 ps-5 text-xs text-muted-foreground">
        <li>{t('limitDecide')}</li>
        <li>{t('limitLate')}</li>
      </ul>
      <CostPerDay report={report} parts={parts} keyOf={keyOf} />
      <SkillTable skills={report.bySkill} />
      <JoinedNames onChanged={onNamesChanged} />
    </section>
  )
}
