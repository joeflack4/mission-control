import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from '@/lib/migrations'
import { applyNameChange, assignSkillColors, loadSkillNames, parseNameChange } from '@/lib/claude-skill-names'

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db }))

beforeEach(() => {
  const db = new Database(':memory:')
  runMigrations(db)
  state.db = db
})

describe('skill names', () => {
  it('stores aliases as full names and tasks as written', () => {
    expect(applyNameChange(parseNameChange({ action: 'set_alias', alias: ' /Old-Name ', skill: 'New-Name' })!)).toBe('ok')
    expect(applyNameChange(parseNameChange({ action: 'set_task', task: 'Nightly-Tidy', skill: '/Tidy' })!)).toBe('ok')
    expect(loadSkillNames()).toEqual({
      aliases: new Map([['old-name', 'new-name']]),
      tasks: new Map([['Nightly-Tidy', 'tidy']]),
    })
    expect(applyNameChange({ action: 'delete_alias', alias: 'old-name' })).toBe('ok')
    expect(applyNameChange({ action: 'delete_alias', alias: 'old-name' })).toBe('missing')
    expect(applyNameChange({ action: 'delete_task', task: 'Nightly-Tidy' })).toBe('ok')
  })

  it('refuses anything but the expected fields and short one-line names', () => {
    for (const body of [
      null, [], 'set_alias', {}, { action: 'toString' }, { action: 'drop_table', alias: 'a' },
      { action: 'set_alias', alias: 'a' },
      { action: 'set_alias', alias: 'a', skill: 'b', extra: 1 },
      { action: 'set_alias', alias: 'a', skill: 2 },
      { action: 'set_alias', alias: 'a', skill: '   ' },
      { action: 'set_alias', alias: '/', skill: 'b' },
      { action: 'set_alias', alias: 'a', skill: 'A' },
      { action: 'set_alias', alias: 'a\nb', skill: 'c' },
      { action: 'set_alias', alias: 'x'.repeat(121), skill: 'c' },
      { action: 'delete_task', alias: 'a' },
    ]) expect(parseNameChange(body), JSON.stringify(body)).toBeNull()
  })

  it('caps how many names are kept', () => {
    for (let i = 0; i < 500; i++) applyNameChange({ action: 'set_alias', alias: `a${i}`, skill: 'b' })
    expect(applyNameChange({ action: 'set_alias', alias: 'one-more', skill: 'b' })).toBe('full')
    expect(applyNameChange({ action: 'set_alias', alias: 'a1', skill: 'c' })).toBe('ok')
  })
})

describe('skill colours', () => {
  it('stay with their skill until it drops out of the top ones', () => {
    const skills = Array.from({ length: 8 }, (_, i) => `skill-${i}`)
    const before = assignSkillColors(skills)
    expect([...before.values()].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    // A new skill takes the lead and pushes out the last one; the order of the rest changes too.
    const after = assignSkillColors(['big', ...skills.slice(0, 7).reverse()])
    expect(after.get('big')).toBe(before.get('skill-7'))
    for (let i = 0; i < 7; i++) expect(after.get(`skill-${i}`)).toBe(before.get(`skill-${i}`))
    expect(after.has('skill-7')).toBe(false)
  })
})
