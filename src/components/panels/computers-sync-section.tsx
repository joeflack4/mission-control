'use client'

/** This copy's connection to another copy: settings, sync now, preview and the last result. */

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api-client'
import type { Preview } from '@/lib/sync/send'
import type { Interval, LastSync } from '@/lib/sync/settings'

interface SyncSettings extends LastSync {
  address: string
  intervalMinutes: Interval
  keySet: boolean
  serviceTokenSet: boolean
  running: boolean
}

const INTERVALS: Interval[] = [0, 5, 15, 60]
/** Offered when sync is first set up. */
const DEFAULT_INTERVAL: Interval = 15
const INPUT = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground'

export function ComputersSyncSection({ isAdmin }: { isAdmin: boolean }) {
  const t = useTranslations('computers')
  const locale = useLocale()
  const [settings, setSettings] = useState<SyncSettings | null>(null)
  const [address, setAddress] = useState('')
  const [key, setKey] = useState('')
  const [interval, setIntervalChoice] = useState<Interval>(DEFAULT_INTERVAL)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState<'save' | 'sync' | 'preview' | null>(null)
  const [error, setError] = useState<'loadFailed' | 'saveFailed' | 'syncFailed' | 'previewFailed' | null>(null)
  const [saved, setSaved] = useState(false)

  const apply = useCallback((next: SyncSettings) => {
    setSettings(next)
    setAddress(next.address)
    // Before setup, offer every 15 minutes. It takes an address and a key for anything to be sent.
    setIntervalChoice(next.address ? next.intervalMinutes : DEFAULT_INTERVAL)
  }, [])

  const load = useCallback(async () => {
    try {
      apply(await apiFetch<SyncSettings>('/api/sync/settings'))
    } catch {
      setError('loadFailed')
    }
  }, [apply])

  useEffect(() => {
    if (isAdmin) load()
  }, [isAdmin, load])

  const put = async (body: object) => {
    setBusy('save')
    setError(null)
    setSaved(false)
    try {
      apply(await apiFetch<SyncSettings>('/api/sync/settings', { method: 'PUT', body: JSON.stringify(body) }))
      setKey('')
      setClientId('')
      setClientSecret('')
      setPreview(null)
      setSaved(true)
    } catch {
      setError('saveFailed')
    }
    setBusy(null)
  }

  const save = (event: React.FormEvent) => {
    event.preventDefault()
    put({
      ...(address.trim() !== settings?.address ? { address: address.trim() } : {}),
      ...(key.trim() ? { key: key.trim() } : {}),
      ...(clientId.trim() && clientSecret.trim() ? { serviceToken: { clientId: clientId.trim(), clientSecret: clientSecret.trim() } } : {}),
      intervalMinutes: interval,
    })
  }

  const sync = async () => {
    setBusy('sync')
    setError(null)
    setSaved(false)
    try {
      await apiFetch('/api/sync/run', { method: 'POST' })
      setPreview(null)
    } catch {
      setError('syncFailed')
    }
    await load()
    setBusy(null)
  }

  const showPreview = async () => {
    if (preview) return setPreview(null)
    setBusy('preview')
    setError(null)
    try {
      setPreview(await apiFetch<Preview>('/api/sync/preview'))
    } catch {
      setError('previewFailed')
    }
    setBusy(null)
  }

  const when = (at: number) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' })
  const ready = Boolean(settings?.address && settings.keySet)
  const newAddress = Boolean(settings?.keySet && address.trim() !== settings.address)

  return (
    <section className="space-y-3" aria-labelledby="sync-local">
      <div>
        <h3 id="sync-local" className="text-base font-semibold text-foreground">{t('localTitle')}</h3>
        <p className="text-sm text-muted-foreground">{t('localNote')}</p>
      </div>

      {!isAdmin && <p className="text-sm text-foreground">{t('adminOnly')}</p>}

      {isAdmin && settings && (
        <>
          <form onSubmit={save} className="space-y-3 rounded-lg border border-border bg-card p-4">
            <div>
              <label htmlFor="sync-address" className="block text-xs text-muted-foreground">{t('address')}</label>
              <input id="sync-address" type="url" value={address} autoComplete="off" spellCheck={false} placeholder="https://"
                aria-describedby="sync-address-hint" onChange={e => setAddress(e.target.value)} className={INPUT} />
              <p id="sync-address-hint" className="mt-1 text-xs text-muted-foreground">{newAddress ? t('newAddressHint') : t('addressHint')}</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="sync-key" className="block text-xs text-muted-foreground">{t('key')}</label>
                <input id="sync-key" type="password" value={key} autoComplete="off" onChange={e => setKey(e.target.value)}
                  aria-describedby="sync-key-state" className={INPUT} />
                <p id="sync-key-state" className="mt-1 text-xs text-muted-foreground">{settings.keySet ? t('keySet') : t('keyNotSet')}</p>
              </div>
              <div>
                <label htmlFor="sync-interval" className="block text-xs text-muted-foreground">{t('automatic')}</label>
                <select id="sync-interval" value={interval} onChange={e => setIntervalChoice(Number(e.target.value) as Interval)} className={INPUT}>
                  {INTERVALS.map(minutes => (
                    <option key={minutes} value={minutes}>{minutes === 0 ? t('off') : t('everyMinutes', { count: minutes })}</option>
                  ))}
                </select>
              </div>
            </div>
            <details>
              <summary className="cursor-pointer text-sm text-foreground">{t('serviceToken')}</summary>
              <div className="mt-2 space-y-2">
                <p className="text-xs text-muted-foreground">{t('serviceTokenHint')}</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-xs text-muted-foreground">
                    CF-Access-Client-Id
                    <input value={clientId} autoComplete="off" spellCheck={false} onChange={e => setClientId(e.target.value)} className={INPUT} />
                  </label>
                  <label className="block text-xs text-muted-foreground">
                    CF-Access-Client-Secret
                    <input type="password" value={clientSecret} autoComplete="off" onChange={e => setClientSecret(e.target.value)} className={INPUT} />
                  </label>
                </div>
                {settings.serviceTokenSet && (
                  <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {t('serviceTokenSet')}
                    <Button type="button" size="xs" variant="outline" onClick={() => put({ serviceToken: null })}>{t('remove')}</Button>
                  </p>
                )}
              </div>
            </details>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" size="sm" disabled={busy !== null}>{t('save')}</Button>
              <span role="status" className="text-xs text-foreground">{saved ? t('saved') : ''}</span>
            </div>
          </form>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={sync} disabled={!ready || busy !== null}>
              {busy === 'sync' && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />}
              {busy === 'sync' ? t('syncing') : t('syncNow')}
            </Button>
            <Button type="button" size="sm" variant="outline" aria-expanded={preview !== null} onClick={showPreview} disabled={busy !== null}>
              {busy === 'preview' ? t('loading') : preview ? t('hidePreview') : t('preview')}
            </Button>
            {!ready && <span className="text-xs text-muted-foreground">{t('notSetUp')}</span>}
          </div>

          <div role="status" className="space-y-1 text-sm" data-testid="sync-result">
            {settings.lastError ? (
              <p className="text-red-400">{t(`errors.${settings.lastError.code}`)}{settings.lastError.status ? ` (HTTP ${settings.lastError.status})` : ''}</p>
            ) : settings.lastAttemptAt ? (
              <p className="text-foreground">{t('sentCount', { count: settings.lastSent })}</p>
            ) : null}
            {settings.lastAttemptAt && (
              <p className="text-xs text-muted-foreground">
                {settings.lastSuccessAt ? t('lastSuccess', { when: when(settings.lastSuccessAt) }) : t('noSuccess')}
              </p>
            )}
          </div>

          {preview && (
            <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="sync-preview">
              <h4 className="text-sm font-semibold text-foreground">{t('previewTitle')}</h4>
              <p className="text-xs text-muted-foreground">{t('previewNote')}</p>
              <ul className="text-sm text-foreground">
                {(['sessions', 'responses', 'claims'] as const).map(kind => (
                  <li key={kind}>{t(`waiting.${kind}`, preview.counts[kind])}</li>
                ))}
                <li>{t(preview.projects ? 'projectsWaiting' : 'projectsSame')}</li>
              </ul>
              <pre tabIndex={0} aria-label={t('sample')} className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-3 text-xs text-foreground [overflow-wrap:anywhere]">
                {JSON.stringify(preview.sample, null, 2)}
              </pre>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="text-sm text-red-400">{t(error)}</p>}
    </section>
  )
}
