/** Who may change a task's checks. The point is to check the agent, so an agent never may. */

import { NextResponse } from 'next/server'
import type { User } from '@/lib/auth'

/** An agent key, or anything that says it acts for an agent. */
export function isAgent(user: User): boolean {
  return Boolean(user.agent_name) || user.agent_id != null || user.id < 0
}

export function denyAgents(user: User): NextResponse | null {
  return isAgent(user) ? NextResponse.json({ error: 'Agents cannot change or run checks' }, { status: 403 }) : null
}
