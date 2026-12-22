/** How the Claude Code cost page writes amounts, counts and days. */

export function formatUsd(locale: string, usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return '$' + usd.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export const formatCount = (locale: string, value: number) =>
  value.toLocaleString(locale, { notation: 'compact', maximumFractionDigits: 1 })

/** `YYYY-MM-DD` as a short date, without shifting it into the browser's time zone. */
export function formatDay(locale: string, date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day).toLocaleDateString(locale, { month: 'short', day: 'numeric' })
}
