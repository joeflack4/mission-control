/**
 * Asks the hook script itself which patterns there are and what would match, so that the
 * page can never say something else than the hook does. Nothing that is tested is run.
 */

import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { hookStatus, nodePath } from '@/lib/off-switch/install'
import { installedScriptPath, sourceScriptPath } from '@/lib/off-switch/paths'
import type { ApprovalSettings, HookReadiness, Kind, Match } from './types'

const options = () => ({ timeout: 5000, encoding: 'utf8' as const, env: {} as NodeJS.ProcessEnv })

let catalog: Record<Kind, string[]> | null = null
/** Asked for once, when first needed. */
export function patternCatalog(): Record<Kind, string[]> {
  catalog ??= JSON.parse(execFileSync(nodePath(), [sourceScriptPath(), '--catalog'], { ...options(), input: '{}' })) as Record<Kind, string[]>
  return catalog
}

/** Every rule that would match, the one that counts first. The app goes on while the hook works. */
export function explain(approvals: ApprovalSettings, type: 'tool' | 'command', value: string): Promise<Match[]> {
  const call = type === 'command' ? { tool_name: 'Bash', tool_input: { command: value } } : { tool_name: value, tool_input: {} }
  return new Promise((resolve, reject) => {
    const child = execFile(nodePath(), [sourceScriptPath(), '--explain'], options(), (err, out) => {
      try {
        if (err) throw err
        resolve(JSON.parse(out) as Match[])
      } catch (failed) {
        reject(failed)
      }
    })
    // A script that is gone before it has read everything must not take the app with it.
    child.stdin!.on('error', () => {})
    child.stdin!.end(JSON.stringify({ approvals, call }))
  })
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
