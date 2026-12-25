import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../../messages/en.json'
import { useMissionControl } from '@/store'
import { PhoneNotificationsPanel } from '../phone-notifications-panel'

const api = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({ apiFetch: api, ApiError: class extends Error {} }))
afterEach(() => { cleanup(); api.mockReset() })

const settings = { finished: false, waiting_on_you: true, reserve_for_voice: 60, idle_reminder: false }

function open(left: number | null, role = 'admin') {
  useMissionControl.setState({ currentUser: { id: 1, username: 'demo', display_name: 'Demo', role: role as 'admin' } })
  api.mockImplementation(async (url: string) =>
    url.endsWith('/usage')
      ? { usage: left === null ? null : { sent: 250 - left, left, limit: 250 } }
      : { computer: 'demo-computer', settings, version: 'v1' })
  render(<NextIntlClientProvider locale="en" messages={messages}><PhoneNotificationsPanel /></NextIntlClientProvider>)
}

describe('phone notifications page', () => {
  it.each([[60, true], [61, false]])('warns when %i are left and 60 are kept: %s', async (left, warns) => {
    open(left)
    await screen.findByText(new RegExp(`Left: ${left} of 250`))
    expect(screen.queryByText(/Few messages are left/) !== null).toBe(warns)
  })

  it('says when it could not check', async () => {
    open(null)
    expect(await screen.findByText('Could not check.')).toBeInTheDocument()
  })

  it('sends only what was changed, with the version', async () => {
    open(100)
    fireEvent.click(await screen.findByRole('switch', { name: 'Push when an agent finishes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/phone-notifications', {
      method: 'PUT', body: JSON.stringify({ version: 'v1', changes: { finished: true } }),
    }))
  })

  it('gives a viewer no way to change', async () => {
    open(100, 'viewer')
    expect(await screen.findByRole('switch', { name: 'Push when an agent finishes' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })
})
