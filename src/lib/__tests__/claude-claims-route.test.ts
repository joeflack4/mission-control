import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = vi.hoisted(() => ({
  isolation: 'shared',
  role: 'viewer' as 'viewer' | 'operator' | null,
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
vi.mock('@/lib/claims', () => ({
  syncClaims: vi.fn(async () => {}),
  checkOpenClaims: vi.fn(async () => 3),
  setClaimDismissed: vi.fn((id: string) => id === 'known'),
  listClaims: vi.fn(() => ({
    summary: { total: 1, confirmed: 0, contradicted: 0, unchecked: 0, waiting: 1, dismissed: 0 },
    claims: [{
      id: 'known', session_id: 's', cwd: '/work/demo-app', kind: 'pr_merged', target: '{"repo":"demo-lab/app","number":1}',
      mentioned_repos: '[]', sentence: 'PR #1 is merged.', claimed_at: 1, result: null, reason: null,
      evidence_url: null, checked_at: null, dismissed: 0,
    }],
  })),
}))

import { GET, POST } from '@/app/api/claude/claims/route'
import { checkOpenClaims, listClaims, setClaimDismissed, syncClaims } from '@/lib/claims'

const get = (query = '') => GET(new NextRequest(`http://localhost/api/claude/claims${query}`))
const post = (body: unknown) => POST(new NextRequest('http://localhost/api/claude/claims', {
  method: 'POST',
  body: typeof body === 'string' ? body : JSON.stringify(body),
}))

beforeEach(() => {
  vi.clearAllMocks()
  state.isolation = 'shared'
  state.role = 'viewer'
  state.agent = null
})

describe('GET /api/claude/claims', () => {
  it('requires sign-in', async () => {
    state.role = null
    expect((await get()).status).toBe(401)
  })

  it('lets a viewer read, without the full folder path, and checks nothing', async () => {
    const response = await get()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.claims[0]).toMatchObject({ project: 'demo-app', target: { repo: 'demo-lab/app', number: 1 }, dismissed: false })
    expect(JSON.stringify(body)).not.toContain('/work/')
    expect(syncClaims).toHaveBeenCalled()
    expect(checkOpenClaims).not.toHaveBeenCalled()
  })

  it('is refused in a strict workspace', async () => {
    state.isolation = 'strict'
    expect((await get()).status).toBe(403)
    expect(syncClaims).not.toHaveBeenCalled()
  })

  it('rejects other periods', async () => {
    for (const query of ['?days=2', '?days=abc', '?days=']) {
      expect((await get(query)).status).toBe(400)
    }
    expect(listClaims).not.toHaveBeenCalled()
  })

  it('reads all time for days=0', async () => {
    expect((await get('?days=0')).status).toBe(200)
    expect(listClaims).toHaveBeenCalledWith(0)
  })
})

describe('POST /api/claude/claims', () => {
  beforeEach(() => { state.role = 'operator' })

  it('refuses a viewer', async () => {
    state.role = 'viewer'
    expect((await post({ action: 'check' })).status).toBe(403)
    expect(checkOpenClaims).not.toHaveBeenCalled()
  })

  it('refuses agent keys', async () => {
    state.agent = 'demo-agent'
    expect((await post({ action: 'check' })).status).toBe(403)
    expect((await post({ action: 'dismiss', id: 'known', dismissed: true })).status).toBe(403)
    expect(checkOpenClaims).not.toHaveBeenCalled()
    expect(setClaimDismissed).not.toHaveBeenCalled()
  })

  it('is refused in a strict workspace', async () => {
    state.isolation = 'strict'
    expect((await post({ action: 'check' })).status).toBe(403)
    expect(checkOpenClaims).not.toHaveBeenCalled()
  })

  it('checks claims for an operator', async () => {
    const response = await post({ action: 'check' })
    expect(await response.json()).toEqual({ checked: 3 })
  })

  it('dismisses and restores, and says when there is no such claim', async () => {
    expect((await post({ action: 'dismiss', id: 'known', dismissed: true })).status).toBe(200)
    expect(setClaimDismissed).toHaveBeenLastCalledWith('known', true)
    expect((await post({ action: 'dismiss', id: 'known', dismissed: false })).status).toBe(200)
    expect(setClaimDismissed).toHaveBeenLastCalledWith('known', false)
    expect((await post({ action: 'dismiss', id: 'other', dismissed: true })).status).toBe(404)
  })

  it.each([
    'not json',
    'null',
    {},
    { action: 'delete' },
    { action: 'dismiss' },
    { action: 'dismiss', id: 1, dismissed: true },
    { action: 'dismiss', id: 'known', dismissed: 'yes' },
  ])('rejects a bad body: %j', async body => {
    expect((await post(body)).status).toBe(400)
    expect(checkOpenClaims).not.toHaveBeenCalled()
    expect(setClaimDismissed).not.toHaveBeenCalled()
  })
})
