import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../../messages/en.json'
import { useMissionControl } from '@/store'
import { NavRail } from '../nav-rail'

const navigate = vi.fn()
const prefetch = vi.fn()

vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  useNavigateToPanel: () => navigate,
  usePrefetchPanel: () => prefetch,
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }) }))

const renderRail = () =>
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <NavRail />
    </NextIntlClientProvider>,
  )

const sidebar = () => within(screen.getByRole('navigation', { name: 'Main navigation' }))
const link = (name: string) => sidebar().getByRole('link', { name })

/** Clicks and says whether the app stopped the browser's own handling. */
function click(element: HTMLElement, init: MouseEventInit = {}) {
  return !fireEvent.click(element, init)
}

beforeEach(() => {
  navigate.mockClear()
  prefetch.mockClear()
  useMissionControl.setState({
    sidebarExpanded: true,
    collapsedGroups: [],
    interfaceMode: 'full',
    dashboardMode: 'full',
    activeTab: 'tasks',
    currentUser: null,
  })
})
afterEach(cleanup)

describe('sidebar links', () => {
  it('gives each item the URL of its panel', () => {
    renderRail()
    expect(link('Overview')).toHaveAttribute('href', '/')
    expect(link('Tasks')).toHaveAttribute('href', '/tasks')
    expect(link('Tasks')).toHaveAttribute('aria-current', 'page')
    expect(link('Cost Tracker')).toHaveAttribute('href', '/cost-tracker')
    expect(link('Agent Tree')).toHaveAttribute('href', '/agent-hierarchy') // parent
    expect(link('Agent Tasks')).toHaveAttribute('href', '/project-needs') // nested
  })

  it('does not nest a button and a link', () => {
    renderRail()
    expect(document.querySelectorAll('a button, button a')).toHaveLength(0)
  })

  it('navigates in the app on a plain click', () => {
    renderRail()
    expect(click(link('Logs'))).toBe(true)
    expect(navigate).toHaveBeenCalledWith('logs')
  })

  it.each([
    ['cmd', { metaKey: true }],
    ['ctrl', { ctrlKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle button', { button: 1 }],
  ])('leaves a %s click to the browser', (_name, init) => {
    renderRail()
    expect(click(link('Logs'), init)).toBe(false)
    expect(click(link('Agent Tree'), init)).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('still prefetches on hover', () => {
    renderRail()
    fireEvent.mouseEnter(link('Logs'))
    expect(prefetch).toHaveBeenCalledWith('logs')
  })

  it('links the icons of the collapsed sidebar', () => {
    useMissionControl.setState({ sidebarExpanded: false })
    renderRail()
    expect(link('Logs')).toHaveAttribute('href', '/logs')
    expect(link('Logs')).toHaveAttribute('title', 'Logs')
    expect(link('Gateway')).toHaveAttribute('href', '/gateways') // goes to its first child
    expect(link('Agent Tasks')).toHaveAttribute('href', '/project-needs')
  })

  it('links the mobile bar and sheet, and closes the sheet only on a plain click', async () => {
    vi.useFakeTimers()
    renderRail()
    const bar = screen.getAllByRole('navigation').find(n => n.className.includes('md:hidden'))!
    expect(within(bar).getByRole('link', { name: 'Tasks' })).toHaveAttribute('href', '/tasks')
    fireEvent.click(within(bar).getByRole('button', { name: 'More' }))
    const sheetLink = () => screen.queryAllByRole('link', { name: 'Webhooks' }).at(-1)!
    expect(screen.getAllByRole('link', { name: 'Webhooks' })).toHaveLength(2)

    click(sheetLink(), { metaKey: true })
    await act(() => vi.advanceTimersByTimeAsync(300))
    expect(screen.getAllByRole('link', { name: 'Webhooks' })).toHaveLength(2)

    click(sheetLink())
    await act(() => vi.advanceTimersByTimeAsync(300))
    expect(navigate).toHaveBeenCalledWith('webhooks')
    expect(screen.getAllByRole('link', { name: 'Webhooks' })).toHaveLength(1)
    vi.useRealTimers()
  })

  it('links Settings and Activity in the account menu', () => {
    renderRail()
    fireEvent.click(sidebar().getByRole('button', { name: /User/ }))
    const settings = sidebar().getAllByRole('link', { name: 'Settings' }).at(-1)!
    expect(settings).toHaveAttribute('href', '/settings')
    expect(click(settings)).toBe(true)
    expect(navigate).toHaveBeenCalledWith('settings')
  })
})
