'use client'

/**
 * Approvals: rules by kind of action for Claude Code tool calls on this computer. The off
 * switch's hook applies them. It can only add a question or a refusal.
 */

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import type { PeriodNumbers } from '@/lib/approvals/records'
import { asksTooMuch, EFFECTS, KINDS, type ApprovalRecord, type ApprovalSettings, type Effect, type Entry, type HookReadiness, type Kind, type Match, type Numbers } from '@/lib/approvals/types'
import type { HierarchyResult } from '@/lib/claude-hierarchy'
import { useNavigateToPanel } from '@/lib/navigation'
import { useMissionControl } from '@/store'

interface State {
  hook: HookReadiness
  settings: ApprovalSettings | null
  path: string
  patterns: Record<Kind, string[]>
  numbers: PeriodNumbers[]
  records: ApprovalRecord[]
}

const field = 'min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground'
const card = 'space-y-3 rounded-lg border border-border bg-card p-4'
const COLUMNS = ['matched', 'asked', 'approved', 'refused', 'unanswered', 'unknown', 'blocked'] as const
const LIMITS = ['commands', 'other', 'ask', 'bypass', 'records', 'off'] as const

const post = <T,>(url: string, body: object) => apiFetch<T>(url, { method: 'POST', body: JSON.stringify(body) })

export function ApprovalsPanel() {
  const t = useTranslations('approvals')
  const locale = useLocale()
  const navigateToPanel = useNavigateToPanel()
  const isAdmin = useMissionControl(state => state.currentUser?.role) === 'admin'
  const [data, setData] = useState<State | null>(null)
  const [sessions, setSessions] = useState<Map<string, string>>(new Map())
  const [loadError, setLoadError] = useState<'loadFailed' | 'forbidden' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [days, setDays] = useState(7)
  const [test, setTest] = useState<{ type: Entry['type']; value: string }>({ type: 'command', value: '' })
  const [matches, setMatches] = useState<Match[] | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<State>('/api/approvals'))
      setLoadError(null)
    } catch (err) {
      setData(null)
      setLoadError(err instanceof ApiError && err.code === 'FORBIDDEN' ? 'forbidden' : 'loadFailed')
    }
  }, [])

  useEffect(() => {
    load()
    // Only for the names in the list of records.
    apiFetch<HierarchyResult>('/api/claude/hierarchy?days=7')
      .then(tree => setSessions(new Map(tree.machines.flatMap(machine => machine.sessions).map(each => [each.id, each.name]))))
      .catch(() => {})
    const timer = setInterval(load, 10_000)
    return () => clearInterval(timer)
  }, [load])

  const run = async (work: () => Promise<unknown>) => {
    setError(null)
    setBusy(true)
    try {
      await work()
    } catch (err) {
      setError(err instanceof ApiError && err.message ? err.message : t('changeFailed'))
    }
    await load()
    setBusy(false)
  }
  const change = (body: object) => run(async () => {
    await post('/api/approvals', body)
    setMatches(null)
  })

  const settings = data?.settings
  const own = settings?.own ?? []
  const added = KINDS.flatMap(kind => settings?.kinds[kind]?.add ?? [])
  const allOff = Boolean(settings) && KINDS.every(kind => (settings!.kinds[kind]?.effect ?? 'off') === 'off') && own.every(rule => rule.effect === 'off')
  const kindName = (kind: string) => t(`kind.${kind}`)
  /** The rule in plain words: a built-in pattern, or what the owner typed. */
  const ruleName = (rule: string) => {
    if (rule === 'broken-approvals-file') return t('brokenRecord')
    if (data && Object.values(data.patterns).some(list => list.includes(rule))) return t(`pattern.${rule}`)
    return [...own, ...added].find(each => each.id === rule)?.value ?? t('removedRule', { id: rule })
  }

  const effectSelect = (value: Effect, label: string, onChange: (effect: Effect) => void) => (
    <select aria-label={label} className={field} value={value} disabled={!isAdmin || busy} onChange={e => onChange(e.target.value as Effect)}>
      {EFFECTS.map(effect => <option key={effect} value={effect}>{t(`effect.${effect}`)}</option>)}
    </select>
  )

  const numbers = data?.numbers.find(each => each.days === days)
  const tooMuch = numbers ? Object.entries(numbers.kinds).filter(([, each]) => asksTooMuch(each as Numbers)).map(([kind]) => kindName(kind)) : []

  return (
    <div className="max-w-4xl space-y-4 p-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
          <span>{t(loadError)}</span>
          {loadError === 'loadFailed' && <Button type="button" size="xs" variant="outline" onClick={load}>{t('retry')}</Button>}
        </div>
      )}
      {!data && !loadError && <Loader variant="panel" label={t('loading')} />}

      {data && (
        <>
          <section className={`flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm text-foreground ${data.hook === 'ready' ? 'border-green-500/40 bg-green-500/10' : data.hook === 'notWorking' ? 'border-red-500/40 bg-red-500/10' : 'border-amber-500/40 bg-amber-500/10'}`} data-testid="approvals-hook">
            <p role="status" className="min-w-0 flex-1">{t(`hook.${data.hook}`)}</p>
            {data.hook !== 'ready' && <Button type="button" size="sm" variant="outline" onClick={() => navigateToPanel('off-switch')}>{t('openOffSwitch')}</Button>}
          </section>

          {!settings && (
            <section role="alert" className="space-y-2 rounded-lg border border-red-500/40 bg-red-500/10 p-4" data-testid="approvals-broken">
              <p className="font-semibold text-red-400">{t('brokenTitle')}</p>
              <p className="text-sm text-foreground [overflow-wrap:anywhere]">{t('brokenText', { path: data.path })}</p>
              {isAdmin && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => change({ action: 'reset' })}>{t('reset')}</Button>}
            </section>
          )}

          {error && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400 [overflow-wrap:anywhere]">{error}</p>}

          {settings && (
            <>
              <section className={card} aria-labelledby="ap-kinds">
                <h3 id="ap-kinds" className="text-sm font-semibold text-foreground">{t('kindsTitle')}</h3>
                <p className="text-sm text-muted-foreground">{t('effectsHelp')}</p>
                {allOff && (
                  <div className="flex flex-wrap items-center gap-3 rounded-md border border-border p-3 text-sm text-foreground">
                    <p className="min-w-0 flex-1">{t('suggest')}</p>
                    {isAdmin && <Button type="button" size="sm" disabled={busy} onClick={() => change({ action: 'all', effect: 'record' })}>{t('suggestButton')}</Button>}
                  </div>
                )}
                <ul className="space-y-2">
                  {KINDS.map(kind => {
                    const current = settings.kinds[kind] ?? { effect: 'off' as const, off: [], add: [] }
                    return (
                      <li key={kind} className="rounded-md border border-border p-3" data-testid={`approvals-kind-${kind}`}>
                        <div className="flex items-center gap-3">
                          <span className="min-w-0 flex-1 text-sm font-medium text-foreground">{kindName(kind)}</span>
                          {effectSelect(current.effect, kindName(kind), effect => change({ action: 'effect', kind, effect }))}
                        </div>
                        <details className="pt-1">
                          <summary className="cursor-pointer text-xs text-muted-foreground">{t('matches', { count: data.patterns[kind].length - current.off.length + current.add.length })}</summary>
                          <ul className="space-y-1 pt-2">
                            {data.patterns[kind].map(pattern => (
                              <li key={pattern}>
                                <label className="flex items-start gap-2 text-sm text-foreground">
                                  <input type="checkbox" className="mt-1" checked={!current.off.includes(pattern)} disabled={!isAdmin || busy}
                                    onChange={e => change({ action: 'pattern', kind, pattern, on: e.target.checked })} />
                                  <span className="min-w-0 [overflow-wrap:anywhere]">{t(`pattern.${pattern}`)}</span>
                                </label>
                              </li>
                            ))}
                            {current.add.map(entry => <AddedRule key={entry.id} entry={entry} canRemove={isAdmin && !busy} onRemove={() => change({ action: 'remove', id: entry.id })} />)}
                          </ul>
                          {isAdmin && <AddForm label={kindName(kind)} busy={busy} onAdd={(type, value) => change({ action: 'add', kind, type, value })} />}
                        </details>
                      </li>
                    )
                  })}
                </ul>
              </section>

              <section className={card} aria-labelledby="ap-own">
                <h3 id="ap-own" className="text-sm font-semibold text-foreground">{t('ownTitle')}</h3>
                <p className="text-sm text-muted-foreground">{t('ownHelp')}</p>
                <ul className="space-y-2">
                  {own.map(rule => (
                    <AddedRule key={rule.id} entry={rule} canRemove={isAdmin && !busy} onRemove={() => change({ action: 'remove', id: rule.id })}>
                      {effectSelect(rule.effect, rule.value, effect => change({ action: 'ownEffect', id: rule.id, effect }))}
                    </AddedRule>
                  ))}
                </ul>
                {isAdmin && <AddForm label={t('ownTitle')} busy={busy} onAdd={(type, value) => change({ action: 'add', kind: null, type, value })} />}
              </section>

              <form className={card} aria-labelledby="ap-test" onSubmit={event => {
                event.preventDefault()
                if (test.value.trim()) run(async () => setMatches((await post<{ matches: Match[] }>('/api/approvals/test', test)).matches))
              }}>
                <h3 id="ap-test" className="text-sm font-semibold text-foreground">{t('testTitle')}</h3>
                <p className="text-sm text-muted-foreground">{t('testHelp')}</p>
                <div className="flex flex-wrap gap-2">
                  <select aria-label={t('typeLabel')} className={field} value={test.type} onChange={e => { setTest({ ...test, type: e.target.value as Entry['type'] }); setMatches(null) }}>
                    <option value="command">{t('testCommand')}</option>
                    <option value="tool">{t('type.tool')}</option>
                  </select>
                  <input aria-label={t('testLabel')} className={`${field} flex-1 font-mono`} value={test.value} autoComplete="off" spellCheck={false}
                    placeholder={test.type === 'command' ? 'npm publish' : 'mcp__mail__send_message'}
                    onChange={e => { setTest({ ...test, value: e.target.value }); setMatches(null) }} />
                  <Button type="submit" size="sm" disabled={busy || !test.value.trim()}>{t('testButton')}</Button>
                </div>
                {matches && (
                  <div role="status" className="space-y-1 text-sm text-foreground" data-testid="approvals-test-result">
                    <p className="font-medium">{!matches[0] ? t('testNone') : t(`testResult.${matches[0].effect}`)}</p>
                    <ul className="space-y-1">
                      {matches.map((match, at) => (
                        <li key={`${match.rule}-${match.kind}`} className={at === 0 ? '' : 'text-muted-foreground'}>
                          {`${kindName(match.kind)}: ${ruleName(match.rule)} (${match.turnedOff ? t('patternOff') : t(`effect.${match.effect}`)})`}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </form>
            </>
          )}

          <section className={card} aria-labelledby="ap-numbers">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="ap-numbers" className="flex-1 text-sm font-semibold text-foreground">{t('numbersTitle')}</h3>
              {data.numbers.map(each => (
                <Button key={each.days} type="button" size="xs" variant={days === each.days ? 'default' : 'outline'} aria-pressed={days === each.days} onClick={() => setDays(each.days)}>
                  {t('days', { count: each.days })}
                </Button>
              ))}
            </div>
            {!numbers || numbers.total.matched === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noNumbers')}</p>
            ) : (
              <div className="overflow-x-auto" tabIndex={0} role="group" aria-labelledby="ap-numbers">
                <table className="w-full text-sm text-foreground" data-testid="approvals-numbers">
                  <thead>
                    <tr className="text-xs text-muted-foreground">
                      <th className="py-1 pr-3 text-left font-normal">{t('column.kind')}</th>
                      {COLUMNS.map(column => <th key={column} className="px-2 text-right font-normal">{t(`column.${column}`)}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {[...Object.entries(numbers.kinds), ['total', numbers.total] as const].map(([kind, each]) => (
                      <tr key={kind} className={`border-t border-border/40 ${kind === 'total' ? 'font-semibold' : ''}`}>
                        <th scope="row" className="py-1 pr-3 text-left font-medium">{kind === 'total' ? t('total') : kindName(kind)}</th>
                        {COLUMNS.map(column => <td key={column} className="px-2 text-right tabular-nums">{(each as Numbers)[column]}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {tooMuch.length > 0 && <p className="text-sm text-amber-400" data-testid="approvals-too-much">{t('tooMuch', { kinds: tooMuch.join(', ') })}</p>}
          </section>

          <section className={card} aria-labelledby="ap-records">
            <h3 id="ap-records" className="text-sm font-semibold text-foreground">{t('recordsTitle')}</h3>
            {data.records.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noRecords')}</p>
            ) : (
              <ul className="max-h-96 space-y-1 overflow-y-auto" tabIndex={0} aria-labelledby="ap-records">
                {data.records.map(record => (
                  <li key={record.id} className="flex flex-wrap gap-x-3 border-b border-border/40 py-1 text-sm text-foreground" data-testid="approvals-record">
                    <span className="text-muted-foreground">{new Date(record.time).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                    <span className="font-medium">{record.effect === 'ask' ? t(`outcome.${record.outcome ?? 'waiting'}`) : record.kind === 'broken' ? '' : t(`done.${record.effect}`)}</span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">{record.kind === 'broken' ? ruleName(record.rule) : `${kindName(record.kind)}: ${ruleName(record.rule)}`}</span>
                    <span className="font-mono text-muted-foreground [overflow-wrap:anywhere]">{record.tool}</span>
                    <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{sessions.get(record.session ?? '') ?? record.session?.slice(0, 8)}</span>
                    {record.agent && <span className="text-muted-foreground">{t('subagent', { id: record.agent.slice(0, 8) })}</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={card} aria-labelledby="ap-limits">
            <h3 id="ap-limits" className="text-sm font-semibold text-foreground">{t('limitsTitle')}</h3>
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              {LIMITS.map(each => <li key={each}>{t(`limits.${each}`)}</li>)}
            </ul>
          </section>
        </>
      )}
    </div>
  )
}

function AddedRule({ entry, canRemove, onRemove, children }: { entry: Entry; canRemove: boolean; onRemove: () => void; children?: React.ReactNode }) {
  const t = useTranslations('approvals')
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm text-foreground" data-testid="approvals-added">
      <span className="text-muted-foreground">{t(`type.${entry.type}`)}</span>
      <span className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{entry.value}</span>
      {children}
      {canRemove && <Button type="button" size="xs" variant="outline" aria-label={t('removeLabel', { value: entry.value })} onClick={onRemove}>{t('remove')}</Button>}
    </li>
  )
}

function AddForm({ label, busy, onAdd }: { label: string; busy: boolean; onAdd: (type: Entry['type'], value: string) => Promise<unknown> }) {
  const t = useTranslations('approvals')
  const [type, setType] = useState<Entry['type']>('command')
  const [value, setValue] = useState('')
  return (
    <form className="flex flex-wrap gap-2 pt-2" aria-label={t('addLabel', { name: label })} onSubmit={event => {
      event.preventDefault()
      if (value.trim()) onAdd(type, value).then(() => setValue(''))
    }}>
      <select aria-label={t('typeLabel')} className={field} value={type} onChange={e => setType(e.target.value as Entry['type'])}>
        <option value="command">{t('type.command')}</option>
        <option value="tool">{t('type.tool')}</option>
      </select>
      <input aria-label={t('valueLabel')} className={`${field} flex-1 font-mono`} value={value} autoComplete="off" spellCheck={false}
        placeholder={type === 'command' ? 'git push' : 'mcp__server'} onChange={e => setValue(e.target.value)} />
      <Button type="submit" size="sm" variant="outline" disabled={busy || !value.trim()}>{t('add')}</Button>
    </form>
  )
}
