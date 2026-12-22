import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync } from '@/lib/sync/access'
import { runSync } from '@/lib/sync/send'

/** POST /api/sync/run — sync now. The answer is the result, whether it worked or not. */
export async function POST(request: NextRequest) {
  const access = requireSync(request, 'admin')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  try {
    const result = await runSync()
    return result
      ? NextResponse.json(result)
      : NextResponse.json({ error: 'A sync is already running' }, { status: 409 })
  } catch (err) {
    logger.error({ err }, 'POST /api/sync/run error')
    return NextResponse.json({ error: 'Failed to sync' }, { status: 500 })
  }
}
