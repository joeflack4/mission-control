import path from 'node:path'
import { config } from '@/lib/config'

/** The hook's name, both in the repo and in the data folder. */
const HOOK_FILE = 'off-switch.mjs'

/** Everything the hook reads and writes is in this one folder of the data folder. */
export const offSwitchDir = () => path.resolve(config.dataDir, 'off-switch')
export const rulesPath = () => path.join(offSwitchDir(), 'rules.json')
export const logPath = () => path.join(offSwitchDir(), 'refused.jsonl')
export const installedScriptPath = () => path.join(offSwitchDir(), HOOK_FILE)
export const installRecordPath = () => path.join(offSwitchDir(), 'installed.json')
export const sourceScriptPath = () => path.join(process.cwd(), 'scripts', 'hooks', HOOK_FILE)
export const settingsPath = () => path.resolve(config.claudeHome, 'settings.json')
