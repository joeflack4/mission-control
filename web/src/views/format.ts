/** How amounts, counts and times are written. Times are in the server's zone (TZ). */

export { formatCount, formatDay, formatUsd } from '../../../src/components/panels/claude-format'

export const LOCALE = 'en-US'
export const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

const DATE_TIME = new Intl.DateTimeFormat(LOCALE, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
})

export const dateTime = (ms: number): string => DATE_TIME.format(ms)

/** "4 min ago" for today's news, else the date and time. */
export function ago(ms: number, now: number): string {
  const minutes = Math.floor((now - ms) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`
  return dateTime(ms)
}

export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count.toLocaleString(LOCALE)} ${count === 1 ? one : many}`
