// @vitest-environment node
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from './migrations'

const mocks = vi.hoisted(() => ({ db: null as unknown, user: null as unknown, role: '' }))
vi.mock('@/lib/db', () => ({ getDatabase: () => mocks.db }))
vi.mock('@/lib/workspace-isolation', () => ({ denyUnscopedResourceForStrictWorkspace: () => null }))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null }))
vi.mock('@/lib/auth', () => ({
  requireRole: (_request: unknown, role: string) => {
    const ranks = ['viewer', 'operator', 'admin']
    return ranks.indexOf(mocks.role) >= ranks.indexOf(role) ? { user: mocks.user } : { error: 'Requires a higher role', status: 403 }
  },
}))

import { GET, POST } from '@/app/api/claude/groups/route'
import { addGroup, deleteGroup, moveGroup, readGroups, renameGroup, sortSession } from './agent-groups'

const names = () => readGroups().groups.map(g => g.name)
const idOf = (name: string) => readGroups().groups.find(g => g.name === name)!.id

let db: Database.Database
beforeEach(() => {
  db?.close()
  db = new Database(':memory:')
  runMigrations(db)
  mocks.db = db
  mocks.role = 'operator'
  mocks.user = { id: 7, username: 'owner' }
})
afterAll(() => db.close())

describe('agent groups store', () => {
  it('starts with two groups, the second folded', () => {
    expect(readGroups().groups.map(g => [g.name, g.startsFolded])).toEqual([['Care about now', false], ['Not now', true]])
  })

  it('keeps deleted groups deleted', () => {
    deleteGroup(idOf('Care about now'))
    deleteGroup(idOf('Not now'))
    expect(names()).toEqual([])
  })

  it('adds, renames and moves', () => {
    addGroup('  Later   on ')
    renameGroup(idOf('Later on'), 'later on')
    moveGroup(idOf('later on'), 'up')
    moveGroup(idOf('Care about now'), 'up')
    expect(names()).toEqual(['Care about now', 'later on', 'Not now'])
  })

  it('refuses empty, long, control characters and names already taken', () => {
    expect(() => addGroup('   ')).toThrow('Give the group a name')
    expect(() => addGroup('x'.repeat(41))).toThrow('40 characters')
    expect(() => addGroup('a\u0007b')).toThrow('plain text')
    expect(() => addGroup('NOT NOW')).toThrow('already has this name')
    expect(() => addGroup('not sorted')).toThrow('already has this name')
    expect(() => renameGroup(idOf('Not now'), 'care ABOUT now')).toThrow('already has this name')
    addGroup('Équipe')
    expect(() => addGroup('équipe')).toThrow('already has this name')
    addGroup('x'.repeat(40))
  })

  it('allows 30 groups', () => {
    for (let i = 3; i <= 30; i++) addGroup(`Group ${i}`)
    expect(() => addGroup('One more')).toThrow('30 groups at most')
  })

  it('moves a session between groups and takes it out when its group is deleted', () => {
    sortSession('aaa', idOf('Care about now'))
    sortSession('aaa', idOf('Not now'))
    sortSession('bbb', idOf('Care about now'))
    expect(readGroups().sessions).toEqual({ aaa: idOf('Not now'), bbb: idOf('Care about now') })
    sortSession('bbb', null)
    deleteGroup(idOf('Not now'))
    expect(readGroups().sessions).toEqual({})
    expect(() => sortSession('aaa', 999)).toThrow('No such group')
  })
})

describe('/api/claude/groups', () => {
  const url = 'http://localhost/api/claude/groups'
  const post = (body: unknown) => POST(new NextRequest(url, { method: 'POST', body: JSON.stringify(body) }))

  it('lets a viewer read but not change', async () => {
    mocks.role = 'viewer'
    expect((await GET(new NextRequest(url))).status).toBe(200)
    expect((await post({ action: 'add', name: 'Mine' })).status).toBe(403)
    expect(names()).not.toContain('Mine')
  })

  it.each([
    ['the global API key', { id: 0 }],
    ['an agent key', { id: -3, agent_name: 'bot', agent_id: 3 }],
  ])('refuses %s, even as admin', async (_name, user) => {
    mocks.role = 'admin'
    mocks.user = user
    expect((await post({ action: 'delete', id: idOf('Not now') })).status).toBe(403)
    expect(names()).toContain('Not now')
  })

  it('answers a change with the groups afterwards', async () => {
    const res = await post({ action: 'sort', sessionId: '3f9a1c2e-0000', groupId: idOf('Not now') })
    expect(res.status).toBe(200)
    expect((await res.json()).sessions).toEqual({ '3f9a1c2e-0000': idOf('Not now') })
  })

  it('says why a change is refused', async () => {
    expect((await post({ action: 'add', name: 'not now' })).status).toBe(409)
    expect((await post({ action: 'delete', id: 999 })).status).toBe(404)
    expect((await post({ action: 'sort', sessionId: '../x', groupId: null })).status).toBe(400)
    expect((await post({ action: 'drop' })).status).toBe(400)
  })
})
