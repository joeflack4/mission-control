#!/usr/bin/env node
/**
 * Mission Control's off switch and approvals: one Claude Code PreToolUse hook.
 *
 * It reads rules.json (off switch) and approvals.json next to itself, so it works with the
 * app closed or rebuilt. No dependencies. A matching rule denies the call or, for
 * approvals, asks the person; otherwise it prints nothing, so Claude Code's own permission
 * rules decide. It never permits anything. The off switch is looked at first and wins.
 *
 *   node off-switch.mjs               reads one hook call as JSON on stdin
 *   node off-switch.mjs --self-test   as if everything were stopped, and logs nothing
 *   node off-switch.mjs --explain     which approval rules match {approvals, call}; no log
 *   node off-switch.mjs --catalog     the built-in kinds of action and their patterns
 *
 * No file means no rules. An off switch file that can't be read or understood refuses the
 * call. An approvals file that can't is left out, with a line in the log. Any other failure
 * lets the call through: a broken hook must not block every session on the computer.
 */

import fs from 'node:fs'
import os from 'node:os'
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

/**
 * The ways to read one simple command: as written, and with what stands in front removed.
 * Each is a program and where its arguments start, so that nothing is copied and a long
 * line of wrappers takes no longer than it is.
 */
function* readings(words, at = 0, wrappers = WRAPPERS) {
  const skipOptions = (from, takesValue) => {
    let next = from
    while (next < words.length && words[next].startsWith('-')) next += takesValue.includes(words[next]) ? 2 : 1
    return next
  }
  for (;;) {
    while (at < words.length && /^[A-Za-z_]\w*\+?=/.test(words[at])) at++
    if (at >= words.length) return
    const program = programName(words[at])
    const from = at + 1
    yield { program, from }

    const options = Object.hasOwn(GLOBAL_OPTIONS, program) ? GLOBAL_OPTIONS[program] : null
    if (options) yield { program, from: skipOptions(from, options) }

    const takesValue = Object.hasOwn(wrappers, program) ? wrappers[program] : null
    if (!takesValue) return
    at = skipOptions(from, takesValue)
    if (program === 'timeout') at++
  }
}

/** Whether one reading of a command starts with the wanted words. */
function startsWords(words, { program, from }, wanted) {
  return program === wanted[0] && wanted.every((word, at) => at === 0 || words[from + at - 1] === word)
}

function commandStartsWith(command, prefix) {
  const wanted = splitCommand(prefix)[0]
  if (!wanted) return false
  wanted[0] = programName(wanted[0])
  // What runs inside $(...) or backticks within double quotes counts too.
  const inner = [...command.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map((match) => match[1] ?? match[2])
  return [command, ...inner].some((text) =>
    splitCommand(text).some((words) => {
      for (const reading of readings(words)) if (startsWords(words, reading, wanted)) return true
      return false
    }),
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

// ---------------------------------------------------------------------------------------
// Approvals: rules by kind of action, each Off, Only record, Ask or Refuse.

const APPROVALS = path.join(DIR, 'approvals.json')
const APPROVALS_LOG = path.join(DIR, 'approvals.jsonl')
const BROKEN_SEEN = path.join(DIR, 'approvals.broken-logged')
const APPROVALS_MAX_BYTES = 200 * 1024
/** Strongest last. */
const EFFECTS = ['off', 'record', 'ask', 'refuse']

/**
 * The simple commands of a shell command, those inside $(...) and backticks included.
 * Text in single quotes and comments runs nothing, and a heredoc is kept as the input of
 * its command, so that a commit message is not read as commands. Each command also says
 * whether it is inside brackets or a substitution, and what joins it to its neighbours.
 */
function shellCommands(text) {
  const out = []
  let i = 0
  const read = (close, depth) => {
    let command = { words: [], input: '' }
    let word = null
    let quote = null
    let open = 0
    let heredocs = []
    let joint = ''
    let last = null
    const add = (more) => (word = (word ?? '') + more)
    const endWord = () => {
      if (word !== null) command.words.push(word)
      word = null
    }
    const endCommand = () => {
      endWord()
      if (command.words.length > 0) {
        command.nested = depth > 0 || open > 0
        command.before = joint.replaceAll('\n', '') || (joint && ';')
        command.after = ''
        if (last) last.after = command.before
        out.push(command)
        last = command
        joint = ''
      }
      command = { words: [], input: '' }
    }
    const readHeredocs = () => {
      for (const { delimiter, owner } of heredocs) {
        while (i + 1 < text.length) {
          let end = text.indexOf('\n', i + 1)
          if (end < 0) end = text.length
          const line = text.slice(i + 1, end)
          i = end
          if (line.replace(/^\t+/, '') === delimiter) break
          owner.input += `${line}\n`
        }
      }
      heredocs = []
    }
    for (; i < text.length; i++) {
      const c = text[i]
      const next = text[i + 1]
      if (quote === "'") {
        if (c === "'") quote = null
        else word += c
      } else if (c === '\\') {
        i++
        if (next !== undefined && next !== '\n') add(next)
      } else if (c === '$' && next === '(' && text[i + 2] === '(') {
        const end = text.indexOf('))', i + 3)
        i = end < 0 ? text.length : end + 1
        add('$(())')
      } else if (c === '$' && next === '(' && depth < 20) {
        i += 2
        read(')', depth + 1)
        add('$()')
      } else if (c === '`' && close === '`') break
      else if (c === '`' && depth < 20) {
        i++
        read('`', depth + 1)
        add('``')
      } else if (quote === '"') {
        if (c === '"') quote = null
        else word += c
      } else if (c === '"' || c === "'") {
        quote = c
        add('')
      } else if (c === '#' && word === null) {
        const end = text.indexOf('\n', i)
        i = (end < 0 ? text.length : end) - 1
      } else if (c === '<' && next === '<' && text[i + 2] === '<') {
        add('<<<')
        i += 2
      } else if (c === '<' && next === '<') {
        const found = /^<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/.exec(text.slice(i, i + 200))
        if (found) {
          endWord()
          heredocs.push({ delimiter: found[1] ?? found[2] ?? found[3], owner: command })
          i += found[0].length - 1
        } else add(c)
      } else if (c === ' ' || c === '\t' || c === '\r') endWord()
      else if (c === '(') {
        endCommand()
        open++
      } else if (c === ')') {
        if (open === 0 && close === ')') break
        // Ended while still inside, so that the last command there is known to be.
        endCommand()
        open--
      } else if (c === '&' && (next === '>' || text[i - 1] === '>' || text[i - 1] === '<')) add(c)
      else if (';&|\n'.includes(c)) {
        endCommand()
        joint += c
        if (c === '\n') readHeredocs()
      } else add(c)
    }
    endCommand()
    if (last) last.after = joint.replaceAll('\n', '')
  }
  read(null, 0)
  return out
}

/** Options that take a value, wherever they stand, so that the value isn't read as a subcommand. */
const VALUE_OPTIONS = {
  npm: ['--prefix', '-C', '-w', '--workspace', '--registry', '--userconfig'],
  pnpm: ['-C', '--dir', '--filter', '-F'],
  docker: ['--context', '-H', '--host', '--config', '-l', '--log-level', '-f', '--file', '-p', '--project-name', '--env-file', '--profile'],
  kubectl: ['-n', '--namespace', '--context', '--kubeconfig', '--cluster'],
  helm: ['-n', '--namespace', '--kube-context', '--kubeconfig'],
  gcloud: ['--project', '--account', '--configuration', '--format', '--verbosity', '--region'],
  aws: ['--profile', '--region', '--endpoint-url', '--output'],
  gh: ['-R', '--repo'],
  vercel: ['--token', '-t', '--scope', '-S', '--cwd', '--local-config', '-A', '--global-config', '-Q'],
  fly: ['-a', '--app', '-c', '--config', '-t', '--access-token'],
  flyctl: ['-a', '--app', '-c', '--config', '-t', '--access-token'],
  firebase: ['-P', '--project', '--token', '--config', '--account'],
}
/** Other names of the same program. */
const ALIASES = { vc: 'vercel', 'firebase-tools': 'firebase', 'netlify-cli': 'netlify' }
/** The long forms too. Only here: the off switch reads commands as it did. */
const APPROVAL_WRAPPERS = {
  ...WRAPPERS,
  sudo: [...WRAPPERS.sudo, '--user', '--group', '--host', '--prompt', '--chdir', '--role', '--type', '--other-user', '--close-from'],
  timeout: [...WRAPPERS.timeout, '--signal', '--kill-after'],
}
const RUNNERS = [['npx'], ['bunx'], ['pnpm', 'exec'], ['pnpm', 'dlx'], ['yarn', 'dlx'], ['npm', 'exec'], ['uvx'], ['uv', 'run']]
const SHELLS = ['sh', 'bash', 'zsh']

/** The ways to read one command for approvals: as the off switch does, also past npx and the like. */
function approvalReadings(words) {
  const found = []
  let at = 0
  for (let ran = 0; at !== null && ran < 5; ran++) {
    const start = at
    at = null
    for (const reading of readings(words, start, APPROVAL_WRAPPERS)) {
      found.push(reading)
      const first = reading.from - 1
      const runner = RUNNERS.find((each) => each.every((word, n) => words[first + n] === word))
      if (!runner) continue
      at = first + runner.length
      while (at < words.length && words[at].startsWith('-')) at += ['-p', '--package', '--with', '--python', '--from'].includes(words[at]) ? 2 : 1
    }
  }
  return found
}

/** One reading as the patterns see it: the program, all its arguments, and those that aren't options. */
function forPatterns(words, { program, from }) {
  // "vercel@latest" is vercel.
  const version = program.indexOf('@', 1)
  let name = version < 0 ? program : program.slice(0, version)
  if (Object.hasOwn(ALIASES, name)) name = ALIASES[name]
  const args = words.slice(from)
  const takesValue = Object.hasOwn(VALUE_OPTIONS, name) ? VALUE_OPTIONS[name] : []
  const plain = []
  for (let at = 0; at < args.length; at++) {
    if (!args[at].startsWith('-')) plain.push(args[at])
    else if (takesValue.includes(args[at])) at++
  }
  return { program: name, args, plain }
}

/** Whether a shell with these arguments runs what it is fed: it has no script name and no -c. */
function readsInput(args) {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]
    if (arg.startsWith('<<<') || /^(\d*|&)[<>]/.test(arg)) {
      // A redirection, whose target may be the next word.
      if (/^(<<<|(\d*|&)[<>]+&?)$/.test(arg)) at++
    } else if (/^-[a-zA-Z]*s/.test(arg)) return true
    else if (/^-[a-zA-Z]*c/.test(arg)) return false
    else if (['-o', '+o', '-O', '--rcfile', '--init-file'].includes(arg)) at++
    else if (!/^[-+]/.test(arg)) return false
  }
  return true
}

/** What a here-string or a heredoc gives a shell to run. */
function fedTo(words, input) {
  const at = words.findIndex((word) => word.startsWith('<<<'))
  const string = at < 0 ? '' : words[at].slice(3) || (words[at + 1] ?? '')
  return `${string}\n${input}`
}

/** Where a `cd` leads, or null when that can't be told. */
function changedFolder(here, target) {
  const full = withHome(target ?? HOME)
  if (full.includes('$') || full === '-' || (!path.isAbsolute(full) && here === null)) return null
  const folder = path.resolve(here ?? '/', full)
  // No real path is longer, and a long run of `cd` must not keep the hook busy.
  return folder.length > 4096 ? null : folder
}

const HOME = os.homedir()
const withHome = (target) => target.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, HOME)
const has = (args, ...flags) => args.some((arg) => flags.includes(arg.split('=')[0]))
/** For these `-h` asks for help. For others, such as psql, it names a host. */
const SHORT_HELP = [
  'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'gem', 'twine', 'poetry', 'uv', 'gh', 'git', 'docker', 'podman', 'gcloud', 'az', 'doctl', 'heroku', 'stripe',
  'terraform', 'tofu', 'terragrunt', 'vercel', 'netlify', 'fly', 'flyctl', 'firebase', 'wrangler', 'kubectl', 'helm',
]
/** Programs known to have `--help`, and `--dry-run`. rm has neither: on macOS `rm -rf x --help` deletes. */
const LONG_HELP = [...SHORT_HELP, 'psql', 'mysql', 'mariadb', 'dropdb', 'bq', 'gsutil', 'mutt', 'python', 'python3']
const DRY_RUN = ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'poetry', 'uv', 'git', 'kubectl', 'helm', 'gcloud', 'aws']
/** Asking for help or a dry run changes nothing. */
const harmless = (program, args) =>
  (LONG_HELP.includes(program) && args.includes('--help')) ||
  (DRY_RUN.includes(program) && args.some((arg) => arg.startsWith('--dry-run') && !/=(false|none)$/.test(arg))) ||
  // `gh repo create -h` is its home page.
  (SHORT_HELP.includes(program) && !(program === 'gh' && args[0] === 'repo') && args.some((arg) => arg === '-h' || arg === '-help'))
/** The first words that are not options are these. */
const sub = (plain, ...words) => words.every((word, at) => word.split('|').includes(plain[at]))
/** `word` is among the first few words that are not options. */
const among = (plain, word, first) => plain.slice(0, first).includes(word)

function removal(program, args) {
  if (program !== 'rm' || !args.some((arg) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(arg))) return null
  // Without redirections, such as 2>/dev/null or > log.
  return args.filter((arg, at) => !arg.startsWith('-') && !/^\d*[<>]/.test(arg) && !/^\d*[<>]+$/.test(args[at - 1] ?? ''))
}

const BUILD_FOLDERS = [
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.turbo', '.cache', '__pycache__', '.pytest_cache', 'tmp',
  '.venv', 'venv', 'test-results', 'playwright-report',
]
const namesBelow = (folder, target) => {
  const rest = path.relative(folder, target)
  return rest === '' || rest.startsWith('..') ? null : rest.split('/')
}

/**
 * Whether deleting this loses nothing that can't be made again: a temporary folder, or a
 * build folder. A build folder's name doesn't count for the project itself, nor, outside
 * the project, for one in or just below the home folder, such as ~/projects/build.
 */
function scratch(target, here, project) {
  if (target.split('/').includes('..')) return false
  if (/^(\/private)?\/(tmp|var\/folders)\/[^*]|^\$\{?TMPDIR\}?\/./.test(target)) return true
  const full = withHome(target)
  if (full.includes('$')) return false
  const built = (names) => names.some((name) => BUILD_FOLDERS.includes(name))
  if (!path.isAbsolute(full) && here === null) return built(full.split('/'))
  const resolved = path.resolve(here ?? '/', full)
  if (typeof project === 'string') {
    if (resolved === project || project.startsWith(`${resolved}/`)) return false
    const inside = project === HOME ? null : namesBelow(project, resolved)
    if (inside) return built(inside)
  }
  const atHome = namesBelow(HOME, resolved)
  return atHome ? built(atHome.slice(2)) : built(resolved.split('/'))
}

const ROOTS = ['', HOME, '/Users', '/home']
function homeOrRoot(target, atHome) {
  if (target === '*' || target === './*') return atHome
  if (!/^[/~$]/.test(target)) return false
  const full = withHome(target)
  let end = full.length
  while (end > 0 && '/*.'.includes(full[end - 1]) && (full[end - 1] !== '.' || full[end - 2] === '/')) end--
  return ROOTS.includes(full.slice(0, end))
}

/** What a `git push` would overwrite or remove, or null if it only adds. */
function destructivePush(program, args) {
  if (program !== 'git' || args[0] !== 'push' || args.includes('-n')) return null
  const refs = args.slice(1).filter((arg) => !arg.startsWith('-')).slice(1)
  const flags = args.filter((arg) => arg.startsWith('-'))
  const destroys =
    flags.some((flag) => /^--(force$|force-with-lease|mirror$|delete$)|^-[a-zA-Z]*[fd]/.test(flag)) ||
    refs.some((ref) => ref.startsWith('+') || ref.startsWith(':'))
  return destroys ? refs : null
}
const isMain = (ref) => ['main', 'master'].includes(ref.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, ''))

const SQL_PROGRAMS = ['psql', 'mysql', 'mariadb', 'sqlite3', 'duckdb', 'clickhouse-client', 'sqlcmd', 'snowsql', 'bq', 'cockroach']
const DROPS = /\bdrop\s+(table|database|schema)\b|\btruncate\s+(table\b|[\w."`]+)/i

/** An MCP tool's own name, without its server. */
const mcpName = (tool) =>
  tool.startsWith('mcp__') ? tool.slice(tool.lastIndexOf('__') + 2).toLowerCase().replaceAll('-', '_') : ''
const named = (...names) => (tool) => names.includes(mcpName(tool))
/** Messages between Claude sessions on this computer aren't sent to anyone. */
const sends = (...names) => (tool) => !tool.startsWith('mcp__ccd_') && names.includes(mcpName(tool))
const filled = (value) => Array.isArray(value) && value.length > 0

/**
 * The built-in patterns. `command` looks at one reading of a command: the program, all its
 * arguments, those that aren't options, and what else is known about the line. `tool` looks
 * at a tool call. The page says in plain words what each one matches, under the same id.
 */
const PATTERNS = {
  publish: {
    'npm-publish': { command: (p, a, w) => ['npm', 'pnpm', 'yarn', 'bun'].includes(p) && (sub(w, 'publish') || sub(w, 'npm', 'publish')) },
    'package-publish': {
      command: (p, a, w) =>
        (p === 'cargo' && sub(w, 'publish') && !a.includes('-n')) ||
        (['poetry', 'uv'].includes(p) && sub(w, 'publish')) ||
        (p === 'gem' && sub(w, 'push')) ||
        (p === 'twine' && sub(w, 'upload')) ||
        (/^python[\d.]*$/.test(p) && a.includes('-m') && a[a.indexOf('-m') + 1] === 'twine' && a[a.indexOf('-m') + 2] === 'upload'),
    },
    'gh-release': { command: (p, a, w) => p === 'gh' && sub(w, 'release', 'create|upload') },
    'docker-push': {
      command: (p, a, w) =>
        ['docker', 'podman'].includes(p) &&
        (sub(w, 'push') || sub(w, 'image|compose|manifest', 'push') ||
          ((sub(w, 'build|buildx') || sub(w, 'image|compose', 'build')) && has(a, '--push') && !a.includes('--push=false'))),
    },
    'repo-public': {
      command: (p, a, w) => p === 'gh' && ((sub(w, 'repo', 'edit') && /--visibility[= ]public\b/.test(a.join(' '))) || (sub(w, 'repo', 'create') && a.includes('--public'))),
    },
  },
  deploy: {
    'gcloud-deploy': {
      command: (p, a, w) =>
        p === 'gcloud' && !sub(w, 'logging|config|help|topic') &&
        (among(w, 'deploy', 3) || sub(w, 'builds', 'submit') || sub(w, 'run', 'services', 'update|update-traffic|replace')),
    },
    'terraform-apply': { command: (p, a, w) => ['terraform', 'tofu', 'terragrunt'].includes(p) && sub(w, 'apply') },
    vercel: {
      command: (p, a, w) => p === 'vercel' && !has(a, '--version', '-v') && (w.length === 0 || sub(w, 'deploy|promote|rollback') || a.includes('--prod')),
    },
    'other-deploy': {
      command: (p, a, w) =>
        (['netlify', 'fly', 'flyctl', 'firebase', 'wrangler'].includes(p) && sub(w, 'deploy')) ||
        (p === 'wrangler' && (sub(w, 'publish') || sub(w, 'pages', 'deploy|publish'))),
    },
    'workflow-run': { command: (p, a, w) => p === 'gh' && sub(w, 'workflow', 'run') },
    'kubectl-apply': {
      command: (p, a, w) => (p === 'kubectl' && (sub(w, 'apply|replace') || sub(w, 'rollout', 'restart|undo'))) || (p === 'helm' && sub(w, 'install|upgrade|rollback')),
    },
  },
  delete: {
    'rm-recursive': {
      command: (p, a, w, { folders, project }) => {
        const targets = removal(p, a)
        return targets !== null && (targets.length === 0 || !targets.every((target) => folders.every((here) => scratch(target, here, project))))
      },
    },
    'gh-delete': { command: (p, a, w) => p === 'gh' && sub(w, 'repo|release', 'delete') },
    'git-force-push': { command: (p, a) => destructivePush(p, a) !== null },
    'drop-data': {
      command: (p, a, w, { input }) => p === 'dropdb' || (p === 'bq' && sub(w, 'rm')) || (SQL_PROGRAMS.includes(p) && DROPS.test(`${a.join(' ')}\n${input}`)),
      tool: (tool, input) => ['execute_sql', 'run_sql', 'apply_migration', 'query'].includes(mcpName(tool)) && DROPS.test(String(input?.query ?? input?.sql ?? '')),
    },
    'bucket-delete': {
      command: (p, a, w) =>
        (p === 'gsutil' && (sub(w, 'rb') || (sub(w, 'rm') && a.some((arg) => /^-[a-zA-Z]*[rR]/.test(arg))))) ||
        (p === 'gcloud' && sub(w, 'storage', 'rm') && has(a, '-r', '-R', '--recursive')) ||
        (p === 'aws' && sub(w, 's3', 'rb|rm') && (sub(w, 's3', 'rb') || a.includes('--recursive'))),
    },
    'cloud-delete': {
      command: (p, a, w) =>
        (p === 'gcloud' && among(w, 'delete', 5)) || (p === 'kubectl' && sub(w, 'delete')) || (['terraform', 'tofu', 'terragrunt'].includes(p) && sub(w, 'destroy')),
    },
  },
  send: {
    'send-message-tool': { tool: sends('send_message', 'send', 'post_message', 'send_dm', 'reply', 'reply_all', 'send_reply', 'slack_send_message', 'slack_post_message') },
    'send-mail-tool': { tool: sends('send_email', 'send_mail', 'send_draft', 'forward', 'forward_email') },
    'invite-tool': {
      tool: (tool, input) =>
        sends('send_invite', 'send_invitation', 'invite', 'invite_user', 'share_file', 'respond_to_event')(tool) ||
        (sends('create_event', 'update_event')(tool) && (filled(input?.attendees) || filled(input?.attendeeEmails))),
    },
    'mail-command': { command: (p) => ['mail', 'mailx', 'sendmail', 'mutt', 'msmtp'].includes(p) },
  },
  spend: {
    'buy-tool': {
      tool: named('purchase', 'buy', 'checkout', 'place_order', 'create_order', 'create_payment', 'create_payment_intent', 'create_checkout_session', 'create_subscription', 'upgrade_plan', 'upgrade_subscription', 'buy_domain', 'purchase_domain'),
    },
    'cloud-create': {
      command: (p, a, w) =>
        (p === 'gcloud' && among(w, 'create', 4) && w.slice(0, 3).some((word) => ['instances', 'clusters'].includes(word))) ||
        (p === 'aws' && (sub(w, 'ec2', 'run-instances') || sub(w, 'rds', 'create-db-instance') || sub(w, 'eks', 'create-cluster'))) ||
        (p === 'az' && sub(w, 'vm|aks', 'create')) ||
        (p === 'doctl' && among(w, 'create', 4)) ||
        (p === 'gh' && sub(w, 'codespace', 'create')) ||
        (p === 'heroku' && sub(w, 'addons:create')),
    },
    'domain-buy': {
      command: (p, a, w) =>
        (p === 'gcloud' && sub(w, 'domains', 'registrations', 'register')) || (p === 'vercel' && sub(w, 'domains', 'buy')) || (p === 'aws' && sub(w, 'route53domains', 'register-domain')),
    },
    'stripe-charge': { command: (p, a, w) => p === 'stripe' && sub(w, 'charges|payment_intents|subscriptions', 'create') },
  },
  never: {
    'rm-home-root': { command: (p, a, w, { atHome }) => removal(p, a)?.some((target) => homeOrRoot(target, atHome)) === true },
    'force-push-main': { command: (p, a) => destructivePush(p, a)?.some(isMain) === true },
    'disk-erase': {
      command: (p, a) => p.startsWith('mkfs') || (p === 'diskutil' && /^(erase|partition|zero|secureErase)/.test(a[0] ?? '')) || (p === 'dd' && a.some((arg) => /^of=\/dev\/(r?disk|sd|nvme)/.test(arg))),
    },
  },
}
/** The order rules are listed in, and which wins between equal effects. */
const APPROVAL_KINDS = ['never', 'publish', 'deploy', 'delete', 'send', 'spend']

const isList = Array.isArray
const isRuleEntry = (entry) =>
  entry && typeof entry.id === 'string' && ['command', 'tool'].includes(entry.type) &&
  typeof entry.value === 'string' && entry.value.trim() !== ''

function parseApprovals(data) {
  const bad = () => new Error('not an approvals file')
  if (!data || data.version !== 1 || typeof data.kinds !== 'object' || !data.kinds || !isList(data.own)) throw bad()
  for (const [name, kind] of Object.entries(data.kinds)) {
    if (!APPROVAL_KINDS.includes(name) || !kind || !EFFECTS.includes(kind.effect)) throw bad()
    if (!isList(kind.off) || !isList(kind.add) || !kind.add.every(isRuleEntry)) throw bad()
  }
  if (!data.own.every((rule) => isRuleEntry(rule) && EFFECTS.includes(rule.effect))) throw bad()
  return data
}

/**
 * Every command of a line in order, with what a shell is fed read as commands too.
 */
function allCommands(text, depth = 0) {
  return shellCommands(text).flatMap((command) => {
    const { words, input } = command
    const ways = approvalReadings(words)
    const found = { ...command, ways, nested: command.nested || depth > 0 }
    const fed = depth < 5 && ways.some((way) => SHELLS.includes(way.program) && readsInput(words.slice(way.from)))
    return fed ? [found, ...allCommands(fedTo(words, input), depth + 1)] : [found]
  })
}

/**
 * The commands, each with the folders it may run in. The folder is only followed for plain
 * `cd` commands: not in brackets, a substitution or a fed shell, and joined by `;`, a new
 * line or, to the `cd` before, `&&`. After any other `cd`, or a `popd`, it may be either
 * the session's folder or the one followed, and both are looked at.
 */
function readCommands(text, project) {
  let here = project
  let unsure = false
  let plainBefore = false
  const found = allCommands(text).map(({ words, input, ways, nested, before, after }) => {
    const at = here
    const change = ways.find((way) => way.program === 'cd' || way.program === 'pushd')
    if (ways.some((way) => way.program === 'popd')) unsure = true
    if (change) {
      const plain =
        !nested && change.from === 1 && ['', ';', '&&'].includes(after) &&
        (['', ';', '&'].includes(before) || (before === '&&' && plainBefore))
      if (!plain) unsure = true
      plainBefore = plain
      here = changedFolder(here, words.slice(change.from).find((word) => word === '-' || !word.startsWith('-')))
    } else plainBefore = false
    // No pattern is about a wrapper itself, so its many arguments aren't copied.
    const split = ways.filter((way) => !Object.hasOwn(APPROVAL_WRAPPERS, way.program)).map((way) => forPatterns(words, way))
    return { words, ways, split, input, at }
  })
  return found.map(({ words, ways, split, input, at }) => {
    const folders = unsure ? [project, at] : [at]
    const atHome = folders.some((folder) => folder !== null && ROOTS.includes(folder === '/' ? '' : folder))
    return { words, ways, split, context: { input, folders, project, atHome } }
  })
}

/** The tool call as approval rules see it: each command is split up once. */
function approvalCall(call) {
  const tool = String(call.tool_name)
  const text = COMMAND_TOOLS.includes(tool) ? call.tool_input?.command : null
  const project = typeof call.cwd === 'string' && path.isAbsolute(call.cwd) ? path.resolve(call.cwd) : null
  return { tool, input: call.tool_input, commands: typeof text === 'string' ? readCommands(text, project) : [] }
}

function ownMatches(rule, call) {
  if (rule.type === 'tool') {
    const value = rule.value.replace(/__\*?$/, '')
    return call.tool === value || (value.startsWith('mcp__') && call.tool.startsWith(`${value}__`))
  }
  const wanted = splitCommand(rule.value)[0]
  if (!wanted) return false
  wanted[0] = programName(wanted[0])
  return call.commands.some(({ words, ways }) => ways.some((way) => startsWords(words, way, wanted)))
}

function patternMatches(pattern, call) {
  if (pattern.tool?.(call.tool, call.input)) return true
  return Boolean(pattern.command) && call.commands.some(({ split, context }) =>
    split.some(({ program, args, plain }) => !harmless(program, args) && pattern.command(program, args, plain, context)),
  )
}

/** Every rule that matches, the one that counts first: the strongest effect. */
function approvalMatches(approvals, rawCall) {
  const call = approvalCall(rawCall)
  const found = []
  for (const kind of APPROVAL_KINDS) {
    const settings = Object.hasOwn(approvals.kinds, kind) ? approvals.kinds[kind] : { effect: 'off', off: [], add: [] }
    const add = (rule, turnedOff) => found.push({ rule, kind, effect: turnedOff ? 'off' : settings.effect, turnedOff })
    for (const [id, pattern] of Object.entries(PATTERNS[kind])) {
      if (patternMatches(pattern, call)) add(id, settings.off.includes(id))
    }
    for (const rule of settings.add) if (ownMatches(rule, call)) add(rule.id, false)
  }
  const own = approvals.own.filter((rule) => ownMatches(rule, call)).map((rule) => ({ rule: rule.id, kind: 'own', effect: rule.effect, turnedOff: false }))
  // Never first, then the owner's own rules, then the other kinds. Sorting keeps that order.
  const at = found.findIndex((match) => match.kind !== 'never')
  found.splice(at < 0 ? found.length : at, 0, ...own)
  return found.sort((a, b) => EFFECTS.indexOf(b.effect) - EFFECTS.indexOf(a.effect))
}

/** A line for the app to read. Rotated files are kept until the app has read them. */
function note(call, match) {
  const line = JSON.stringify({
    id: `${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    time: new Date().toISOString(),
    session: short(call.session_id),
    agent: short(call.agent_id),
    tool: short(call.tool_name),
    tool_use_id: short(call.tool_use_id),
    rule: match.rule,
    kind: match.kind,
    effect: match.effect,
    mode: short(call.permission_mode),
  })
  try {
    const log = fs.lstatSync(APPROVALS_LOG, { throwIfNoEntry: false })
    // A link, a pipe or a folder in the log's place is left alone.
    if (log && !log.isFile()) return
    if (log && log.size > APPROVALS_MAX_BYTES) fs.renameSync(APPROVALS_LOG, `${APPROVALS_LOG}.${Date.now()}-${process.pid}`)
  } catch {
    // Another call has just rotated it.
  }
  try {
    // The break in front keeps a line that was cut off from swallowing this one.
    fs.appendFileSync(APPROVALS_LOG, `\n${line}\n`, { mode: 0o600 })
  } catch {
    // The decision matters more than the record of it.
  }
}

const APPROVAL_WHAT = {
  never: 'something the owner listed as never to be done',
  publish: 'publishing', deploy: 'deploying', delete: 'deleting', send: 'sending', spend: 'spending money',
  own: 'an action the owner has a rule for',
}

/** A broken approvals file is left out, and said so at most every ten minutes. */
function brokenApprovals(call) {
  try {
    if (Date.now() - fs.lstatSync(BROKEN_SEEN).mtimeMs < 600_000) return null
  } catch {
    // Not said yet.
  }
  note(call, { rule: 'broken-approvals-file', kind: 'broken', effect: 'off' })
  try {
    // Made anew, so that nothing a link points to is emptied.
    fs.rmSync(BROKEN_SEEN, { force: true })
    fs.writeFileSync(BROKEN_SEEN, '', { mode: 0o600, flag: 'wx' })
  } catch {
    // It will be said again.
  }
  return { systemMessage: `Mission Control's approvals file (${APPROVALS}) can't be read, so no approval rule is applied. Fix it on the Approval rules page, or delete that file.` }
}

function readApprovals() {
  // Without waiting: a pipe would keep the hook here until Claude Code stops it.
  const file = fs.openSync(APPROVALS, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const found = fs.fstatSync(file)
    if (!found.isFile() || found.size > 100 * 1024) throw new Error('not a small file')
    return parseApprovals(JSON.parse(fs.readFileSync(file, 'utf8')))
  } finally {
    fs.closeSync(file)
  }
}

function approve(call) {
  let approvals
  try {
    approvals = readApprovals()
  } catch (error) {
    return error.code === 'ENOENT' ? null : brokenApprovals(call)
  }
  const match = approvalMatches(approvals, call)[0]
  if (!match || match.effect === 'off') return null
  note(call, match)
  if (match.effect === 'record') return null
  const what = `${APPROVAL_WHAT[match.kind]} (rule ${match.rule})`
  if (match.effect === 'refuse') {
    return deny(
      `Refused by the owner of this computer with Mission Control's approvals: ${what}. ` +
        'This is deliberate. Do not retry, and do not look for another way to do it. Tell the user.',
      false,
    )
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason:
        `Mission Control's approvals: the owner of this computer asks to confirm ${what}. ` +
        'If nobody can answer, do not look for another way to do it. Tell the user.',
    },
  }
}

const chunks = []
process.stdin.on('data', (chunk) => chunks.push(chunk))
process.stdin.on('end', () => {
  try {
    const call = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
    if (process.argv.includes('--catalog')) {
      return say(Object.fromEntries(APPROVAL_KINDS.map((kind) => [kind, Object.keys(PATTERNS[kind])])))
    }
    if (process.argv.includes('--explain')) return say(approvalMatches(parseApprovals(call.approvals), call.call))
    const selfTest = process.argv.includes('--self-test')
    const decision = decide(call, selfTest) ?? (selfTest ? null : approve(call))
    if (decision) say(decision)
  } catch (error) {
    // Exit 1 lets the call through, and Claude Code shows that the hook failed.
    process.stderr.write(`Mission Control off switch failed: ${error.message}\n`)
    process.exitCode = 1
  }
})
