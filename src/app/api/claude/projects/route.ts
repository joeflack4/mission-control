import { NextRequest, NextResponse } from 'next/server'
import { currentTasks, startRefresh } from '@/lib/project-needs'
import { answer } from '@/lib/project-needs/access'
import { skillInstalled } from '@/lib/project-needs/skill'

/** GET /api/claude/projects — the last refresh: what each project needs, its issues in two sets, and the agents running then. */
export const GET = (request: NextRequest) => answer(request, () => NextResponse.json(currentTasks()))

/** POST /api/claude/projects — start a refresh: read the agents and issues again, and have Claude update the list. */
export const POST = (request: NextRequest) => answer(request, () => {
  if (!skillInstalled()) return NextResponse.json({ error: 'The project-needs skill is not installed' }, { status: 409 })
  startRefresh()
  return NextResponse.json(currentTasks(), { status: 202 })
})
