import { NextRequest, NextResponse } from 'next/server'
import { ntfyUsage } from '@/lib/phone-notifications/usage'
import { requireSync as requireSignedInAdmin } from '@/lib/sync/access'

/** GET /api/phone-notifications/usage: today's ntfy numbers. Viewer or above. */
export async function GET(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'viewer')
  if ('denied' in access) return access.denied
  // A copy that hasn't set up a notifications file never contacts ntfy.
  const usage = process.env.MC_NOTIFICATIONS_FILE ? await ntfyUsage() : null
  return NextResponse.json({ usage })
}
