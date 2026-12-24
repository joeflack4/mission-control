// @vitest-environment node
// The Projects page's data, from a stand-in for the skill. All data is made up.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { issueNumber } from '@/lib/sync/schema'

const state = vi.hoisted(() => ({ role: 'admin', strict: false }))
vi.mock('@/lib/db', () => ({ getDatabase: vi.fn(), logAuditEvent: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireRole: (_: unknown, needed: string) => {
    const order = ['none', 'viewer', 'operator', 'admin']
    return order.indexOf(state.role) >= order.indexOf(needed) ? { user: { id: 1, role: state.role } } : { error: 'Requires more', status: 403 }
  },
}))
vi.mock('@/lib/workspace-isolation', async () => {
  const { NextResponse } = await import('next/server')
  return { denyUnscopedResourceForStrictWorkspace: () => (state.strict ? NextResponse.json({ error: 'no' }, { status: 403 }) : null) }
})

let root: string
let lib: typeof import('@/lib/project-needs')
let route: typeof import('@/app/api/claude/projects/route')

const issue = (n: number, extra: object = {}) => ({ repo: 'demo-lab/app', ref: `demo-lab/app#${n}`, number: n, title: `Issue ${n}`, url: `https://github.com/demo-lab/app/issues/${n}`, judged: true, why: 'x', body: 'private body', priority: 'mid', ...extra })
const agent = (title: string, running: number) => ({ id: 'local_x', machine: 'mac', title, status: '', remote_id: 'cse_x', last_activity: 1, running })
const project = (name: string, extra: object = {}) => ({ slug: 'x', name, main: true, repo: 'demo-lab/app', board: 'https://github.com/demo-lab/app', needs: [], agents: [], issues_joe: [], issues_agents: [], ...extra })
const report = (projects: object[], extra: object = {}) => ({ projects, unmapped: [], scanned: { mac: 1_766_000_000 }, to_review: 0, ...extra })

/** Notes each command it was run with, then answers `report`. */
const install = (answer: unknown, extra = '') => {
  const dir = path.join(root, 'claude/skills/project-needs')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(answer))
  fs.writeFileSync(path.join(dir, 'needs.py'), `
import os, sys
here = os.path.dirname(os.path.abspath(__file__))
open(os.path.join(here, 'calls'), 'a').write(' '.join(sys.argv[1:]) + '\\n')
open(os.path.join(here, 'env'), 'w').write('\\n'.join(os.environ))
${extra}
if sys.argv[1] == 'report':
    print(open(os.path.join(here, 'answer.json')).read())
`)
}
const wrote = (name: string) => fs.readFileSync(path.join(root, 'claude/skills/project-needs', name), 'utf8').trim().split('\n')
const request = (method: string) => new NextRequest('http://localhost/api/claude/projects', { method })

beforeEach(async () => {
  Object.assign(state, { role: 'admin', strict: false })
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-projects-'))
  vi.stubEnv('MC_CLAUDE_HOME', path.join(root, 'claude'))
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', path.join(root, 'data'))
  vi.stubEnv('MC_DISABLE_RATE_LIMIT', '1')
  vi.resetModules()
  delete (globalThis as Record<string, unknown>).__mcProjectNeeds
  lib = await import('@/lib/project-needs')
  route = await import('@/app/api/claude/projects/route')
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('reading the skill', () => {
  it('has nothing to show without the skill', async () => {
    expect(await lib.readProjectNeeds('now')).toBeNull()
    expect(await (await route.GET(request('GET'))).json()).toEqual({ installed: false })
  })

  it('reads the agents first, shares one run, and asks GitHub again only when it is time', async () => {
    install(report([project('App')]))
    vi.stubEnv('SOME_API_KEY', 'x')
    await Promise.all([lib.readProjectNeeds('when_old'), lib.readProjectNeeds('when_old')])
    expect(wrote('calls').sort()).toEqual(['issues', 'report --json', 'report --json', 'scan'])
    expect(wrote('calls')[0]).toBe('scan')
    await lib.readProjectNeeds('when_old')
    expect(wrote('calls')).toHaveLength(5)
    await lib.readProjectNeeds('now')
    expect(wrote('calls').filter(c => c === 'issues')).toHaveLength(2)
    expect(wrote('env')).not.toContain('SOME_API_KEY')
  })

  it('still shows the report when GitHub cannot be reached', async () => {
    install(report([project('App')]), "if sys.argv[1] == 'issues': sys.exit(1)")
    expect((await lib.readProjectNeeds('now'))!.projects[0].name).toBe('App')
  })

  it('says it failed, without what the skill printed', async () => {
    install(report([]), "print('secret text', file=sys.stderr); sys.exit(1)")
    const reply = await route.GET(request('GET'))
    expect(reply.status).toBe(500)
    expect(await reply.text()).not.toContain('secret text')
    expect(await lib.projectsToSend()).toBeUndefined()
  })
})

describe('the report', () => {
  it('keeps the two sets apart and only the agents that are running', () => {
    const [p] = lib.toProjectNeeds(report([project('App', {
      needs: [{ id: 3, title: 'Pick a colour', detail: '', link: '' }],
      issues_joe: [issue(1)], issues_agents: [issue(2)], agents: [agent('Busy', 1), agent('Quiet', 0)],
    })])).projects
    expect(p.needs).toEqual([{ title: 'Pick a colour', detail: null, link: null }])
    expect(p.issuesForYou).toEqual([{ ref: '#1', title: 'Issue 1', link: 'https://github.com/demo-lab/app/issues/1', priority: 'mid' }])
    expect(p.issuesForAgents.map(i => i.title)).toEqual(['Issue 2'])
    expect(p.working).toEqual([{ title: 'Busy', machine: 'mac' }])
  })

  it('names an issue by its number only', () => {
    expect(issueNumber('https://github.com/demo-lab/app/issues/12')).toBe('#12')
    expect(issueNumber('https://github.com/demo-lab/app/pull/7#issuecomment-1')).toBe('#7')
    for (const other of ['https://github.com/demo-lab/app', 'https://github.com/demo-lab/app/blob/main/a.md', 'https://example.com/a/b/issues/1']) {
      expect(issueNumber(other)).toBeNull()
    }
  })

  it('takes out keys, paths, control characters, and links that are not plain https', () => {
    const key = `ghp_${'a'.repeat(36)}`
    const made = lib.toProjectNeeds(report([project('App', {
      board: 'javascript:alert(1)',
      needs: [
        { id: 1, title: `Use ${key}\nnow`, detail: 'See /Users/demo/private/notes.md and https://github.com/demo-lab/app/pull/3', link: 'https://example.com/?token=abc' },
        { id: 2, title: 'x'.repeat(2000), detail: 'y'.repeat(5000), link: 'http://example.com/' },
      ],
    })]))
    const all = JSON.stringify(made)
    expect(all).not.toContain(key)
    expect(all).not.toContain('/Users/')
    expect(all).not.toContain('token=')
    expect(all).not.toContain('private body')
    expect(made.projects[0].link).toBeNull()
    expect(made.projects[0].needs[0].detail).toBe('See [path] and https://github.com/demo-lab/app/pull/3')
    expect(made.projects[0].needs[1]).toMatchObject({ title: 'x'.repeat(300), detail: 'y'.repeat(600), link: null })
  })

  it('stays within its limits, and drops projects off the main list first', () => {
    const big = { needs: Array.from({ length: 30 }, () => ({ title: 'n'.repeat(300), detail: 'd'.repeat(600), link: null })) }
    const made = lib.toProjectNeeds(report([
      ...Array.from({ length: 50 }, (_, i) => project(`Side ${i}`, { ...big, main: false })),
      project('Main', big),
    ]))
    expect(JSON.stringify(made).length).toBeLessThanOrEqual(200_000)
    expect(made.projects[0].name).toBe('Main')
    expect(made.projects[0].needs).toHaveLength(20)
  })
})

describe('who may ask', () => {
  it('lets a viewer look but not refresh, and nobody in a strict workspace', async () => {
    install(report([project('App')]))
    state.role = 'viewer'
    expect((await route.GET(request('GET'))).status).toBe(200)
    expect((await route.POST(request('POST'))).status).toBe(403)
    state.role = 'none'
    expect((await route.GET(request('GET'))).status).toBe(403)
    Object.assign(state, { role: 'admin', strict: true })
    expect((await route.GET(request('GET'))).status).toBe(403)
  })
})
