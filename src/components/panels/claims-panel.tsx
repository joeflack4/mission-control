'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { apiFetch, ApiError } from '@/lib/api-client'
import type { ClaimSummary } from '@/lib/claims'
import type { ClaimResult } from '@/lib/claims/check'
import { useMissionControl } from '@/store'

interface Claim {
  id: string
  project: string | null
  sentence: string
  claimedAt: number
  result: ClaimResult | null
  reason: string | null
  evidenceUrl: string | null
  dismissed: boolean
}

interface ClaimsResponse {
  summary: ClaimSummary
  claims: Claim[]
}

type Outcome = ClaimResult | 'waiting'

/** List order: what needs a look comes first. */
const OUTCOMES: Outcome[] = ['contradicted', 'waiting', 'unchecked', 'confirmed']
const PERIODS = [1, 7, 30, 0]

/** A symbol and a word, so that the colour is never the only sign. */
const STYLE: Record<Outcome, { symbol: string; className: string }> = {
  contradicted: { symbol: '✕', className: 'border-red-500/40 bg-red-500/10 text-red-400' },
  waiting: { symbol: '○', className: 'border-border bg-secondary text-foreground' },
  unchecked: { symbol: '?', className: 'border-amber-500/40 bg-amber-500/10 text-amber-400' },
  confirmed: { symbol: '✓', className: 'border-green-500/40 bg-green-500/10 text-green-400' },
}

const outcomeOf = (claim: Claim): Outcome => claim.result ?? 'waiting'

const webAddress = (url: string | null) => (url && /^https?:\/\//i.test(url) ? url : null)

function Choice({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button type="button" size="xs" variant={pressed ? 'default' : 'outline'} aria-pressed={pressed} onClick={onClick}>
      {children}
    </Button>
  )
}

export function ClaimsPanel() {
  const t = useTranslations('claims')
  const locale = useLocale()
  const role = useMissionControl(state => state.currentUser?.role)
  const canChange = role === 'admin' || role === 'operator'

  const [data, setData] = useState<ClaimsResponse | null>(null)
  const [days, setDays] = useState(7)
  const [filter, setFilter] = useState<Outcome | 'all'>('all')
  const [showHidden, setShowHidden] = useState(false)
  const [checking, setChecking] = useState(false)
  const [loadError, setLoadError] = useState<'failed' | 'forbidden' | null>(null)
  const [actionError, setActionError] = useState<'checkFailed' | 'changeFailed' | null>(null)
  const hiddenToggle = useRef<HTMLButtonElement>(null)
  // Bumped when a row leaves the list, so the keyboard gets somewhere to be.
  const [rowMoved, setRowMoved] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)

  // A slower, older request must not overwrite the period picked after it.
  const latest = useRef(0)
  const daysRef = useRef(days)
  const load = useCallback(async () => {
    const request = ++latest.current
    try {
      const response = await apiFetch<ClaimsResponse>(`/api/claude/claims?days=${daysRef.current}`)
      if (request !== latest.current) return
      setData(response)
      setLoadError(null)
    } catch (err) {
      if (request !== latest.current) return
      setData(null)
      setLoadError(err instanceof ApiError && err.code === 'FORBIDDEN' ? 'forbidden' : 'failed')
    }
  }, [])

  useEffect(() => {
    daysRef.current = days
    load()
  }, [days, load])

  // After the new list is on screen: the toggle may only just have appeared, or gone.
  useEffect(() => {
    if (rowMoved > 0) (hiddenToggle.current ?? heading.current)?.focus()
  }, [rowMoved])

  const post = (body: object) => apiFetch('/api/claude/claims', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  const check = async () => {
    setChecking(true)
    setActionError(null)
    try {
      await post({ action: 'check' })
    } catch {
      setActionError('checkFailed')
    }
    await load()
    setChecking(false)
  }

  const setDismissed = async (id: string, dismissed: boolean) => {
    setActionError(null)
    try {
      await post({ action: 'dismiss', id, dismissed })
    } catch {
      setActionError('changeFailed')
    }
    await load()
    setRowMoved(count => count + 1)
  }

  const summary = data?.summary
  const hidden = data?.claims.filter(claim => claim.dismissed) ?? []
  // With nothing hidden left to show, fall back to the normal list.
  const viewingHidden = showHidden && hidden.length > 0
  const shown = viewingHidden
    ? hidden
    : (data?.claims ?? [])
        .filter(claim => !claim.dismissed && (filter === 'all' || outcomeOf(claim) === filter))
        // The API returns newest first, and sorting keeps that order within a result.
        .sort((a, b) => OUTCOMES.indexOf(outcomeOf(a)) - OUTCOMES.indexOf(outcomeOf(b)))
  const counts = summary && {
    contradicted: summary.contradicted,
    unchecked: summary.unchecked,
    waiting: summary.waiting,
    confirmed: summary.confirmed,
  }
  const said = (at: number) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <div className="p-4 space-y-4 max-w-5xl">
      <div>
        <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('periodLabel')}>
        <span className="text-xs text-muted-foreground" aria-hidden="true">{t('periodLabel')}</span>
        {PERIODS.map(period => (
          <Choice key={period} pressed={days === period} onClick={() => setDays(period)}>
            {period === 0 ? t('allTime') : t('days', { count: period })}
          </Choice>
        ))}
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
          <span>{loadError === 'forbidden' ? t('forbidden') : t('loadFailed')}</span>
          {loadError === 'failed' && <Button type="button" size="xs" variant="outline" onClick={load}>{t('retry')}</Button>}
        </div>
      )}
      {!data && !loadError && <Loader variant="panel" label={t('loading')} />}

      {summary && counts && (
        <>
          <section className="rounded-lg border border-border bg-card p-4 sm:p-5 space-y-3" data-testid="claims-summary">
            {summary.total === 0 ? (
              <p className="text-base text-foreground">{t('none')}</p>
            ) : (
              <>
                <p className="text-2xl sm:text-3xl font-bold text-foreground">
                  {t('score', { confirmed: summary.confirmed, total: summary.total })}
                </p>
                <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
                  <li className={summary.contradicted > 0 ? 'text-red-400' : 'text-muted-foreground'}>{t('countContradicted', { count: summary.contradicted })}</li>
                  <li className={summary.unchecked > 0 ? 'text-amber-400' : 'text-muted-foreground'}>{t('countUnchecked', { count: summary.unchecked })}</li>
                  <li className={summary.waiting > 0 ? 'text-foreground' : 'text-muted-foreground'}>{t('countWaiting', { count: summary.waiting })}</li>
                </ul>
              </>
            )}
            {canChange && (
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-1">
                <Button type="button" className="shrink-0 self-start sm:self-auto" onClick={check} disabled={checking}>
                  {checking && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />}
                  {checking ? t('checking') : t('check')}
                </Button>
                <p className="text-xs text-muted-foreground" role="status">
                  {checking ? t('checkingNote') : t('checkNote')}
                </p>
              </div>
            )}
            {actionError && <p role="alert" className="text-sm text-red-400">{t(actionError)}</p>}
          </section>

          <p className="text-xs text-muted-foreground">{t('limits')}</p>

          <div className="flex flex-wrap items-center gap-2">
            {!viewingHidden && (
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('filterLabel')}>
                <span className="text-xs text-muted-foreground" aria-hidden="true">{t('filterLabel')}</span>
                <Choice pressed={filter === 'all'} onClick={() => setFilter('all')}>{t('all')} ({summary.total})</Choice>
                {OUTCOMES.map(outcome => (
                  <Choice key={outcome} pressed={filter === outcome} onClick={() => setFilter(outcome)}>
                    {t(`result.${outcome}`)} ({counts[outcome]})
                  </Choice>
                ))}
              </div>
            )}
            {hidden.length > 0 && (
              <Button ref={hiddenToggle} type="button" size="xs" variant="ghost" className="ml-auto" aria-pressed={viewingHidden} onClick={() => setShowHidden(!viewingHidden)}>
                {viewingHidden ? t('backToClaims') : t('showHidden', { count: hidden.length })}
              </Button>
            )}
          </div>

          {shown.length === 0 ? (
            summary.total > 0 && <p className="py-6 text-center text-sm text-muted-foreground">{t('noneMatch')}</p>
          ) : (
            <ul className="space-y-2">
              {shown.map(claim => {
                const outcome = outcomeOf(claim)
                const evidence = webAddress(claim.evidenceUrl)
                return (
                  <li key={claim.id} className="rounded-lg border border-border bg-card p-3" data-testid="claim-row">
                    <div className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-3">
                      <span className={`inline-flex shrink-0 self-start items-center gap-1.5 rounded border px-2 py-0.5 text-xs font-medium sm:w-36 ${STYLE[outcome].className}`}>
                        <span aria-hidden="true">{STYLE[outcome].symbol}</span>
                        {t(`result.${outcome}`)}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                        {/* Text from transcripts is untrusted: React renders it as plain text. */}
                        <p className="text-sm text-foreground">{claim.sentence}</p>
                        {claim.reason && <p className="text-sm text-muted-foreground" lang="en">{claim.reason}</p>}
                        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          {claim.project && <span>{claim.project}</span>}
                          <span>{t('said', { when: said(claim.claimedAt) })}</span>
                          {evidence && (
                            <a href={evidence} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
                              {t('evidence')}
                            </a>
                          )}
                        </p>
                      </div>
                      {canChange && (
                        <Button type="button" size="xs" variant="ghost" className="shrink-0 self-end sm:self-start" onClick={() => setDismissed(claim.id, !claim.dismissed)}>
                          {claim.dismissed ? t('restore') : t('notAClaim')}
                        </Button>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </div>
  )
}
