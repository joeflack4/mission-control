import { NextRequest, NextResponse } from 'next/server'
import { answer, idFrom, notFound } from '@/lib/project-needs/access'
import { findWork } from '@/lib/project-needs/store'

/** GET /api/claude/projects/work/[id] — what an agent is or was doing, and everything written down about it. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const id = idFrom((await params).id)
  return answer(request, () => {
    const found = id === null ? null : findWork(id)
    return found ? NextResponse.json(found) : notFound()
  })
}
