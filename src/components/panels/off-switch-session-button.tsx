'use client'

/** Stop or resume one session from the Agent Tree. Rendered only when the hook works. */

import { useTranslations } from 'next-intl'

export function OffSwitchSessionButton({ name, ruleId, onStop, onResume }: {
  name: string
  ruleId: string | null
  onStop: () => void
  onResume: (ruleId: string) => void
}) {
  const t = useTranslations('offSwitch')
  return (
    <button
      type="button"
      className={`shrink-0 whitespace-nowrap rounded border px-2 py-0.5 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${ruleId ? 'border-red-500/40 bg-red-500/10 text-foreground' : 'border-border text-foreground'}`}
      aria-label={t(ruleId ? 'treeResumeLabel' : 'treeStopLabel', { name })}
      onClick={() => (ruleId ? onResume(ruleId) : onStop())}
    >
      {ruleId ? `■ ${t('treeResume')}` : t('stop')}
    </button>
  )
}
