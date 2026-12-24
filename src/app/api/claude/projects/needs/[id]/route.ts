import { NextRequest, NextResponse } from 'next/server'
import { answer, idFrom, notFound } from '@/lib/project-needs/access'
import { findNeed } from '@/lib/project-needs/store'

/** GET /api/claude/projects/needs/[id] — one thing a project needs or needed, with the project's issues. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const id = idFrom((await params).id)
  return answer(request, () => {
    const found = id === null ? null : findNeed(id)
    return found ? NextResponse.json(found) : notFound()
  })
}
