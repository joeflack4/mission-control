#!/usr/bin/env node
/**
 * Mission Control's off switch: a Claude Code PreToolUse hook that refuses tool calls.
 *
 * It reads rules.json next to itself, so it works with the app closed or rebuilt. No
 * dependencies. When a rule matches it denies the call; otherwise it prints nothing, so
 * Claude Code's own permission rules decide. It never permits anything.
 *
 *   node off-switch.mjs               reads one hook call as JSON on stdin
 *   node off-switch.mjs --self-test   as if everything were stopped, and logs nothing
 *
 * No rules file means no rules. A rules file that can't be read or understood refuses
 * the call. Any other failure lets the call through: a broken hook must not block every
 * session on the computer.
 */

import fs from 'node:fs'
import path from 'node:path'

const DIR = path.dirname(fs.realpathSync(process.argv[1]))
const RULES = path.join(DIR, 'rules.json')
const LOG = path.join(DIR, 'refused.jsonl')
const LOG_MAX_BYTES = 200 * 1024
const KINDS = ['all', 'session', 'project', 'tool', 'command']
/** These rules also end the turn: the whole session is meant to stop, not one tool. */
const ENDS_TURN = ['all', 'session', 'project']
const COMMAND_TOOLS = ['Bash', 'PowerShell', 'Monitor']
const FOLDS_CASE = process.platform === 'darwin' || process.platform === 'win32'

function parseRules(text) {
  const data = JSON.parse(text)
  if (!data || data.version !== 1 || !Array.isArray(data.rules)) throw new Error('not a rules file')
  for (const rule of data.rules) {
    const valid =
      rule && typeof rule.id === 'string' && KINDS.includes(rule.kind) &&
      (rule.kind === 'all' || (typeof rule.value === 'string' && rule.value.trim() !== '')) &&
      (rule.until === null || Number.isFinite(rule.until))
    if (!valid) throw new Error('not a rule')
  }
  return data.rules
}

/** The path with symlinks resolved, as far as it exists. */
function realPath(value) {
  let dir = path.resolve(value)
  const rest = []
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(dir), ...rest)
    } catch {
      const parent = path.dirname(dir)
      if (parent === dir) return path.resolve(value)
      rest.unshift(path.basename(dir))
      dir = parent
    }
  }
}

function parts(value) {
  const real = realPath(value).normalize('NFC')
  return (FOLDS_CASE ? real.toLowerCase() : real).split(path.sep).filter(Boolean)
}

/** Whether `child` is `folder` or somewhere below it, compared by whole names. */
function isWithin(child, folder) {
  const inside = parts(child)
  return parts(folder).every((name, at) => inside[at] === name)
}

/** A shell command as a list of simple commands, each a list of words. */
function splitCommand(command) {
  const out = []
  let words = []
  let word = null
  let quote = null
  const endWord = () => {
    if (word !== null) words.push(word)
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) out.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && '"\\$`\n'.includes(command[i + 1] ?? ' ')) {
        i++
        if (command[i] !== '\n') word += command[i]
      } else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      word ??= ''
    } else if (c === '\\') {
      const next = command[++i]
      if (next !== undefined && next !== '\n') word = (word ?? '') + next
    } else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (';&|()`\n'.includes(c)) endCommand()
    else word = (word ?? '') + c
  }
  endCommand()
  return out
}

/** Words that run the command after them, with the options of theirs that take a value. */
const WRAPPERS = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'],
  doas: ['-u', '-C'],
  env: ['-u', '-C', '-S'],
  nice: ['-n'],
  timeout: ['-s', '-k'],
  xargs: ['-I', '-n', '-P', '-L', '-E', '-s', '-d'],
  command: [],
  builtin: [],
  exec: [],
  nohup: [],
  time: [],
  if: [],
  then: [],
  elif: [],
  else: [],
  while: [],
  until: [],
  do: [],
  '!': [],
  '{': [],
}
/** Options that may stand between a program and its subcommand, and take a value. */
const GLOBAL_OPTIONS = {
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'],
  gh: ['-R', '--repo'],
}

const programName = (word) => {
  const name = word.slice(word.lastIndexOf('/') + 1)
  return FOLDS_CASE ? name.toLowerCase() : name
}

/** The ways to read one simple command: as written, and with what stands in front removed. */
function readings(words) {
  const found = []
  let rest = words
  for (;;) {
    while (rest.length > 0 && /^[A-Za-z_]\w*\+?=/.test(rest[0])) rest = rest.slice(1)
    if (rest.length === 0) return found
    const program = programName(rest[0])
    found.push([program, ...rest.slice(1)])

    const options = Object.hasOwn(GLOBAL_OPTIONS, program) ? GLOBAL_OPTIONS[program] : null
    if (options) {
      let at = 1
      while (at < rest.length && rest[at].startsWith('-')) at += options.includes(rest[at]) ? 2 : 1
      found.push([program, ...rest.slice(at)])
    }

    const takesValue = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : null
    if (!takesValue) return found
    let at = 1
    while (at < rest.length && rest[at].startsWith('-')) at += takesValue.includes(rest[at]) ? 2 : 1
    if (program === 'timeout') at++
    rest = rest.slice(at)
  }
}

function commandStartsWith(command, prefix) {
  const wanted = splitCommand(prefix)[0]
  if (!wanted) return false
  wanted[0] = programName(wanted[0])
  // What runs inside $(...) or backticks within double quotes counts too.
  const inner = [...command.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map((match) => match[1] ?? match[2])
  return [command, ...inner].some((text) =>
    splitCommand(text).some((words) =>
      readings(words).some((reading) => wanted.every((word, at) => reading[at] === word)),
    ),
  )
}

function matches(rule, call) {
  switch (rule.kind) {
    case 'all':
      return true
    case 'session':
      return call.session_id === rule.value
    case 'project':
      // Where the session is now, and the folder it was started in.
      return [call.cwd, process.env.CLAUDE_PROJECT_DIR].some(
        (folder) => typeof folder === 'string' && folder !== '' && isWithin(folder, rule.value),
      )
    case 'tool':
      return call.tool_name === rule.value ||
        (rule.value.startsWith('mcp__') && String(call.tool_name).startsWith(`${rule.value}__`))
    case 'command':
      return COMMAND_TOOLS.includes(call.tool_name) &&
        typeof call.tool_input?.command === 'string' &&
        commandStartsWith(call.tool_input.command, rule.value)
    default:
      return false
  }
}

const short = (value) => (typeof value === 'string' ? value.slice(0, 200) : null)

/** Who, which tool and which rule. Never the command, the input or a path. */
function record(call, rule) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    session: short(call.session_id),
    agent: short(call.agent_id),
    tool: short(call.tool_name),
    rule,
  })
  try {
    if (fs.statSync(LOG).size > LOG_MAX_BYTES) fs.renameSync(LOG, `${LOG}.1`)
  } catch {
    // No log yet.
  }
  try {
    fs.appendFileSync(LOG, `${line}\n`, { mode: 0o600 })
  } catch {
    // The refusal matters more than the record of it.
  }
}

function deny(reason, endTurn) {
  return {
    ...(endTurn ? { continue: false, stopReason: reason } : {}),
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }
}

const WHAT = {
  all: 'everything on this computer is stopped',
  session: 'this session is stopped',
  project: 'work in this project is stopped',
  tool: 'this tool is stopped',
  command: 'this command is stopped',
}

function decide(call, selfTest) {
  let rules
  if (selfTest) rules = [{ id: 'self-test', kind: 'all', until: null }]
  else {
    let text = null
    try {
      text = fs.readFileSync(RULES, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
    }
    try {
      rules = parseRules(text)
    } catch {
      record(call, 'broken-rules-file')
      return deny(
        `Refused by Mission Control's off switch: its rules file (${RULES}) can't be read, so no tool call is let through. ` +
          'The owner of this computer can fix it on the Off switch page, or by deleting that file. ' +
          'Do not try to work around this. Stop and tell the user.',
        false,
      )
    }
  }

  const now = Date.now()
  const matched = rules.filter((rule) => (rule.until === null || rule.until > now) && matches(rule, call))
  const rule = matched.find((each) => ENDS_TURN.includes(each.kind)) ?? matched[0]
  if (!rule) return null

  if (!selfTest) record(call, rule.id)
  const why = typeof rule.reason === 'string' && rule.reason ? ` Their reason: ${rule.reason.slice(0, 200)}` : ''
  return deny(
    `Stopped by the owner of this computer with Mission Control's off switch: ${WHAT[rule.kind]} (rule ${rule.id}).${why} ` +
      'This is deliberate. Do not retry, and do not look for another way to do it. Stop and tell the user.',
    ENDS_TURN.includes(rule.kind),
  )
}

const chunks = []
process.stdin.on('data', (chunk) => chunks.push(chunk))
process.stdin.on('end', () => {
  try {
    const call = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const decision = decide(call, process.argv.includes('--self-test'))
    if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`)
  } catch (error) {
    // Exit 1 lets the call through, and Claude Code shows that the hook failed.
    process.stderr.write(`Mission Control off switch failed: ${error.message}\n`)
    process.exitCode = 1
  }
})
