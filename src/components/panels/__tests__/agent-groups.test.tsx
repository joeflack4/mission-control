import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HierarchyNode } from '@/lib/claude-hierarchy'
import { GroupedSessions, GroupMenu } from '../agent-groups'

const node = (id: string, needsInput = false, children: HierarchyNode[] = []) =>
  ({ id, name: `Session ${id}`, needsInput, children }) as HierarchyNode
const groups = {
  groups: [{ id: 1, name: 'Care about now', startsFolded: false }, { id: 2, name: 'Not now', startsFolded: true }],
  sessions: { a: 1, b: 2 },
}
const sessions = [node('a'), node('b', false, [node('b1', true)]), node('c')]
const row = (s: HierarchyNode) => <div key={s.id}>{s.name}</div>

describe('Agent Tree groups', () => {
  beforeEach(() => window.localStorage.clear())

  it('shows one plain list while no session is in a group', () => {
    render(<GroupedSessions sessions={sessions} groups={{ ...groups, sessions: {} }} row={row} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('Session c')).toBeInTheDocument()
  })

  it('splits by group, starts "Not now" folded and counts what needs input below it', () => {
    render(<GroupedSessions sessions={sessions} groups={groups} row={row} />)
    expect(screen.getAllByRole('region').map(r => r.getAttribute('aria-label'))).toEqual(['Care about now', 'Not now', 'Not sorted'])
    const notNow = within(screen.getByRole('region', { name: 'Not now' })).getByRole('button')
    expect(notNow).toHaveAttribute('aria-expanded', 'false')
    expect(notNow).toHaveTextContent('2 agents1 needs input')
    expect(screen.queryByText('Session b')).toBeNull()
  })

  it('remembers in the browser what was opened', () => {
    const first = render(<GroupedSessions sessions={sessions} groups={groups} row={row} />)
    fireEvent.click(screen.getByRole('button', { name: /Not now/ }))
    first.unmount()
    render(<GroupedSessions sessions={sessions} groups={groups} row={row} />)
    expect(screen.getByText('Session b')).toBeInTheDocument()
  })

  it('moves a session to a group and out of one', () => {
    const change = vi.fn()
    render(<GroupMenu session={sessions[0]} groups={groups} change={change} />)
    const menu = screen.getByRole('combobox', { name: 'Group of Session a' })
    fireEvent.change(menu, { target: { value: '2' } })
    fireEvent.change(menu, { target: { value: '' } })
    expect(change.mock.calls).toEqual([
      [{ action: 'sort', sessionId: 'a', groupId: 2 }],
      [{ action: 'sort', sessionId: 'a', groupId: null }],
    ])
  })
})
