'use client'

/**
 * Computers: on a receiving copy, what each computer sent; on a local copy, where it
 * sends updates. Names that came from another computer are only ever rendered as text.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import type { ComputerSummary, ComputerTotals } from '@/lib/sync/receive'
import { useMissionControl } from '@/store'
import { formatUsd } from './claude-format'
import { ComputersSyncSection } from './computers-sync-section'

type Computers =
  | { receiving: false }
  | { receiving: true; computers: ComputerSummary[]; total: ComputerTotals }

const OFFLINE_AFTER_MS = 24 * 60 * 60 * 1000

type Presence = 'online' | 'offline' | 'never' | 'cancelled'

const presenceOf = (computer: ComputerSummary): Presence => {
  if (computer.cancelled) return 'cancelled'
  if (computer.lastSyncAt === null) return 'never'
  return Date.now() - computer.lastSyncAt > OFFLINE_AFTER_MS ? 'offline' : 'online'
}

/** A symbol and a word, so that the colour is never the only sign. */
const BADGE: Record<Presence, { symbol: string; className: string }> = {
  online: { symbol: '●', className: 'border-green-500/40 bg-green-500/10 text-green-400' },
  offline: { symbol: '○', className: 'border-amber-500/40 bg-amber-500/10 text-amber-400' },
  never: { symbol: '○', className: 'border-border bg-secondary text-foreground' },
  cancelled: { symbol: '✕', className: 'border-red-500/40 bg-red-500/10 text-red-400' },
}

function Totals({ totals }: { totals: ComputerTotals }) {
  const t = useTranslations('computers')
  const locale = useLocale()
  const items = [
    [t('sessions'), totals.sessions.toLocaleString(locale)],
    [t('cost'), formatUsd(locale, totals.cost)],
    [t('claims'), t('claimsValue', { confirmed: totals.claimsConfirmed, total: totals.claimsTotal })],
  ]
  return (
    <>
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {items.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {totals.unpricedTokens > 0 && <p className="text-xs text-amber-400">{t('unpriced', { count: totals.unpricedTokens })}</p>}
    </>
  )
}

function NewKey({ name, value, onDone }: { name: string; value: string; onDone: () => void }) {
  const t = useTranslations('computers')
  const [copied, setCopied] = useState<boolean | null>(null)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => field.current?.focus(), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
    } catch {
      field.current?.select()
      setCopied(false)
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      <label htmlFor="sync-new-key" className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">
        {t('newKeyFor', { name })}
      </label>
      <p className="text-xs text-foreground">{t('newKeyOnce')}</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input id="sync-new-key" ref={field} readOnly value={value} onFocus={e => e.target.select()}
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs text-foreground" />
        <Button type="button" size="sm" onClick={copy}>{t('copy')}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onDone}>{t('done')}</Button>
      </div>
      <p role="status" className="text-xs text-foreground">{copied === null ? '' : copied ? t('copied') : t('copyByHand')}</p>
    </div>
  )
}

function Receiving({ data, isAdmin, reload }: {
  data: Extract<Computers, { receiving: true }>
  isAdmin: boolean
  reload: () => Promise<void>
}) {
  const t = useTranslations('computers')
  const locale = useLocale()
  const [name, setName] = useState('')
  const [newKey, setNewKey] = useState<{ name: string; value: string } | null>(null)
  const [confirming, setConfirming] = useState<number | null>(null)
  const [error, setError] = useState<'nameTaken' | 'changeFailed' | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const change = async (body: object): Promise<{ key?: string } | null> => {
    setError(null)
    try {
      const result = await apiFetch<{ key?: string }>('/api/sync/computers', { method: 'POST', body: JSON.stringify(body) })
      await reload()
      return result
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409 ? 'nameTaken' : 'changeFailed')
      return null
    }
  }

  const add = async (event: React.FormEvent) => {
    event.preventDefault()
    const wanted = name.trim()
    if (!wanted) return
    const result = await change({ action: 'add', name: wanted })
    if (!result?.key) return
    setNewKey({ name: wanted, value: result.key })
    setName('')
  }

  const replace = async (computer: ComputerSummary) => {
    const result = await change({ action: 'new_key', id: computer.id })
    if (result?.key) setNewKey({ name: computer.name, value: result.key })
  }

  const cancel = async (id: number) => {
    await change({ action: 'cancel', id })
    setConfirming(null)
    heading.current?.focus()
  }

  const when = (at: number) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <section className="space-y-3" aria-labelledby="sync-receiving">
      <div>
        <h3 id="sync-receiving" ref={heading} tabIndex={-1} className="text-base font-semibold text-foreground">{t('receivingTitle')}</h3>
        <p className="text-sm text-muted-foreground">{t('receivingNote')}</p>
      </div>

      {data.computers.length === 0 ? (
        <p className="text-sm text-foreground">{t('noComputers')}</p>
      ) : (
        <>
          <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="all-computers">
            <h4 className="text-sm font-semibold text-foreground">{t('allComputers')}</h4>
            <Totals totals={data.total} />
          </div>
          <ul className="space-y-2">
            {data.computers.map(computer => {
              const presence = presenceOf(computer)
              return (
                <li key={computer.id} className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="computer-row">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="min-w-0 text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{computer.name}</h4>
                    <span className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs font-medium ${BADGE[presence].className}`}>
                      <span aria-hidden="true">{BADGE[presence].symbol}</span>
                      {t(`presence.${presence}`)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {computer.lastSyncAt === null ? t('neverSynced') : t('lastSync', { when: when(computer.lastSyncAt) })}
                    </span>
                  </div>
                  <Totals totals={computer} />
                  {isAdmin && (
                    <div className="flex flex-wrap items-center gap-2">
                      {confirming === computer.id ? (
                        <>
                          <span className="text-xs text-foreground">{t('cancelConfirm')}</span>
                          <Button type="button" size="xs" variant="destructive" autoFocus onClick={() => cancel(computer.id)}>{t('cancelYes')}</Button>
                          <Button type="button" size="xs" variant="outline" onClick={() => setConfirming(null)}>{t('keep')}</Button>
                        </>
                      ) : (
                        <>
                          <Button type="button" size="xs" variant="outline" onClick={() => replace(computer)}>{t('replaceKey')}</Button>
                          {!computer.cancelled && (
                            <Button type="button" size="xs" variant="outline" onClick={() => setConfirming(computer.id)}>{t('cancelKey')}</Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}

      {isAdmin && (
        <>
          <form onSubmit={add} className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="min-w-0 sm:w-72">
              <label htmlFor="sync-computer-name" className="block text-xs text-muted-foreground">{t('computerName')}</label>
              <input id="sync-computer-name" value={name} maxLength={60} autoComplete="off" onChange={e => setName(e.target.value)}
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground" />
            </div>
            <Button type="submit" size="sm" disabled={!name.trim()}>{t('addComputer')}</Button>
          </form>
          {newKey && <NewKey key={newKey.value} name={newKey.name} value={newKey.value} onDone={() => { setNewKey(null); heading.current?.focus() }} />}
          {error && <p role="alert" className="text-sm text-red-400">{t(error)}</p>}
        </>
      )}
    </section>
  )
}

export function ComputersPanel() {
  const t = useTranslations('computers')
  const isAdmin = useMissionControl(state => state.currentUser?.role) === 'admin'
  const [data, setData] = useState<Computers | null>(null)
  const [loadError, setLoadError] = useState<'loadFailed' | 'forbidden' | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<Computers>('/api/sync/computers'))
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof ApiError && err.code === 'FORBIDDEN' ? 'forbidden' : 'loadFailed')
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(load, 15_000)
    return () => clearInterval(timer)
  }, [load])

  return (
    <div className="max-w-5xl space-y-6 p-4">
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

      {data?.receiving && <Receiving data={data} isAdmin={isAdmin} reload={load} />}
      {data && <ComputersSyncSection isAdmin={isAdmin} />}

      <section className="grid gap-3 rounded-lg border border-border bg-card p-4 sm:grid-cols-2" aria-label={t('privacyLabel')}>
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('sentTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('sentText')}</p>
        </div>
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('neverTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('neverText')}</p>
        </div>
        <div className="sm:col-span-2">
          <h3 className="text-sm font-semibold text-foreground">{t('projectsTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('projectsText')}</p>
        </div>
      </section>
    </div>
  )
}
