'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { apiFetch, ApiError } from '@/lib/api-client'
import type { TaskCheck } from '@/lib/task-checks'
import { CHECK_KINDS, MAX_CHECKS_PER_TASK, type TaskCheckKind } from '@/lib/task-checks/kinds'
import { useMissionControl } from '@/store'

/** A symbol and a word, so that the colour is never the only sign. */
const STYLE = {
  confirmed: { symbol: '✓', className: 'text-green-400' },
  contradicted: { symbol: '✕', className: 'text-red-400' },
  unchecked: { symbol: '?', className: 'text-amber-400' },
  waiting: { symbol: '○', className: 'text-muted-foreground' },
}

const FIELD = 'w-full bg-surface-1 text-foreground border border-border rounded-md px-2 py-1.5 text-xs focus:outline-hidden focus:ring-1 focus:ring-primary/50'

const isGitHub = (kind: TaskCheckKind) => kind === 'pr_merged' || kind === 'issue_closed' || kind === 'checks_passed'

/** The message to show when a move to done was refused by a task's checks, or null for another error. */
export function useChecksRefusal() {
  const t = useTranslations('taskChecks')
  return useCallback((body: unknown): string | null => {
    const refusal = body as { code?: string; confirmed?: number; total?: number } | null
    return refusal?.code === 'task_checks_failed'
      ? t('refused', { confirmed: refusal.confirmed ?? 0, total: refusal.total ?? 0 })
      : null
  }, [t])
}

/** "2 of 3 checks" on a card. */
export function TaskChecksBadge({ count }: { count: { total: number; confirmed: number } }) {
  const t = useTranslations('taskChecks')
  return (
    <span className={`text-[10px] px-1.5 py-0.5 rounded border ${count.confirmed === count.total ? 'border-green-500/30 text-green-400' : 'border-border text-muted-foreground'}`}>
      {t('badge', count)}
    </span>
  )
}

export function TaskChecksSection({ taskId, onChanged }: { taskId: number; onChanged: () => void }) {
  const t = useTranslations('taskChecks')
  const locale = useLocale()
  const role = useMissionControl(state => state.currentUser?.role)
  const canChange = role === 'admin' || role === 'operator'
  // A file check says whether a path exists on the computer, so only admins add one.
  const kinds = CHECK_KINDS.filter(kind => kind !== 'file_exists' || role === 'admin')

  const [checks, setChecks] = useState<TaskCheck[] | null>(null)
  const [kind, setKind] = useState<TaskCheckKind>('pr_merged')
  const [fields, setFields] = useState({ repo: '', number: '', url: '', text: '', path: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const path = `/api/tasks/${taskId}/checks`

  useEffect(() => {
    apiFetch<{ checks: TaskCheck[] }>(path).then(data => setChecks(data.checks)).catch(() => setError(t('loadFailed')))
  }, [path, t])

  const send = async (url: string, options: RequestInit) => {
    setBusy(true)
    setError(null)
    try {
      const data = await apiFetch<{ checks: TaskCheck[] }>(url, options)
      setChecks(data.checks)
      onChanged()
      return true
    } catch (err) {
      // The server says which field is wrong.
      const reason = err instanceof ApiError ? (err.payload as { error?: string } | null)?.error : null
      setError(reason ?? t('saveFailed'))
      return false
    } finally {
      setBusy(false)
    }
  }

  const add = async (event: React.FormEvent) => {
    event.preventDefault()
    const check = isGitHub(kind)
      ? { kind, repo: fields.repo.trim(), number: Number(fields.number) }
      : kind === 'page_loads'
        ? { kind, url: fields.url.trim(), ...(fields.text ? { text: fields.text } : {}) }
        : { kind, path: fields.path.trim() }
    if (await send(path, { method: 'POST', body: JSON.stringify({ action: 'add', check }) })) {
      setFields({ repo: '', number: '', url: '', text: '', path: '' })
    }
  }

  const label = (check: TaskCheck) => {
    const { repo, number, url, text, path: file } = check.target
    if (check.kind === 'page_loads') return text ? t('label.page_text', { url: url!, text }) : t('label.page_loads', { url: url! })
    if (check.kind === 'file_exists') return t('label.file_exists', { path: file! })
    return t(`label.${check.kind}`, { target: `${repo}#${number}` })
  }

  const field = (name: keyof typeof fields, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input
      className={FIELD}
      aria-label={t(`field.${name}`)}
      placeholder={t(`field.${name}`)}
      value={fields[name]}
      onChange={event => setFields(current => ({ ...current, [name]: event.target.value }))}
      required={name !== 'text'}
      {...props}
    />
  )

  return (
    <section className="pt-3 border-t border-border/30 space-y-2" aria-label={t('title')}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-muted-foreground/60 uppercase tracking-wider text-[10px]">{t('title')}</h4>
        {canChange && checks && checks.length > 0 && (
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => send(path, { method: 'POST', body: JSON.stringify({ action: 'run' }) })}>
            {busy ? t('checking') : t('checkNow')}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('note')}</p>
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      {checks?.length === 0 && <p className="text-xs text-muted-foreground/50">{t('none')}</p>}
      <ul className="space-y-1.5">
        {checks?.map(check => {
          const last = check.results[0]
          const outcome = last?.result ?? 'waiting'
          return (
            <li key={check.id} className="rounded-md bg-secondary/30 border border-border/30 p-2 text-xs">
              <div className="flex items-start gap-2">
                <span aria-hidden className={STYLE[outcome].className}>{STYLE[outcome].symbol}</span>
                <div className="flex-1 min-w-0">
                  <div className="text-foreground wrap-break-word">{label(check)}</div>
                  <div className={STYLE[outcome].className}>
                    {t(`result.${outcome}`)}
                    {last && <span className="text-muted-foreground"> · {new Date(last.checkedAt).toLocaleString(locale)}</span>}
                  </div>
                  {last && <div className="text-muted-foreground">{last.reason}</div>}
                  {check.results.length > 1 && (
                    <details className="mt-1 text-muted-foreground">
                      <summary className="cursor-pointer">{t('earlier')}</summary>
                      <ul>
                        {check.results.slice(1).map((r, i) => (
                          <li key={i}>{new Date(r.checkedAt).toLocaleString(locale)}: {t(`result.${r.result}`)}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                {canChange && (
                  <Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={`${t('remove')}: ${label(check)}`} onClick={() => send(`${path}?checkId=${check.id}`, { method: 'DELETE' })}>
                    {t('remove')}
                  </Button>
                )}
              </div>
            </li>
          )
        })}
      </ul>

      {canChange && checks && checks.length < MAX_CHECKS_PER_TASK && (
        <form onSubmit={add} className="space-y-1.5">
          <select className={FIELD} aria-label={t('field.kind')} value={kind} onChange={event => setKind(event.target.value as TaskCheckKind)}>
            {kinds.map(value => <option key={value} value={value}>{t(`kind.${value}`)}</option>)}
          </select>
          {isGitHub(kind) && <div className="flex gap-1.5">{field('repo')}{field('number', { type: 'number', min: 1 })}</div>}
          {kind === 'page_loads' && <>{field('url', { type: 'url' })}{field('text', { maxLength: 200 })}</>}
          {kind === 'file_exists' && field('path')}
          <Button type="submit" size="xs" disabled={busy}>{t('add')}</Button>
        </form>
      )}
    </section>
  )
}
