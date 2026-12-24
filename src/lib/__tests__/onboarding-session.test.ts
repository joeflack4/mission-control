import { describe, expect, it } from 'vitest'
import { getOnboardingSessionDecision, isOpenedFromLink } from '@/lib/onboarding-session'

describe('onboarding-session', () => {
  it('opens onboarding for admins when the server says it should show', () => {
    expect(
      getOnboardingSessionDecision({
        isAdmin: true,
        serverShowOnboarding: true,
        completed: false,
        skipped: false,
        dismissedThisSession: false,
      })
    ).toEqual({ shouldOpen: true, replayFromStart: false })
  })

  it('replays onboarding from the start on a fresh session after completion', () => {
    expect(
      getOnboardingSessionDecision({
        isAdmin: true,
        serverShowOnboarding: false,
        completed: true,
        skipped: false,
        dismissedThisSession: false,
      })
    ).toEqual({ shouldOpen: true, replayFromStart: true })
  })

  it('does not reopen onboarding once dismissed in the current session', () => {
    expect(
      getOnboardingSessionDecision({
        isAdmin: true,
        serverShowOnboarding: false,
        completed: true,
        skipped: false,
        dismissedThisSession: true,
      })
    ).toEqual({ shouldOpen: false, replayFromStart: false })
  })

  it('does not cover a panel opened from a link with a finished wizard', () => {
    const finished = { isAdmin: true, serverShowOnboarding: false, completed: true, skipped: false, dismissedThisSession: false }
    expect(getOnboardingSessionDecision({ ...finished, openedFromLink: true }).shouldOpen).toBe(false)
    // A first run is still shown.
    expect(getOnboardingSessionDecision({ ...finished, completed: false, serverShowOnboarding: true, openedFromLink: true }).shouldOpen).toBe(true)
  })

  it('tells a tab opened for a panel from a fresh visit', () => {
    const at = (pathname: string) => ({ pathname, origin: 'http://localhost:3000' })
    expect(isOpenedFromLink(at('/tasks'), '')).toBe(true)
    expect(isOpenedFromLink(at('/'), 'http://localhost:3000/tasks')).toBe(true)
    expect(isOpenedFromLink(at('/'), '')).toBe(false)
    expect(isOpenedFromLink(at('/'), 'http://localhost:3000/login')).toBe(false)
    expect(isOpenedFromLink(at('/'), 'http://localhost:30001/tasks')).toBe(false)
  })

  it('never opens onboarding for non-admin users', () => {
    expect(
      getOnboardingSessionDecision({
        isAdmin: false,
        serverShowOnboarding: true,
        completed: false,
        skipped: false,
        dismissedThisSession: false,
      })
    ).toEqual({ shouldOpen: false, replayFromStart: false })
  })
})
