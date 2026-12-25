import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { explain } from '@/lib/approvals/hook'
import { BrokenApprovalsError, readApprovals } from '@/lib/approvals/settings'
import { logger } from '@/lib/logger'
import { mutationLimiter } from '@/lib/rate-limit'
import { requireSync as requireSignedInAdmin } from '@/lib/sync/access'

const testSchema = z.strictObject({ type: z.enum(['tool', 'command']), value: z.string().min(1).max(4000) })

/** Who has a test running: one at a time for each. */
const testing = new Set<string>()

/** POST /api/approvals/test: which rules would match a command or a tool. Nothing is run. */
export async function POST(request: NextRequest) {
  const access = requireSignedInAdmin(request, 'viewer')
  if ('denied' in access) return access.denied
  const limited = mutationLimiter(request)
  if (limited) return limited

  const who = `${access.user.id}:${access.user.username}`
  if (testing.has(who)) return NextResponse.json({ error: 'A test is still running. Try again in a moment.' }, { status: 429 })
  testing.add(who)
  try {
    const parsed = testSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Not a valid request' }, { status: 400 })
    return NextResponse.json({ matches: await explain(readApprovals(), parsed.data.type, parsed.data.value) })
  } catch (err) {
    if (err instanceof BrokenApprovalsError) return NextResponse.json({ error: err.message }, { status: 409 })
    logger.error({ err }, 'POST /api/approvals/test error')
    return NextResponse.json({ error: 'Failed to test' }, { status: 500 })
  } finally {
    testing.delete(who)
  }
}
