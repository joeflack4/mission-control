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
