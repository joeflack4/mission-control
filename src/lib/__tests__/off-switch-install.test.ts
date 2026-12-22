// @vitest-environment node
// Installing into a made-up Claude home. Nothing here touches the real one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let root: string
let home: string
let data: string
let install: typeof import('@/lib/off-switch/install')
let rules: typeof import('@/lib/off-switch/rules')

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-off-install-')))
  home = path.join(root, `claude's "home"`)
  data = path.join(root, `the 'data' $HOME folder`)
  fs.mkdirSync(home)
  vi.stubEnv('MC_CLAUDE_HOME', home)
  vi.stubEnv('MISSION_CONTROL_DATA_DIR', data)
  vi.resetModules()
  install = await import('@/lib/off-switch/install')
  rules = await import('@/lib/off-switch/rules')
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

const file = () => path.join(home, 'settings.json')
const write = (text: string) => fs.writeFileSync(file(), text)
const read = () => fs.readFileSync(file(), 'utf8')
const backups = () => fs.readdirSync(home).filter(name => name.includes('.mc-backup-'))
const apply = (action: 'install' | 'remove') => install.applyHook(action, install.previewHook(action).version)

/** Several other hooks, odd but legal formatting, and keys this app knows nothing about. */
const BUSY = `{
    "model": "opus",
    "env": {"API_TOKEN": "made-up-secret-value"},
    "permissions": { "allow": ["Bash(ls)"], "deny": [] },
    "hooks": {
        "PreToolUse": [
            {"matcher": "Bash", "hooks": [{"type": "command", "command": "one.sh \\"quoted\\""}]},
            {
                "matcher": "Write|Edit",
                "hooks": [ {"type": "command", "command": "two.sh", "timeout": 9}, {"type": "command", "command": "three.sh"} ]
            }
        ],
        "Stop": [{"hooks": [{"type": "command", "command": "stop.sh"}]}]
    },
    "unknownKey": [1,   2.50, true, null]
}
`

describe('install and remove', () => {
  it('adds only its own entry and leaves every other byte', () => {
    write(BUSY)
    fs.chmodSync(file(), 0o640)
    apply('install')
    const after = JSON.parse(read())
    const before = JSON.parse(BUSY)
    expect(after.hooks.PreToolUse).toEqual([...before.hooks.PreToolUse, install.hookEntry()])
    expect({ ...after, hooks: { ...after.hooks, PreToolUse: before.hooks.PreToolUse } }).toEqual(before)
    // Everything but the added entry is as it was.
    const start = BUSY.indexOf('\n        ],\n        "Stop"')
    expect(read().startsWith(BUSY.slice(0, start))).toBe(true)
    expect(read().endsWith(BUSY.slice(start))).toBe(true)
    expect((fs.statSync(file()).mode & 0o777).toString(8)).toBe('640')

    apply('remove')
    expect(read()).toBe(BUSY)
    expect(JSON.parse(read())).toEqual(before)
  })

  it('writes absolute paths as separate arguments, whatever is in them', () => {
    write('{}')
    apply('install')
    const hook = JSON.parse(read()).hooks.PreToolUse[0].hooks[0]
    expect(path.isAbsolute(hook.command)).toBe(true)
    expect(hook.args).toEqual([path.join(data, 'off-switch', 'off-switch.mjs')])
    expect(hook.timeout).toBe(5)
    expect(install.selfTestHook()).toEqual({ ok: true, reason: null })
  })

  it.each([
    ['no file', null],
    ['an empty object', '{}\n'],
    ['other keys only', '{\n  "model": "opus"\n}\n'],
    ['empty hooks', '{\n  "hooks": {}\n}\n'],
    ['other events only', '{\n\t"hooks": {\n\t\t"Stop": []\n\t}\n}'],
    ['an empty PreToolUse', '{\n  "hooks": {\n    "PreToolUse": []\n  }\n}\n'],
    ['one line', '{"model":"opus","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[]}]}}'],
    ['Windows line endings and a byte-order mark', '\uFEFF{\r\n  "model": "opus"\r\n}\r\n'],
  ])('goes back to the original with %s', (_, original) => {
    if (original !== null) write(original)
    apply('install')
    expect(install.hookStatus()).toMatchObject({ state: 'installed', works: true })
    apply('remove')
    const expected = (original ?? '{}\n').replace('\uFEFF', '')
    expect(JSON.parse(read().replace('\uFEFF', ''))).toEqual(JSON.parse(expected))
    expect(install.hookStatus()).toMatchObject({ state: 'missing', works: false })
  })

  it('does nothing the second time', () => {
    write(BUSY)
    apply('install')
    const once = read()
    expect(install.previewHook('install').changed).toBe(false)
    expect(apply('install')).toEqual({ backup: null, changed: false })
    expect(read()).toBe(once)
    expect(backups()).toHaveLength(1)
    // And the record of what was added survives.
    apply('remove')
    expect(read()).toBe(BUSY)
  })

  it('backs the old file up first', () => {
    write(BUSY)
    const { backup } = apply('install')
    expect(backup).toMatch(/settings\.json\.mc-backup-\d{4}-\d\d-\d\dT/)
    expect(fs.readFileSync(backup!, 'utf8')).toBe(BUSY)
  })

  it('shows the change first, hiding secrets around it, and writes nothing', () => {
    write('{\n  "env": {\n    "API_TOKEN": "made-up-secret-value"\n  }\n}\n')
    const preview = install.previewHook('install')
    expect(preview.changed).toBe(true)
    expect(preview.lines.filter(line => line.sign === '+').map(line => line.text).join('\n')).toContain('off-switch.mjs')
    expect(JSON.stringify(preview.lines)).not.toContain('made-up-secret-value')
    expect(fs.existsSync(data)).toBe(false)
    expect(backups()).toEqual([])
  })

  it('refuses a file that changed since the preview', () => {
    write(BUSY)
    const { version } = install.previewHook('install')
    write(BUSY.replace('opus', 'sonnet'))
    expect(() => install.applyHook('install', version)).toThrowError(/changed since the preview/)
    expect(read()).toBe(BUSY.replace('opus', 'sonnet'))
    expect(backups()).toEqual([])
  })

  it.each(['{ "a": 1, }', '// a comment\n{}', '[]', '{"hooks": []}', '{"hooks": {"PreToolUse": {}}}'])('refuses %j and leaves it', text => {
    write(text)
    expect(() => install.previewHook('install')).toThrow(install.SettingsError)
    expect(() => install.applyHook('install', 'anything')).toThrow(install.SettingsError)
    expect(read()).toBe(text)
  })

  it('writes through a link, so the link stays a link', () => {
    const real = path.join(root, 'dotfiles-settings.json')
    fs.writeFileSync(real, BUSY)
    fs.symlinkSync(real, file())
    apply('install')
    expect(fs.lstatSync(file()).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(real, 'utf8')).toContain('off-switch.mjs')
  })

  it('takes out only its own handler when it shares a group with another', () => {
    write('{}')
    apply('install')
    const settings = JSON.parse(read())
    settings.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'mine.sh' })
    write(JSON.stringify(settings, null, 2))
    expect(install.hookStatus().state).toBe('changed')
    apply('remove')
    expect(JSON.parse(read()).hooks.PreToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: 'mine.sh' }] }])
  })
})

describe('status', () => {
  const edit = (change: (settings: ReturnType<typeof JSON.parse>) => void) => {
    const settings = JSON.parse(read())
    change(settings)
    write(JSON.stringify(settings, null, 2))
  }
  beforeEach(() => {
    write('{}')
    apply('install')
  })

  it('says when the entry was narrowed, and that it no longer covers everything', () => {
    edit(settings => { settings.hooks.PreToolUse[0].matcher = 'Bash' })
    expect(install.hookStatus()).toMatchObject({ state: 'changed', works: false })
    apply('install')
    expect(install.hookStatus()).toMatchObject({ state: 'installed', works: true })
    expect(JSON.parse(read()).hooks.PreToolUse).toHaveLength(1)
  })

  it('says when the script is old, and still counts it as working', () => {
    fs.appendFileSync(path.join(data, 'off-switch', 'off-switch.mjs'), '\n// old\n')
    expect(install.hookStatus()).toMatchObject({ state: 'outdated', works: true })
  })

  it('does not look like it works when the script is gone', () => {
    fs.rmSync(path.join(data, 'off-switch', 'off-switch.mjs'))
    expect(install.hookStatus()).toMatchObject({ state: 'outdated', works: false })
    expect(install.selfTestHook()).toEqual({ ok: false, reason: 'notInstalled' })
  })

  it('does not look like it works when all hooks are turned off', () => {
    edit(settings => { settings.disableAllHooks = true })
    expect(install.hookStatus()).toMatchObject({ disabled: true, works: false })
  })

  it('does not look like it works when the file is broken', () => {
    write('{')
    expect(install.hookStatus()).toMatchObject({ state: 'unreadable', works: false })
  })
})

describe('rules', () => {
  const folder = () => path.join(data, 'off-switch')

  it('writes each rule with who, when and why, readable only by the owner', () => {
    const rule = rules.addRule({ kind: 'project', value: '/a/b/', reason: '  two\n lines ' }, 'demo')
    expect(rule).toMatchObject({ kind: 'project', value: '/a/b', by: 'demo', reason: 'two lines', until: null })
    expect(rule.id).toMatch(/^r-[0-9a-f]{8}$/)
    expect((fs.statSync(path.join(folder(), 'rules.json')).mode & 0o777).toString(8)).toBe('600')
    expect(rules.activeRules()).toEqual([rule])
    expect(rules.removeRule(rule.id)).toEqual(rule)
    expect(rules.removeRule(rule.id)).toBeNull()
    expect(rules.activeRules()).toEqual([])
  })

  it('replaces a rule for the same thing, and drops ended ones', () => {
    rules.addRule({ kind: 'tool', value: 'mcp__mail__*' }, 'demo')
    rules.addRule({ kind: 'tool', value: 'mcp__mail' }, 'demo')
    expect(rules.activeRules().map(rule => rule.value)).toEqual(['mcp__mail'])
    rules.addRule({ kind: 'all', until: Date.now() + 1000 }, 'demo')
    expect(rules.activeRules(Date.now() + 2000).map(rule => rule.kind)).toEqual(['tool'])
  })

  it.each([
    { kind: 'session', value: '' },
    { kind: 'session', value: '../x' },
    { kind: 'project', value: 'relative/path' },
    { kind: 'project', value: '/' },
    { kind: 'tool', value: 'two words' },
    { kind: 'tool', value: 'Ba*' },
    { kind: 'command', value: '  ' },
    { kind: 'all', until: 1 },
  ] as const)('rejects %j', input => {
    expect(() => rules.addRule(input, 'demo')).toThrow(rules.InvalidRuleError)
  })

  it('will not write over a broken file until asked to reset it, and keeps the broken one', () => {
    fs.mkdirSync(folder(), { recursive: true })
    fs.writeFileSync(path.join(folder(), 'rules.json'), 'broken')
    expect(() => rules.activeRules()).toThrow(rules.BrokenRulesError)
    expect(() => rules.addRule({ kind: 'all' }, 'demo')).toThrow(rules.BrokenRulesError)
    rules.resetRules()
    expect(rules.activeRules()).toEqual([])
    expect(fs.readFileSync(path.join(folder(), 'rules.json.broken'), 'utf8')).toBe('broken')
  })

  it('reads the hook’s log, newest first, over both files', () => {
    fs.mkdirSync(folder(), { recursive: true })
    const line = (n: number) => `${JSON.stringify({ time: `2026-01-0${n}`, session: 's', agent: null, tool: 'Bash', rule: `r-${n}` })}\n`
    fs.writeFileSync(path.join(folder(), 'refused.jsonl.1'), line(1))
    fs.writeFileSync(path.join(folder(), 'refused.jsonl'), `${line(2)}cut off`)
    expect(rules.recentRefusals().map(refusal => refusal.rule)).toEqual(['r-2', 'r-1'])
  })
})
