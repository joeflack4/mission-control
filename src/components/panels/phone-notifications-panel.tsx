'use client'

/**
 * Phone notifications: the switches in the notifications file that this computer's hooks
 * read, and today's ntfy numbers. Not the app's own Notifications list.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import { MAX_RESERVE, type FileProblem, type Settings } from '@/lib/phone-notifications/settings'
import type { Usage } from '@/lib/phone-notifications/usage'
import { useMissionControl } from '@/store'

interface State {
  computer: string
  settings?: Settings
  version?: string
  problem?: FileProblem
  key?: string
}

const API = '/api/phone-notifications'
const card = 'space-y-3 rounded-lg border border-border bg-card p-4'
const SWITCHES = ['finished', 'waiting_on_you', 'idle_reminder'] as const

export function PhoneNotificationsPanel() {
  const t = useTranslations('phoneNotifications')
  const isAdmin = useMissionControl(state => state.currentUser?.role) === 'admin'
  const [data, setData] = useState<State | null>(null)
  const [draft, setDraft] = useState<Settings | null>(null)
  const [reserve, setReserve] = useState('')
  const [usage, setUsage] = useState<Usage | null | undefined>(undefined)
  const [loadFailed, setLoadFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  const show = useCallback((state: State) => {
    setData(state)
    setDraft(state.settings ?? null)
    setReserve(String(state.settings?.reserve_for_voice ?? ''))
    setLoadFailed(false)
  }, [])

  const load = useCallback(async () => {
    try {
      show(await apiFetch<State>(API))
    } catch {
      setLoadFailed(true)
    }
  }, [show])

  useEffect(() => { load() }, [load])

  const configured = data !== null && data.problem !== 'unset'
  useEffect(() => {
    if (!configured) return
    apiFetch<{ usage: Usage | null }>(`${API}/usage`)
      .then(body => setUsage(body.usage))
      .catch(() => setUsage(null))
  }, [configured])

  const problemText = (problem: FileProblem, key?: string) => t(`problem.${problem}`, { key: key ?? '' })

  const reserveValue = /^\d+$/.test(reserve) && Number(reserve) <= MAX_RESERVE ? Number(reserve) : null
  const loaded = data?.settings
  const changes: Partial<Settings> = {}
  if (loaded && draft) {
    for (const name of SWITCHES) if (draft[name] !== loaded[name]) changes[name] = draft[name]
    if (reserveValue !== null && reserveValue !== loaded.reserve_for_voice) changes.reserve_for_voice = reserveValue
  }
  const dirty = Object.keys(changes).length > 0

  const save = async () => {
    setError(null)
    setSaved(false)
    setBusy(true)
    try {
      show(await apiFetch<State>(API, { method: 'PUT', body: JSON.stringify({ version: data!.version, changes }) }))
      setSaved(true)
    } catch (err) {
      const refused = err instanceof ApiError ? (err.payload as { problem?: FileProblem; key?: string } | undefined) : undefined
      setError(refused?.problem ? problemText(refused.problem, refused.key) : t('saveFailed'))
      // The file is another one now, or can't be used: show it as it is. Otherwise the changes stay, to try again.
      if (refused?.problem && refused.problem !== 'busy' && refused.problem !== 'failed') await load()
    }
    setBusy(false)
  }

  const low = usage && loaded ? usage.left <= loaded.reserve_for_voice : false

  return (
    <div className="max-w-2xl space-y-4 p-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        {data && <p className="pt-1 text-sm font-medium text-foreground [overflow-wrap:anywhere]">{t('computer', { name: data.computer })}</p>}
      </div>

      {loadFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
          <span>{t('loadFailed')}</span>
          <Button type="button" size="xs" variant="outline" onClick={load}>{t('retry')}</Button>
        </div>
      )}
      {!data && !loadFailed && <Loader variant="panel" label={t('loading')} />}

      {error && <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">{error}</p>}

      {data?.problem && (
        <p className={`${card} text-sm text-foreground [overflow-wrap:anywhere]`} data-testid="phone-notifications-problem">
          {problemText(data.problem, data.key)}
        </p>
      )}

      {configured && (
        <section className={card} aria-labelledby="phone-today">
          <h3 id="phone-today" className="text-sm font-semibold text-foreground">{t('todayTitle')}</h3>
          <p className="text-sm text-foreground">
            {usage === undefined ? t('checking') : usage === null ? t('notChecked') : t('today', { sent: usage.sent, left: usage.left, limit: usage.limit })}
          </p>
          {low && (
            <p role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm text-foreground">
              <span aria-hidden="true">⚠ </span>{t('low', { left: usage!.left })}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{t('shared')}</p>
        </section>
      )}

      {draft && (
        <form className={card} aria-label={t('title')} onSubmit={event => { event.preventDefault(); if (dirty) save() }}>
          {SWITCHES.map(name => (
            <label key={name} className="flex items-start justify-between gap-4">
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">{t(`${name}.label`)}</span>
                <span id={`phone-${name}`} className="block text-xs text-muted-foreground">{t(`${name}.help`)}</span>
              </span>
              <input type="checkbox" role="switch" className="peer sr-only" aria-label={t(`${name}.label`)} aria-describedby={`phone-${name}`}
                checked={draft[name]} disabled={!isAdmin || busy}
                onChange={event => { setSaved(false); setDraft({ ...draft, [name]: event.target.checked }) }} />
              <span aria-hidden="true" className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full bg-muted-foreground/40 transition-colors after:absolute after:start-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-all peer-checked:bg-primary peer-checked:after:start-[1.125rem] peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-disabled:opacity-50" />
            </label>
          ))}
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <label htmlFor="phone-reserve" className="block text-sm font-medium text-foreground">{t('reserve_for_voice.label')}</label>
              <p id="phone-reserve-help" className="text-xs text-muted-foreground">{t('reserve_for_voice.help')}</p>
            </div>
            <input id="phone-reserve" type="number" min={0} max={MAX_RESERVE} step={1} inputMode="numeric" aria-describedby="phone-reserve-help"
              aria-invalid={reserveValue === null} disabled={!isAdmin || busy} value={reserve}
              onChange={event => { setSaved(false); setReserve(event.target.value) }}
              className="w-24 shrink-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground aria-[invalid=true]:border-red-500" />
          </div>
          <p className="border-t border-border pt-3 text-sm text-foreground">{t('voice')}</p>
          {isAdmin ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" size="sm" disabled={busy || !dirty || reserveValue === null}>{t('save')}</Button>
              <p role="status" className="text-sm text-foreground">{saved ? t('saved') : ''}</p>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
          )}
        </form>
      )}
    </div>
  )
}
