/**
 * How many ntfy messages were sent and are left today. One plain GET with nothing of ours
 * in it: no topic, no account, no headers. ntfy counts for each internet address.
 */

const ACCOUNT_URL = 'https://ntfy.sh/v1/account'
const CACHE_MS = 60_000
const TIMEOUT_MS = 5_000
/** The real answer is under 1 KB. */
const MAX_BYTES = 64 * 1024

export interface Usage {
  sent: number
  left: number
  limit: number
}

let cached: { at: number; usage: Promise<Usage | null> } | null = null

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

/** The answer as text, or null when it is too long. Counted as it unpacks, so a small one can't grow huge. */
async function readText(response: Response): Promise<string | null> {
  if (!response.body) return null
  const chunks: Uint8Array[] = []
  let size = 0
  // Leaving the loop also ends the download.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > MAX_BYTES) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function ask(): Promise<Usage | null> {
  try {
    const response = await fetch(ACCOUNT_URL, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) return null
    const text = await readText(response)
    if (text === null) return null
    const body = JSON.parse(text)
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
