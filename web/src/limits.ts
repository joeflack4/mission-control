/** A count per name in a time window, in memory. It starts again when the app restarts. */
export function rateLimiter(maxRequests: number, windowMs: number, now: () => number) {
  const seen = new Map<string, { count: number; until: number }>()
  return (name: string): boolean => {
    const time = now()
    let entry = seen.get(name)
    if (!entry || entry.until <= time) {
      if (seen.size >= 10_000) seen.clear()
      entry = { count: 0, until: time + windowMs }
      seen.set(name, entry)
    }
    return ++entry.count <= maxRequests
  }
}

export const LOGIN_WINDOW_MS = 15 * 60 * 1000
export const LOGIN_PER_ADDRESS = 5

/**
 * One home or office usually has a whole IPv6 /64 to itself, so its addresses count as
 * one. Anything else counts as it is.
 */
export function addressGroup(address: string): string {
  if (!address.includes(':')) return address
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return mapped[1]
  const [head, tail] = address.split('%')[0].split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const after = tail ? tail.split(':').length : 0
    while (groups.length < 8 - after) groups.push('0')
  }
  return `${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':')}::/64`
}
