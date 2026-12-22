import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({
  isolation: 'shared',
  role: 'operator' as 'viewer' | 'operator' | null,
  agent: null as string | null,
}))

vi.mock('@/lib/auth', () => ({
  requireRole: vi.fn((_request: unknown, needed: 'viewer' | 'operator') => {
    if (!state.role) return { error: 'Authentication required', status: 401 }
    if (needed === 'operator' && state.role === 'viewer') return { error: 'Requires operator role', status: 403 }
    return { user: { id: 1, username: 'demo', role: state.role, agent_name: state.agent, workspace_id: 1, tenant_id: 1 } }
  }),
}))
vi.mock('@/lib/db', () => ({
  getDatabase: () => ({
    prepare: () => ({ get: () => ({ id: 1, tenant_id: 1, isolation: state.isolation }) }),
  }),
  logAuditEvent: vi.fn(),
}))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: vi.fn(() => null) }))
vi.mock('@/lib/claude-sessions', () => ({
  scanClaudeResponses: vi.fn(async () => [
    { task: 'nightly', record: { skill: 'plugin:Tidy' } },
    { record: { skill: null } },
  ]),
}))
vi.mock('@/lib/claude-skill-names', async (importOriginal) => ({
  parseNameChange: (await importOriginal<typeof import('@/lib/claude-skill-names')>()).parseNameChange,
  loadSkillNames: vi.fn(() => ({ aliases: new Map([['old', 'tidy']]), tasks: new Map() })),
  applyNameChange: vi.fn((change: { alias?: string }) => (change.alias === 'gone' ? 'missing' : 'ok')),
}))

import { GET, POST } from '@/app/api/claude/skill-names/route'
import { applyNameChange } from '@/lib/claude-skill-names'
import { mutationLimiter } from '@/lib/rate-limit'

const url = 'http://localhost/api/claude/skill-names'
const get = () => GET(new NextRequest(url))
const post = (body: unknown) => POST(new NextRequest(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }))
const join = { action: 'set_alias', alias: 'old', skill: 'tidy' }

beforeEach(() => {
  Object.assign(state, { isolation: 'shared', role: 'operator', agent: null })
  vi.mocked(applyNameChange).mockClear()
})

describe('/api/claude/skill-names', () => {
  it('lets a viewer read names', async () => {
    state.role = 'viewer'
    expect(await (await get()).json()).toEqual({
      aliases: [{ alias: 'old', skill: 'tidy' }], tasks: [], knownSkills: ['tidy'], knownTasks: ['nightly'],
    })
  })

  it('needs a signed-in user, and an operator to write', async () => {
    state.role = null
    expect((await get()).status).toBe(401)
    expect((await post(join)).status).toBe(401)
    state.role = 'viewer'
    expect((await post(join)).status).toBe(403)
    expect(applyNameChange).not.toHaveBeenCalled()
  })

  it('refuses agent keys on writes and strict workspaces altogether', async () => {
    state.agent = 'helper'
    expect((await post(join)).status).toBe(403)
    state.agent = null
    state.isolation = 'strict'
    expect((await get()).status).toBe(403)
    expect((await post(join)).status).toBe(403)
    expect(applyNameChange).not.toHaveBeenCalled()
  })

  it('writes a valid change, rate limited', async () => {
    expect((await post(join)).status).toBe(200)
    expect(applyNameChange).toHaveBeenCalledWith(join)
    expect(mutationLimiter).toHaveBeenCalled()
    expect((await post({ action: 'delete_alias', alias: 'gone' })).status).toBe(404)
  })

  it('rejects bad bodies', async () => {
    for (const body of ['not json', {}, { action: 'set_alias', alias: 'a' }]) expect((await post(body)).status).toBe(400)
    expect(applyNameChange).not.toHaveBeenCalled()
  })
})
