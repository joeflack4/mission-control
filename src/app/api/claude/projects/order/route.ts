import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { answer } from '@/lib/project-needs/access'
import { saveOrder } from '@/lib/project-needs/store'

const body = z.strictObject({ order: z.array(z.string().min(1).max(120)).max(500) })

/** PUT /api/claude/projects/order — the order in which the page shows the projects. */
export const PUT = (request: NextRequest) => answer(request, async () => {
  const parsed = body.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Send { "order": [project IDs] }' }, { status: 400 })
  const order = [...new Set(parsed.data.order)]
  saveOrder(order)
  return NextResponse.json({ order })
})
