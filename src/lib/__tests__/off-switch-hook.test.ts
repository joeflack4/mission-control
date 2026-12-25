// @vitest-environment node
// The hook itself, run as Claude Code runs it: a separate process, JSON on stdin. All data is made up.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SOURCE = path.resolve('scripts/hooks/off-switch.mjs')
let root: string
let dir: string
let script: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-off-hook-')))
  dir = path.join(root, `it's a "data" folder`, 'off-switch')
  fs.mkdirSync(dir, { recursive: true })
  script = path.join(dir, 'off-switch.mjs')
  fs.copyFileSync(SOURCE, script)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

type Rule = { id?: string; kind: string; value?: string | null; until?: number | null; reason?: string }
const rules = (...list: Rule[]) =>
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({
    version: 1,
    rules: list.map((rule, i) => ({ id: `r-${i}`, value: null, until: null, by: 'demo', at: 1, reason: '', ...rule })),
  }))

const call = (extra: object = {}) => ({
  session_id: 'session-a', cwd: root, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, ...extra,
})

function run(input: unknown, args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: env as NodeJS.ProcessEnv,
  })
  const output = result.stdout ? JSON.parse(result.stdout) : null
  // Whatever else it says, it never lets a call through on its own authority.
  expect(result.stdout).not.toContain('"allow"')
  return {
    status: result.status,
    stdout: result.stdout,
    denied: output?.hookSpecificOutput.permissionDecision === 'deny',
    ends: output?.continue === false,
    reason: output?.hookSpecificOutput.permissionDecisionReason as string | undefined,
  }
}
const log = () => {
  try {
    return fs.readFileSync(path.join(dir, 'refused.jsonl'), 'utf8')
  } catch {
    return ''
  }
}

describe('no match', () => {
  it.each([
    ['no rules file', () => {}],
    ['no rules', () => rules()],
    ['rules about other things', () => rules({ kind: 'session', value: 'other' }, { kind: 'tool', value: 'Write' })],
    ['an ended rule', () => rules({ kind: 'all', until: Date.now() - 1 })],
  ])('says nothing with %s', (_, setUp) => {
    setUp()
    const result = run(call())
    expect(result).toMatchObject({ status: 0, stdout: '' })
    expect(log()).toBe('')
  })
})

describe('kinds of rule', () => {
  it('everything: denies and ends the turn, with a reason naming the rule', () => {
    rules({ kind: 'all', reason: 'lunch' })
    const result = run(call({ tool_name: 'Read' }))
    expect(result).toMatchObject({ status: 0, denied: true, ends: true })
    expect(result.reason).toContain('r-0')
    expect(result.reason).toContain('owner')
    expect(result.reason).toContain('lunch')
  })

  it('a session, and its sub-agents, but no other session', () => {
    rules({ kind: 'session', value: 'session-a' })
    expect(run(call())).toMatchObject({ denied: true, ends: true })
    expect(run(call({ agent_id: 'agent-1', agent_type: 'Explore' }))).toMatchObject({ denied: true, ends: true })
    expect(run(call({ session_id: 'session-b' })).stdout).toBe('')
    expect(log()).toContain('"agent":"agent-1"')
  })

  it('a tool by its exact name, without ending the turn', () => {
    rules({ kind: 'tool', value: 'Bash' })
    expect(run(call())).toMatchObject({ denied: true, ends: false })
    expect(run(call({ tool_name: 'BashOutput' })).stdout).toBe('')
  })

  it('an MCP server by its prefix, and one MCP tool by its name', () => {
    rules({ kind: 'tool', value: 'mcp__mail' })
    expect(run(call({ tool_name: 'mcp__mail__send' })).denied).toBe(true)
    expect(run(call({ tool_name: 'mcp__mailbox__send' })).stdout).toBe('')
    rules({ kind: 'tool', value: 'mcp__mail__send' })
    expect(run(call({ tool_name: 'mcp__mail__send' })).denied).toBe(true)
    expect(run(call({ tool_name: 'mcp__mail__read' })).stdout).toBe('')
  })

  it('ends the turn when a session rule and a tool rule both match', () => {
    rules({ kind: 'tool', value: 'Bash' }, { kind: 'session', value: 'session-a' })
    expect(run(call())).toMatchObject({ denied: true, ends: true })
  })

  it('a rule with an end time in the future', () => {
    rules({ kind: 'all', until: Date.now() + 60_000 })
    expect(run(call()).denied).toBe(true)
  })
})

describe('project rules', () => {
  const inside = (folder: string, cwd: string, env: Record<string, string> = {}) => {
    rules({ kind: 'project', value: folder })
    return run(call({ cwd }), [], env).denied
  }
  const make = (...names: string[]) => {
    const made = path.join(root, ...names)
    fs.mkdirSync(made, { recursive: true })
    return made
  }

  it('covers the folder and below, by whole names', () => {
    const folder = make('a', 'b')
    expect(inside(folder, folder)).toBe(true)
    expect(inside(folder, make('a', 'b', 'c d', 'e'))).toBe(true)
    expect(inside(folder, make('a', 'bc'))).toBe(false)
    expect(inside(folder, make('a'))).toBe(false)
    expect(inside(`${folder}/`, folder)).toBe(true)
  })

  it('follows symlinks, both ways', () => {
    const real = make('real')
    make('real', 'sub')
    const link = path.join(root, 'link')
    fs.symlinkSync(real, link)
    expect(inside(real, path.join(link, 'sub'))).toBe(true)
    expect(inside(link, path.join(real, 'sub'))).toBe(true)
    // A folder that isn't there yet, below a link.
    expect(inside(real, path.join(link, 'new', 'deeper'))).toBe(true)
  })

  it('treats case as the file system does on macOS and Windows', () => {
    const folder = make('Project')
    const folds = process.platform === 'darwin' || process.platform === 'win32'
    expect(inside(folder, path.join(root, 'project', 'x'))).toBe(folds)
  })

  it('also stops a session started in the project that has since moved out', () => {
    const folder = make('proj')
    expect(inside(folder, make('elsewhere'), { CLAUDE_PROJECT_DIR: folder })).toBe(true)
  })

  it('ends the turn', () => {
    rules({ kind: 'project', value: root })
    expect(run(call())).toMatchObject({ denied: true, ends: true })
  })
})

describe('command rules', () => {
  const stopped = (command: string, prefix = 'git push', tool = 'Bash') => {
    rules({ kind: 'command', value: prefix })
    return run(call({ tool_name: tool, tool_input: { command } })).denied
  }

  it.each([
    'git push',
    '   git push origin main',
    'FOO=1 BAR="a b" git push',
    'sudo git push',
    'sudo -u demo git push',
    'env A=1 git push',
    'cd /tmp && git push',
    'true; git push',
    'false || git push',
    'echo x | git push',
    'ls\ngit push',
    'sleep 1 & git push',
    '(git push)',
    'echo $(git push)',
    'echo "$(git push)"',
    'git -C some/dir push',
    'git -c user.name=x --no-pager push',
    '/usr/bin/git push',
    'git \\\n push',
    '"git" push',
    'if true; then git push; fi',
    'timeout 5 git push',
    'echo a | xargs git push',
  ])('refuses %j', command => {
    expect(stopped(command)).toBe(true)
  })

  it.each([
    'git status',
    'git pushx',
    'git log --grep push',
    'echo git push',
    'echo "a; git push"',
    "printf '%s' 'git push'",
    'gitpush',
  ])('lets through %j', command => {
    expect(stopped(command)).toBe(false)
  })

  it('reads past gh’s repository option, and matches a rule that starts with sudo', () => {
    expect(stopped('gh -R demo/app pr merge 1', 'gh pr merge')).toBe(true)
    expect(stopped('sudo rm -r x', 'sudo rm')).toBe(true)
    expect(stopped('rm -r x', 'sudo rm')).toBe(false)
  })

  it('covers every tool that takes a command, and does not end the turn', () => {
    expect(stopped('git push', 'git push', 'Monitor')).toBe(true)
    expect(stopped('git push', 'git push', 'PowerShell')).toBe(true)
    expect(stopped('git push', 'git push', 'Write')).toBe(false)
    rules({ kind: 'command', value: 'git push' })
    expect(run(call({ tool_input: { command: 'git push' } })).ends).toBe(false)
  })

  it.each([10, 11, 200])('reads past %i wrapper words', count => {
    expect(stopped(`${'env '.repeat(count)}git push`)).toBe(true)
    expect(stopped(`${'sudo -u demo '.repeat(count)}git push`)).toBe(true)
  })

  it('reads past a very long line of wrappers before Claude Code would stop waiting', () => {
    const started = Date.now()
    expect(stopped(`${'sudo A=1 '.repeat(100_000)}git push`)).toBe(true)
    expect(Date.now() - started).toBeLessThan(3000)
  }, 20_000)

  it('cannot see into a script or sh -c', () => {
    expect(stopped('sh -c "git push"')).toBe(false)
    expect(stopped('./release.sh')).toBe(false)
  })
})

describe('failures', () => {
  it.each([
    ['not JSON', '{'],
    ['another shape', '[]'],
    ['an unknown version', '{"version":2,"rules":[]}'],
    ['a rule of an unknown kind', '{"version":1,"rules":[{"id":"r","kind":"x","value":"y","until":null}]}'],
    ['a rule with a bad end time', '{"version":1,"rules":[{"id":"r","kind":"all","until":"soon"}]}'],
  ])('refuses the call when the rules file is %s, and says how to fix it', (_, text) => {
    fs.writeFileSync(path.join(dir, 'rules.json'), text)
    const result = run(call())
    expect(result).toMatchObject({ status: 0, denied: true, ends: false })
    expect(result.reason).toContain(path.join(dir, 'rules.json'))
    expect(result.reason).toContain('deleting that file')
    expect(log()).toContain('broken-rules-file')
  })

  it('refuses the call when the rules file cannot be read', () => {
    fs.mkdirSync(path.join(dir, 'rules.json'))
    expect(run(call()).denied).toBe(true)
  })

  it('lets the call through, with exit 1, when its own input makes no sense', () => {
    rules({ kind: 'all' })
    expect(run('not json')).toMatchObject({ status: 1, stdout: '' })
  })

  it('still refuses when the log cannot be written', () => {
    rules({ kind: 'all' })
    fs.mkdirSync(path.join(dir, 'refused.jsonl'))
    expect(run(call()).denied).toBe(true)
  })
})

describe('the log', () => {
  it('has who, which tool and which rule, and never the command, input or path', () => {
    const cwd = path.join(root, 'MARKER-PATH')
    fs.mkdirSync(cwd)
    rules({ kind: 'all' })
    run(call({ cwd, agent_id: 'agent-9', tool_input: { command: 'MARKER-COMMAND', content: 'MARKER-INPUT', file_path: '/MARKER-FILE' } }))
    const entry = JSON.parse(log())
    expect(Object.keys(entry).sort()).toEqual(['agent', 'rule', 'session', 'time', 'tool'])
    expect(entry).toMatchObject({ session: 'session-a', agent: 'agent-9', tool: 'Bash', rule: 'r-0' })
    expect(log()).not.toContain('MARKER')
    expect((fs.statSync(path.join(dir, 'refused.jsonl')).mode & 0o777).toString(8)).toBe('600')
  })

  it('does not grow without limit', () => {
    rules({ kind: 'all' })
    fs.writeFileSync(path.join(dir, 'refused.jsonl'), 'x\n'.repeat(150_000))
    run(call())
    expect(fs.statSync(path.join(dir, 'refused.jsonl')).size).toBeLessThan(1000)
    expect(fs.existsSync(path.join(dir, 'refused.jsonl.1'))).toBe(true)
  })

  it('is not written by the self-test, which is refused whatever the rules', () => {
    const result = run(call(), ['--self-test'])
    expect(result.denied).toBe(true)
    expect(log()).toBe('')
  })
})

describe('start-up', () => {
  it('works through a link to the data folder', () => {
    rules({ kind: 'all' })
    const link = path.join(root, 'data-link')
    fs.symlinkSync(dir, link)
    script = path.join(link, 'off-switch.mjs')
    expect(run(call()).denied).toBe(true)
  })
})
