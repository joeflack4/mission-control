/**
 * Asks the hook script itself which patterns there are and what would match, so that the
 * page can never say something else than the hook does. Nothing that is tested is run.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { hookStatus, nodePath } from '@/lib/off-switch/install'
import { installedScriptPath, sourceScriptPath } from '@/lib/off-switch/paths'
import type { ApprovalSettings, HookReadiness, Kind, Match } from './types'

function ask<T>(mode: '--catalog' | '--explain', input: object): T {
  const out = execFileSync(nodePath(), [sourceScriptPath(), mode], {
    input: JSON.stringify(input),
    timeout: 5000,
    encoding: 'utf8',
    env: {} as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  return JSON.parse(out) as T
}

let catalog: Record<Kind, string[]> | null = null
export const patternCatalog = () => (catalog ??= ask<Record<Kind, string[]>>('--catalog', {}))

/** Every rule that would match, the one that counts first. */
export function explain(approvals: ApprovalSettings, type: 'tool' | 'command', value: string): Match[] {
  const call = type === 'command' ? { tool_name: 'Bash', tool_input: { command: value } } : { tool_name: value, tool_input: {} }
  return ask<Match[]>('--explain', { approvals, call })
}

export function hookReadiness(): HookReadiness {
  const { state, works } = hookStatus()
  if (!works) return 'notWorking'
  try {
    if (!fs.readFileSync(installedScriptPath(), 'utf8').includes("'approvals.json'")) return 'oldScript'
  } catch {
    return 'notWorking'
  }
  return state === 'outdated' ? 'outdated' : 'ready'
}
