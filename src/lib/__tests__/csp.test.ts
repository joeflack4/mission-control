import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildMissionControlCsp, buildNonceRequestHeaders } from '@/lib/csp'

describe('buildMissionControlCsp', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('allows unsafe-eval only in development, never in production', () => {
    const build = (env: string) => {
      vi.stubEnv('NODE_ENV', env)
      return [false, true].map((googleEnabled) => buildMissionControlCsp({ nonce: 'n', googleEnabled }))
    }
    for (const csp of [...build('production'), ...build('test')]) expect(csp).not.toContain('unsafe-eval')
    for (const csp of build('development')) expect(csp).toContain("'unsafe-eval'")
  })

  it('includes the request nonce in script and style directives', () => {
    const csp = buildMissionControlCsp({ nonce: 'nonce-123', googleEnabled: false })

    expect(csp).toContain(`script-src 'self' 'nonce-nonce-123' 'strict-dynamic'`)
    expect(csp).toContain("style-src 'self' 'unsafe-inline'")
    expect(csp).toContain("style-src-elem 'self' 'unsafe-inline'")
    expect(csp).toContain("style-src-attr 'unsafe-inline'")
  })
})

describe('buildNonceRequestHeaders', () => {
  it('propagates nonce and CSP into request headers for Next.js rendering', () => {
    const headers = buildNonceRequestHeaders({
      headers: new Headers({ host: 'localhost:3000' }),
      nonce: 'nonce-123',
      googleEnabled: false,
    })

    expect(headers.get('x-nonce')).toBe('nonce-123')
    expect(headers.get('Content-Security-Policy')).toContain("style-src 'self' 'unsafe-inline'")
  })
})
