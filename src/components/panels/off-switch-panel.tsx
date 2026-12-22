'use client'

/**
 * Off switch: stop Claude Code tool calls on this computer, and put the hook that does it
 * into Claude Code's settings. It never looks as if it works when the hook is missing.
 */

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import type { HierarchyNode, HierarchyResult } from '@/lib/claude-hierarchy'
import type { HookAction, HookStatus, Preview } from '@/lib/off-switch/install'
import type { Refusal, Rule, RuleKind } from '@/lib/off-switch/rules'
import { useMissionControl } from '@/store'

interface State {
  hook: HookStatus
  rules: Rule[]
  broken: boolean
  refusals: Refusal[]
}

/** Minutes until a rule ends by itself; 0 for when someone ends it. */
const ENDS = [0, 15, 60, 480, 1440]
const COMMON_TOOLS = ['Bash', 'Edit', 'Write', 'Read', 'WebFetch', 'WebSearch', 'Agent', 'Monitor']

const field = 'w-full min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground'
const card = 'space-y-3 rounded-lg border border-border bg-card p-4'

const post = <T,>(url: string, body: object) => apiFetch<T>(url, { method: 'POST', body: JSON.stringify(body) })

export function OffSwitchPanel() {
  const t = useTranslations('offSwitch')
  const locale = useLocale()
  const isAdmin = useMissionControl(state => state.currentUser?.role) === 'admin'
  const [data, setData] = useState<State | null>(null)
  const [sessions, setSessions] = useState<HierarchyNode[]>([])
  const [loadError, setLoadError] = useState<'loadFailed' | 'forbidden' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmAll, setConfirmAll] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [note, setNote] = useState<'installed' | 'removed' | 'testOk' | 'testFailed' | null>(null)
  const [busy, setBusy] = useState(false)

  const [kind, setKind] = useState<Exclude<RuleKind, 'all'>>('session')
  const [values, setValues] = useState({ session: '', project: '', tool: '', command: '' })
  const [reason, setReason] = useState('')
  const [minutes, setMinutes] = useState(0)

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<State>('/api/off-switch'))
      setLoadError(null)
    } catch (err) {
      setData(null)
      setLoadError(err instanceof ApiError && err.code === 'FORBIDDEN' ? 'forbidden' : 'loadFailed')
    }
  }, [])

  const loadSessions = useCallback(async () => {
    try {
      const tree = await apiFetch<HierarchyResult>('/api/claude/hierarchy?days=3')
      const found = tree.machines.flatMap(machine => machine.sessions)
      const running = (node: HierarchyNode) => (node.status === 'running' ? 1 : 0)
      found.sort((a, b) => running(b) - running(a) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
      setSessions(found)
    } catch {
      // The picker stays empty; the other rules still work.
    }
  }, [])

  useEffect(() => {
    load()
    loadSessions()
    const state = setInterval(load, 5_000)
    const tree = setInterval(loadSessions, 30_000)
    return () => {
      clearInterval(state)
      clearInterval(tree)
    }
  }, [load, loadSessions])

  const run = async (work: () => Promise<unknown>) => {
    setError(null)
    setNote(null)
    setBusy(true)
    try {
      await work()
    } catch (err) {
      // The server's own words say what is wrong with a value or a settings file.
      setError(err instanceof ApiError && err.message ? err.message : t('changeFailed'))
    }
    await load()
    setBusy(false)
  }

  const stop = (ruleKind: RuleKind, value: string | null) => run(async () => {
    await post('/api/off-switch', {
      action: 'stop', kind: ruleKind, value, reason,
      until: minutes ? Date.now() + minutes * 60_000 : null,
    })
    setConfirmAll(false)
    setReason('')
    setValues({ session: '', project: '', tool: '', command: '' })
  })

  const show = (action: HookAction) => run(async () => {
    setPreview(await apiFetch<Preview>(`/api/off-switch/hook?action=${action}`))
  })

  const apply = () => run(async () => {
    const { action, version } = preview!
    try {
      await post('/api/off-switch/hook', { action, version })
      setNote(action === 'install' ? 'installed' : 'removed')
    } finally {
      setPreview(null)
    }
  })

  const test = () => run(async () => {
    const result = await post<{ ok: boolean }>('/api/off-switch/hook', { action: 'test' })
    setNote(result.ok ? 'testOk' : 'testFailed')
  })

  const when = (at: number | string) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' })
  const sessionName = (id: string | null) => sessions.find(session => session.id === id)?.name ?? id?.slice(0, 8) ?? '-'
  const projects = [...new Set(sessions.map(session => session.project).filter((p): p is string => Boolean(p)))]
  const describe = (rule: Rule) =>
    rule.kind === 'all' ? t('ruleAll') : t(`rule.${rule.kind}`, { value: rule.kind === 'session' ? sessionName(rule.value) : rule.value! })

  const hook = data?.hook
  const stoppedAll = data?.rules.some(rule => rule.kind === 'all')
  // Red: something is stopped, or nothing can be. Amber: not as expected. Green: ready, nothing stopped.
  const headline = !data || !hook ? null
    : !hook.works ? { symbol: '✕', tone: 'border-red-500/40 bg-red-500/10', text: t('notWorking') }
    : data.broken ? { symbol: '■', tone: 'border-red-500/40 bg-red-500/10', text: t('brokenTitle') }
    : stoppedAll ? { symbol: '■', tone: 'border-red-500/40 bg-red-500/10', text: t('allStopped') }
    : data.rules.length > 0 ? { symbol: '■', tone: 'border-amber-500/40 bg-amber-500/10', text: t('someStopped', { count: data.rules.length }) }
    : { symbol: '✓', tone: 'border-green-500/40 bg-green-500/10', text: t('nothingStopped') }
  const value = values[kind]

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

      {data && hook && headline && (
        <>
          <section className={`space-y-2 rounded-lg border p-4 ${headline.tone}`} data-testid="off-switch-state">
            <p role="status" className="flex items-start gap-2 text-xl font-bold text-foreground">
              <span aria-hidden="true">{headline.symbol}</span>
              <span className="min-w-0">{headline.text}</span>
            </p>
            <p className="text-sm text-foreground">
              {t(`hook.${hook.disabled ? 'disabled' : hook.state}`)}
              {!hook.works && data.rules.length > 0 && ` ${t('rulesIdle')}`}
            </p>
            {data.broken && (
              <div className="space-y-2">
                <p className="text-sm text-foreground">{t('brokenText')}</p>
                {isAdmin && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => run(() => post('/api/off-switch', { action: 'reset' }))}>{t('reset')}</Button>}
              </div>
            )}
            {isAdmin && !data.broken && !stoppedAll && (
              confirmAll ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-foreground">{t('confirmAll')}</span>
                  <Button type="button" variant="destructive" autoFocus disabled={busy} onClick={() => stop('all', null)}>{t('confirmYes')}</Button>
                  <Button type="button" variant="outline" onClick={() => setConfirmAll(false)}>{t('cancel')}</Button>
                </div>
              ) : (
                <Button type="button" variant="destructive" onClick={() => setConfirmAll(true)}>{t('stopAll')}</Button>
              )
            )}
          </section>

          {error && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400 [overflow-wrap:anywhere]">{error}</p>}

          {data.rules.length > 0 && (
            <section className={card} aria-labelledby="off-stopped">
              <h3 id="off-stopped" className="text-sm font-semibold text-foreground">{t('stoppedTitle')}</h3>
              <ul className="space-y-2">
                {data.rules.map(rule => (
                  <li key={rule.id} className="flex flex-col gap-2 rounded-md border border-border p-3 sm:flex-row sm:items-center" data-testid="off-switch-rule">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{describe(rule)}</p>
                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {t('ruleMeta', { id: rule.id, by: rule.by, when: when(rule.at) })}
                        {' · '}
                        {rule.until === null ? t('noEnd') : t('endsAt', { when: when(rule.until) })}
                        {rule.reason && ` · ${rule.reason}`}
                      </p>
                    </div>
                    {isAdmin && (
                      <Button type="button" size="sm" variant="outline" className="shrink-0 self-start sm:self-auto" disabled={busy}
                        onClick={() => run(() => post('/api/off-switch', { action: 'resume', id: rule.id }))}>
                        {t('resume')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {isAdmin && !data.broken && (
            <form className={card} aria-labelledby="off-one" onSubmit={event => { event.preventDefault(); if (value.trim()) stop(kind, value) }}>
              <h3 id="off-one" className="text-sm font-semibold text-foreground">{t('stopOneTitle')}</h3>
              <div className="flex flex-wrap gap-2" role="group" aria-label={t('whatLabel')}>
                {(['session', 'project', 'tool', 'command'] as const).map(each => (
                  <Button key={each} type="button" size="sm" variant={kind === each ? 'default' : 'outline'} aria-pressed={kind === each} onClick={() => setKind(each)}>
                    {t(`kind.${each}`)}
                  </Button>
                ))}
              </div>
              <div>
                <label htmlFor="off-value" className="block text-xs text-muted-foreground">{t(`valueLabel.${kind}`)}</label>
                {kind === 'session' ? (
                  <select id="off-value" className={field} value={value} onChange={e => setValues({ ...values, session: e.target.value })}>
                    <option value="">{sessions.length ? t('pickSession') : t('noSessions')}</option>
                    {sessions.slice(0, 50).map(session => (
                      <option key={session.id} value={session.id}>
                        {`${session.status === 'running' ? `● ${t('running')} · ` : ''}${session.name} (${session.id.slice(0, 8)})`}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input id="off-value" className={`${field} font-mono`} value={value} autoComplete="off" spellCheck={false}
                    list={kind === 'project' ? 'off-projects' : kind === 'tool' ? 'off-tools' : undefined}
                    placeholder={{ project: '/path/to/project', tool: 'Bash, mcp__server', command: 'git push' }[kind]}
                    onChange={e => setValues({ ...values, [kind]: e.target.value })} />
                )}
                <datalist id="off-projects">{projects.map(project => <option key={project} value={project} />)}</datalist>
                <datalist id="off-tools">{COMMON_TOOLS.map(tool => <option key={tool} value={tool} />)}</datalist>
                <p className="pt-1 text-xs text-muted-foreground">{t(`help.${kind}`)}</p>
              </div>
              <div className="grid gap-2 sm:grid-cols-[1fr_14rem]">
                <div className="min-w-0">
                  <label htmlFor="off-reason" className="block text-xs text-muted-foreground">{t('reason')}</label>
                  <input id="off-reason" className={field} value={reason} maxLength={200} autoComplete="off" onChange={e => setReason(e.target.value)} />
                </div>
                <div className="min-w-0">
                  <label htmlFor="off-ends" className="block text-xs text-muted-foreground">{t('ends')}</label>
                  <select id="off-ends" className={field} value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
                    {ENDS.map(each => <option key={each} value={each}>{t(`end.${each}`)}</option>)}
                  </select>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{t('endsNote')}</p>
              <Button type="submit" size="sm" disabled={busy || !value.trim()}>{t('stop')}</Button>
            </form>
          )}

          <section className={card} aria-labelledby="off-hook">
            <h3 id="off-hook" className="text-sm font-semibold text-foreground">{t('hookTitle')}</h3>
            <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('hookText', { path: hook.settingsPath })}</p>
            {isAdmin && !preview && (
              <div className="flex flex-wrap gap-2">
                {hook.state !== 'installed' && <Button type="button" size="sm" disabled={busy} onClick={() => show('install')}>{t(hook.state === 'missing' || hook.state === 'unreadable' ? 'install' : 'update')}</Button>}
                {hook.state !== 'missing' && hook.state !== 'unreadable' && (
                  <>
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={test}>{t('test')}</Button>
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => show('remove')}>{t('remove')}</Button>
                  </>
                )}
              </div>
            )}
            {preview && (
              <div className="space-y-2" data-testid="off-switch-preview">
                <p className="text-sm text-foreground [overflow-wrap:anywhere]">
                  {preview.changed ? t(preview.action === 'install' ? 'previewInstall' : 'previewRemove', { path: preview.settingsPath }) : t('previewNone')}
                </p>
                {preview.changed && (
                  <pre tabIndex={0} aria-label={t('previewLabel')} className="max-h-96 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-xs text-foreground">
                    {preview.lines.map((line, at) => (
                      <div key={at} className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${line.sign === '+' ? 'bg-green-500/10' : line.sign === '-' ? 'bg-red-500/10' : ''}`}>
                        {`${line.sign} ${line.text}`}
                      </div>
                    ))}
                  </pre>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" autoFocus disabled={busy} onClick={apply}>{t(preview.action === 'install' ? 'applyInstall' : 'applyRemove')}</Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => setPreview(null)}>{t('cancel')}</Button>
                </div>
              </div>
            )}
            <p role="status" className="text-sm text-foreground">{note ? t(note) : ''}</p>
          </section>

          <section className={card} aria-labelledby="off-refused">
            <h3 id="off-refused" className="text-sm font-semibold text-foreground">{t('refusedTitle')}</h3>
            {data.refusals.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noRefused')}</p>
            ) : (
              <ul className="max-h-80 space-y-1 overflow-y-auto" tabIndex={0} aria-labelledby="off-refused">
                {data.refusals.map((refusal, at) => (
                  <li key={`${refusal.time}-${at}`} className="flex flex-wrap gap-x-3 border-b border-border/40 py-1 text-sm text-foreground" data-testid="off-switch-refusal">
                    <span className="text-muted-foreground">{when(refusal.time)}</span>
                    <span className="font-mono [overflow-wrap:anywhere]">{refusal.tool ?? '-'}</span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">{sessionName(refusal.session)}</span>
                    {refusal.agent && <span className="text-muted-foreground">{t('subagent', { id: refusal.agent.slice(0, 8) })}</span>}
                    <span className="font-mono text-muted-foreground">{refusal.rule}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={card} aria-labelledby="off-limits">
            <h3 id="off-limits" className="text-sm font-semibold text-foreground">{t('limitsTitle')}</h3>
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              {(['next', 'commands', 'cloud', 'agent', 'off'] as const).map(each => <li key={each}>{t(`limits.${each}`)}</li>)}
            </ul>
          </section>
        </>
      )}
    </div>
  )
}
