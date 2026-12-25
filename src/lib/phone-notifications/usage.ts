/**
 * How many ntfy messages were sent and are left today. One plain GET with nothing of ours
 * in it: no topic, no account, no headers. ntfy counts for each internet address.
 */

const ACCOUNT_URL = 'https://ntfy.sh/v1/account'
const CACHE_MS = 60_000
const TIMEOUT_MS = 5_000

export interface Usage {
  sent: number
  left: number
  limit: number
}

let cached: { at: number; usage: Promise<Usage | null> } | null = null

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

async function ask(): Promise<Usage | null> {
  try {
    const response = await fetch(ACCOUNT_URL, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) return null
    const body = await response.json()
    const sent = count(body?.stats?.messages)
    const left = count(body?.stats?.messages_remaining)
    const limit = count(body?.limits?.messages)
    return sent === null || left === null || limit === null ? null : { sent, left, limit }
  } catch {
    return null
  }
}

/** Today's numbers, or null when they could not be checked. Kept for 60 seconds either way. */
export function ntfyUsage(now = Date.now()): Promise<Usage | null> {
  if (!cached || now - cached.at >= CACHE_MS) cached = { at: now, usage: ask() }
  return cached.usage
}
