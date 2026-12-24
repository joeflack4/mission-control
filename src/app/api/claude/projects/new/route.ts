import { NextRequest, NextResponse } from 'next/server'
import { countNew } from '@/lib/project-needs'
import { answer } from '@/lib/project-needs/access'

/** GET /api/claude/projects/new — how many agents said something the list doesn't have yet. Reads this computer only and changes no list. */
export const GET = (request: NextRequest) => answer(request, async () => NextResponse.json({ count: await countNew() }))
