import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { requireSync } from '@/lib/sync/access'
import { previewSync } from '@/lib/sync/send'

/** GET /api/sync/preview — what the next sync would send. Local only; sends nothing. */
export async function GET(request: NextRequest) {
  const access = requireSync(request, 'admin')
  if ('denied' in access) return access.denied
  try {
    return NextResponse.json(await previewSync())
  } catch (err) {
    logger.error({ err }, 'GET /api/sync/preview error')
    return NextResponse.json({ error: 'Failed to build the preview' }, { status: 500 })
  }
}
