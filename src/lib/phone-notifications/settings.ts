/** The switches this page knows in the notifications file, and nothing else in it. */

/** What the hooks do when a key is missing, so the page shows the same. */
export const DEFAULTS = {
  finished: false,
  waiting_on_you: true,
  reserve_for_voice: 60,
  idle_reminder: false,
}

export type Settings = typeof DEFAULTS
export type SettingName = keyof Settings

/** Where each one is in the file. */
export const KEYS: Record<SettingName, readonly [section: string, key: string]> = {
  finished: ['phone_push', 'finished'],
  waiting_on_you: ['phone_push', 'waiting_on_you'],
  reserve_for_voice: ['phone_push', 'reserve_for_voice'],
  idle_reminder: ['mac_speech', 'idle_reminder'],
}

export const MAX_RESERVE = 1_000_000

export type FileProblem =
  | 'unset' | 'relative' | 'missing' | 'notFile' | 'unreadable' | 'tooLarge'
  | 'invalid' | 'wrongType' | 'stale' | 'busy' | 'failed'
