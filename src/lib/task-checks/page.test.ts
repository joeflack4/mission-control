/**
 * @vitest-environment node
 */
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ headers: {} as Record<string, string>, chunks: [] as string[], destroyed: false }))

vi.mock('node:https', () => ({
  default: {
    request: (_url: string, _options: unknown, onResponse: (res: any) => void) => {
      const req = Object.assign(new EventEmitter(), {
        destroy: () => { req.emit('close') },
        end: () => {
          const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: state.headers, destroy: () => { state.destroyed = true } })
          onResponse(res)
          for (const chunk of state.chunks) if (!state.destroyed) res.emit('data', Buffer.from(chunk))
          if (!state.destroyed) res.emit('end')
          req.emit('close')
        },
      })
      return req
    },
  },
}))

import { fetchPage } from '@/lib/claims/check'

beforeEach(() => {
  state.headers = {}
  state.chunks = ['hello ', 'world']
  state.destroyed = false
})

describe('reading a page for its text', () => {
  it('reads nothing unless asked', async () => {
    expect((await fetchPage('https://demo.example.com/')).body).toBeUndefined()
  })

  it('reads the whole page when asked', async () => {
    expect(await fetchPage('https://demo.example.com/', true)).toMatchObject({ body: 'hello world', complete: true })
  })

  it('stops at the size limit and says so', async () => {
    state.chunks = ['a'.repeat(900_000), 'b'.repeat(900_000), 'c']
    const page = await fetchPage('https://demo.example.com/', true)
    expect(page.complete).toBe(false)
    expect(page.body).toHaveLength(1_000_000)
  })

  it('does not read a packed page', async () => {
    state.headers = { 'content-encoding': 'gzip' }
    expect((await fetchPage('https://demo.example.com/', true)).body).toBeUndefined()
  })
})
