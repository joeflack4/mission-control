// @vitest-environment node
// The weekly look at the original project. All releases and advisories here are made up.
import { describe, expect, it } from 'vitest'
import { isNewer, plan } from '../../../scripts/check-upstream.mjs'

const release = (tag_name: string, extra = {}) => ({ tag_name, draft: false, prerelease: false, ...extra })
const advisory = (ghsa_id: string, ...patched: Array<string | null>) => ({ ghsa_id, severity: 'high', vulnerabilities: patched.map(patched_versions => ({ patched_versions })) })
const ask = (extra: object) => plan({ version: '2.4.1', releases: [], advisories: [], known: [], ...extra })

describe('the check of the original project', () => {
  it('compares versions by number', () => {
    expect(isNewer('v2.10.0', '2.9.9')).toBe(true)
    expect(isNewer('v2.4.1', '2.4.1')).toBe(false)
    expect(isNewer('2.3.9', '2.4.1')).toBe(false)
    expect(isNewer('next', '2.4.1')).toBe(true)
  })

  it('says nothing when this fork has it all', () => {
    expect(ask({ releases: [release('v2.4.1'), release('v2.3.0')], advisories: [advisory('GHSA-aaaa', '2.4.1')] })).toBeNull()
    expect(ask({ releases: [release('v3.0.0-rc.1', { prerelease: true }), release('v3.0.0', { draft: true })] })).toBeNull()
  })

  it('names a new release', () => {
    const issue = ask({ releases: [release('v2.5.0'), release('v2.4.1')] })!
    expect(issue.title).toBe('Original project: merge v2.5.0')
    expect(issue.body).toContain('releases/tag/v2.5.0')
    expect(issue.body).not.toContain('v2.4.1`')
    expect(issue.labels).toContain('priority:mid')
  })

  it('puts security first, also when no fixed version is named', () => {
    const issue = ask({ releases: [release('v2.5.0')], advisories: [advisory('GHSA-new1', '2.5.0'), advisory('GHSA-new2', null), advisory('GHSA-new3'), advisory('GHSA-old', '2.4.0')] })!
    expect(issue.title).toBe('Original project: 3 new security advisories to merge')
    expect(issue.labels).toEqual(expect.arrayContaining(['priority:high', 'area:security']))
    for (const id of ['GHSA-new1', 'GHSA-new2', 'GHSA-new3']) expect(issue.body).toContain(id)
    expect(issue.body).not.toContain('GHSA-old')
  })

  it('opens no second issue for the same thing, closed ones included', () => {
    const news = { releases: [release('v2.5.0')], advisories: [advisory('GHSA-new1', '2.5.0')] }
    const first = ask(news)!
    expect(ask({ ...news, known: [first.body] })).toBeNull()
    expect(ask({ releases: [release('v2.5.0'), release('v2.5.1')], known: [first.body] })!.title).toBe('Original project: merge v2.5.1')
  })
})
