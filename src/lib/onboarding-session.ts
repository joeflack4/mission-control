export const ONBOARDING_SESSION_DISMISSED_KEY = 'mc-onboarding-dismissed'
export const ONBOARDING_SESSION_REPLAY_KEY = 'mc-onboarding-replay'

export interface OnboardingSessionDecisionParams {
  isAdmin: boolean
  serverShowOnboarding: boolean
  completed: boolean
  skipped: boolean
  dismissedThisSession: boolean
  /** The tab was opened to see a panel, so a finished wizard mustn't cover it. */
  openedFromLink?: boolean
}

/**
 * Whether this page was opened to see a particular panel: its address names one, or it was
 * opened from inside the app (a sidebar item in a new tab). Signing in doesn't count.
 */
export function isOpenedFromLink(location: { pathname: string; origin: string }, referrer: string): boolean {
  if (location.pathname !== '/') return true
  if (!referrer.startsWith(`${location.origin}/`)) return false
  return new URL(referrer).pathname !== '/login'
}

export interface OnboardingSessionDecision {
  shouldOpen: boolean
  replayFromStart: boolean
}

export function getOnboardingSessionDecision(
  params: OnboardingSessionDecisionParams
): OnboardingSessionDecision {
  if (!params.isAdmin || params.dismissedThisSession) {
    return { shouldOpen: false, replayFromStart: false }
  }

  if (params.serverShowOnboarding) {
    return { shouldOpen: true, replayFromStart: false }
  }

  if ((params.completed || params.skipped) && !params.openedFromLink) {
    return { shouldOpen: true, replayFromStart: true }
  }

  return { shouldOpen: false, replayFromStart: false }
}

export function readOnboardingDismissedThisSession(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.sessionStorage.getItem(ONBOARDING_SESSION_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

export function markOnboardingDismissedThisSession(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(ONBOARDING_SESSION_DISMISSED_KEY, '1')
  } catch {}
}

export function clearOnboardingDismissedThisSession(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(ONBOARDING_SESSION_DISMISSED_KEY)
  } catch {}
}

export function readOnboardingReplayFromStart(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.sessionStorage.getItem(ONBOARDING_SESSION_REPLAY_KEY) === '1'
  } catch {
    return false
  }
}

export function markOnboardingReplayFromStart(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(ONBOARDING_SESSION_REPLAY_KEY, '1')
  } catch {}
}

export function clearOnboardingReplayFromStart(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(ONBOARDING_SESSION_REPLAY_KEY)
  } catch {}
}
