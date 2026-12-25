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

/** The ways to read one simple command: as written, and with what stands in front removed. */
function readings(words) {
  const found = []
  let rest = words
  // Bounded, so that a silly command can't keep the hook busy until it times out.
  for (let wrapped = 0; wrapped < 10; wrapped++) {
    const first = rest.findIndex((word) => !/^[A-Za-z_]\w*\+?=/.test(word))
    if (first < 0) return found
    rest = rest.slice(first)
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
  return found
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
 * its command, so that a commit message is not read as commands.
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
    const add = (more) => (word = (word ?? '') + more)
    const endWord = () => {
      if (word !== null) command.words.push(word)
      word = null
    }
    const endCommand = () => {
      endWord()
      if (command.words.length > 0) out.push(command)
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
        open++
        endCommand()
      } else if (c === ')') {
        if (open === 0 && close === ')') break
        open--
        endCommand()
      } else if (';&|\n'.includes(c)) {
        endCommand()
        if (c === '\n') readHeredocs()
      } else add(c)
    }
    endCommand()
  }
  read(null, 0)
  return out
}

/** More options that may stand before a subcommand, on top of git's and gh's. */
const MORE_OPTIONS = {
  npm: ['--prefix', '-C', '-w', '--workspace', '--registry', '--userconfig'],
  pnpm: ['-C', '--dir', '--filter', '-F'],
  docker: ['--context', '-H', '--host', '--config', '-l', '--log-level'],
  kubectl: ['-n', '--namespace', '--context', '--kubeconfig', '--cluster'],
  gcloud: ['--project', '--account', '--configuration', '--format', '--verbosity'],
  aws: ['--profile', '--region', '--endpoint-url', '--output'],
}
const RUNNERS = [['npx'], ['bunx'], ['pnpm', 'exec'], ['pnpm', 'dlx'], ['yarn', 'dlx'], ['npm', 'exec']]

/** The ways to read one command for approvals: as the off switch does, and a few more. */
function approvalReadings(words) {
  const found = []
  const queue = readings(words)
  for (let n = 0; n < queue.length && n < 100; n++) {
    const [first, ...args] = queue[n]
    // "vercel@latest" is vercel.
    const program = first.replace(/(?!^)@.*$/, '')
    found.push([program, ...args])
    const options = Object.hasOwn(MORE_OPTIONS, program) ? MORE_OPTIONS[program] : null
    if (options) {
      let at = 0
      while (at < args.length && args[at].startsWith('-')) at += options.includes(args[at]) ? 2 : 1
      if (at > 0) found.push([program, ...args.slice(at)])
    }
    const runner = RUNNERS.find((each) => each.every((word, at) => queue[n][at] === word))
    if (runner) {
      let at = runner.length
      while (at < queue[n].length && queue[n][at].startsWith('-')) at += ['-p', '--package'].includes(queue[n][at]) ? 2 : 1
      queue.push(...readings(queue[n].slice(at)))
    }
  }
  return found
}

const HOME = os.homedir()
const plain = (args) => args.filter((arg) => !arg.startsWith('-'))
const has = (args, ...flags) => args.some((arg) => flags.includes(arg.split('=')[0]))
/** Asking for help or a dry run changes nothing. */
const harmless = (args) =>
  args.some((arg) => arg === '--help' || (arg.startsWith('--dry-run') && !/=(false|none)$/.test(arg)))
/** The first words that are not options are these. */
const sub = (args, ...words) => {
  const found = plain(args)
  return words.every((word, at) => word.split('|').includes(found[at]))
}
/** `word` is among the first few words that are not options. */
const among = (args, word, first) => plain(args).slice(0, first).includes(word)

function removal(program, args) {
  if (program !== 'rm' || !args.some((arg) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(arg))) return null
  // Without redirections, such as 2>/dev/null or > log.
  return args.filter((arg, at) => !arg.startsWith('-') && !/^\d*[<>]/.test(arg) && !/^\d*[<>]+$/.test(args[at - 1] ?? ''))
}

const BUILD_FOLDERS = ['node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.turbo', '.cache', '__pycache__', '.pytest_cache', 'tmp']
function scratch(target) {
  const names = target.split('/')
  if (names.includes('..')) return false
  if (/^(\/private)?\/(tmp|var\/folders)\/[^*]|^\$\{?TMPDIR\}?\/./.test(target)) return true
  return !target.includes('$') && names.some((name) => BUILD_FOLDERS.includes(name))
}

const homeOrRoot = (target) => {
  if (target === '') return false
  let end = target.length
  while (end > 0 && '/*.'.includes(target[end - 1]) && (target[end - 1] !== '.' || target[end - 2] === '/')) end--
  return ['', '~', '$HOME', '${HOME}', HOME, '/Users', '/home'].includes(target.slice(0, end))
}

/** What a `git push` would overwrite or remove, or null if it only adds. */
function destructivePush(program, args) {
  if (program !== 'git' || args[0] !== 'push' || harmless(args) || args.includes('-n')) return null
  const refs = plain(args.slice(1)).slice(1)
  const flags = args.filter((arg) => arg.startsWith('-'))
  const destroys =
    flags.some((flag) => /^--(force$|force-with-lease|mirror$|delete$)|^-[a-zA-Z]*[fd]/.test(flag)) ||
    refs.some((ref) => ref.startsWith('+') || ref.startsWith(':'))
  return destroys ? refs : null
}
const isMain = (ref) => ['main', 'master'].includes(ref.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, ''))

const SQL_PROGRAMS = ['psql', 'mysql', 'mariadb', 'sqlite3', 'duckdb', 'clickhouse-client', 'sqlcmd', 'snowsql', 'bq', 'cockroach']
const DROPS = /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i

/** An MCP tool's own name, without its server. */
const mcpName = (tool) =>
  tool.startsWith('mcp__') ? tool.slice(tool.lastIndexOf('__') + 2).toLowerCase().replaceAll('-', '_') : ''
const named = (...names) => (tool) => names.includes(mcpName(tool))
const filled = (value) => Array.isArray(value) && value.length > 0

/**
 * The built-in patterns. `command` looks at one reading of a command: the program, its
 * arguments and what a heredoc feeds it. `tool` looks at a tool call. The page says in
 * plain words what each one matches, under the same id.
 */
const PATTERNS = {
  publish: {
    'npm-publish': { command: (p, a) => ['npm', 'pnpm', 'yarn', 'bun'].includes(p) && (sub(a, 'publish') || sub(a, 'npm', 'publish')) && !harmless(a) },
    'package-publish': {
      command: (p, a) => !harmless(a) && ((['cargo', 'poetry', 'uv'].includes(p) && sub(a, 'publish')) || (p === 'gem' && sub(a, 'push')) || (p === 'twine' && sub(a, 'upload'))),
    },
    'gh-release': { command: (p, a) => p === 'gh' && sub(a, 'release', 'create|upload') && !harmless(a) },
    'docker-push': {
      command: (p, a) => ['docker', 'podman'].includes(p) && !harmless(a) && (sub(a, 'push') || sub(a, 'image|compose|manifest', 'push') || (sub(a, 'buildx') && a.includes('--push'))),
    },
    'repo-public': {
      command: (p, a) => p === 'gh' && ((sub(a, 'repo', 'edit') && /--visibility[= ]public\b/.test(a.join(' '))) || (sub(a, 'repo', 'create') && a.includes('--public'))),
    },
  },
  deploy: {
    'gcloud-deploy': {
      command: (p, a) => p === 'gcloud' && !harmless(a) && !sub(a, 'logging|config|help|topic') && (among(a, 'deploy', 3) || sub(a, 'builds', 'submit')),
    },
    'terraform-apply': { command: (p, a) => ['terraform', 'tofu', 'terragrunt'].includes(p) && sub(a, 'apply') && !harmless(a) },
    vercel: {
      command: (p, a) => p === 'vercel' && !harmless(a) && !has(a, '--version', '-v', '-h') && (plain(a).length === 0 || sub(a, 'deploy|promote|rollback') || a.includes('--prod')),
    },
    'other-deploy': {
      command: (p, a) => !harmless(a) && ((['netlify', 'fly', 'flyctl', 'firebase', 'wrangler'].includes(p) && sub(a, 'deploy')) || (p === 'wrangler' && sub(a, 'publish'))),
    },
    'workflow-run': { command: (p, a) => p === 'gh' && sub(a, 'workflow', 'run') && !harmless(a) },
    'kubectl-apply': { command: (p, a) => !harmless(a) && ((p === 'kubectl' && sub(a, 'apply|replace|rollout')) || (p === 'helm' && sub(a, 'install|upgrade|rollback'))) },
  },
  delete: {
    'rm-recursive': {
      command: (p, a) => {
        const targets = removal(p, a)
        return targets !== null && (targets.length === 0 || !targets.every(scratch))
      },
    },
    'gh-delete': { command: (p, a) => p === 'gh' && sub(a, 'repo|release', 'delete') && !harmless(a) },
    'git-force-push': { command: (p, a) => destructivePush(p, a) !== null },
    'drop-data': {
      command: (p, a, input) => p === 'dropdb' || (p === 'bq' && sub(a, 'rm')) || (SQL_PROGRAMS.includes(p) && DROPS.test(`${a.join(' ')}\n${input}`)),
      tool: (tool, input) => ['execute_sql', 'run_sql', 'apply_migration', 'query'].includes(mcpName(tool)) && DROPS.test(String(input?.query ?? input?.sql ?? '')),
    },
    'bucket-delete': {
      command: (p, a) =>
        !harmless(a) &&
        ((p === 'gsutil' && (sub(a, 'rb') || (sub(a, 'rm') && a.some((arg) => /^-[a-zA-Z]*[rR]/.test(arg))))) ||
          (p === 'gcloud' && sub(a, 'storage', 'rm') && has(a, '-r', '-R', '--recursive')) ||
          (p === 'aws' && sub(a, 's3', 'rb|rm') && (sub(a, 's3', 'rb') || a.includes('--recursive')))),
    },
    'cloud-delete': {
      command: (p, a) =>
        !harmless(a) &&
        ((p === 'gcloud' && among(a, 'delete', 5)) || (p === 'kubectl' && sub(a, 'delete')) || (['terraform', 'tofu', 'terragrunt'].includes(p) && sub(a, 'destroy'))),
    },
  },
  send: {
    'send-message-tool': { tool: named('send_message', 'send', 'post_message', 'send_dm', 'reply', 'reply_all', 'send_reply', 'slack_send_message', 'slack_post_message') },
    'send-mail-tool': { tool: named('send_email', 'send_mail', 'send_draft', 'forward', 'forward_email') },
    'invite-tool': {
      tool: (tool, input) =>
        named('send_invite', 'send_invitation', 'invite', 'invite_user', 'share_file', 'respond_to_event')(tool) ||
        (named('create_event', 'update_event')(tool) && (filled(input?.attendees) || filled(input?.attendeeEmails))),
    },
    'mail-command': { command: (p, a) => ['mail', 'mailx', 'sendmail', 'mutt', 'msmtp'].includes(p) && !harmless(a) },
  },
  spend: {
    'buy-tool': {
      tool: named('purchase', 'buy', 'checkout', 'place_order', 'create_order', 'create_payment', 'create_payment_intent', 'create_checkout_session', 'create_subscription', 'upgrade_plan', 'upgrade_subscription', 'buy_domain', 'purchase_domain'),
    },
    'cloud-create': {
      command: (p, a) =>
        !harmless(a) &&
        ((p === 'gcloud' && among(a, 'create', 4) && plain(a).slice(0, 3).some((word) => ['instances', 'clusters'].includes(word))) ||
          (p === 'aws' && (sub(a, 'ec2', 'run-instances') || sub(a, 'rds', 'create-db-instance') || sub(a, 'eks', 'create-cluster'))) ||
          (p === 'az' && sub(a, 'vm|aks', 'create')) ||
          (p === 'doctl' && among(a, 'create', 4)) ||
          (p === 'gh' && sub(a, 'codespace', 'create')) ||
          (p === 'heroku' && sub(a, 'addons:create'))),
    },
    'domain-buy': {
      command: (p, a) =>
        !harmless(a) &&
        ((p === 'gcloud' && sub(a, 'domains', 'registrations', 'register')) || (p === 'vercel' && sub(a, 'domains', 'buy')) || (p === 'aws' && sub(a, 'route53domains', 'register-domain'))),
    },
    'stripe-charge': { command: (p, a) => p === 'stripe' && sub(a, 'charges|payment_intents|subscriptions', 'create') },
  },
  never: {
    'rm-home-root': { command: (p, a) => removal(p, a)?.some(homeOrRoot) === true },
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

/** The tool call as approval rules see it: each command is split up once. */
function approvalCall(call) {
  const tool = String(call.tool_name)
  const text = COMMAND_TOOLS.includes(tool) ? call.tool_input?.command : null
  const commands = typeof text === 'string'
    ? shellCommands(text).map(({ words, input }) => {
        const readings = approvalReadings(words)
        // Each reading is split once, not once for every pattern.
        return { readings, split: readings.map(([program, ...args]) => [program, args]), input }
      })
    : []
  return { tool, input: call.tool_input, commands }
}

function ownMatches(rule, call) {
  if (rule.type === 'tool') {
    const value = rule.value.replace(/__\*?$/, '')
    return call.tool === value || (value.startsWith('mcp__') && call.tool.startsWith(`${value}__`))
  }
  const wanted = splitCommand(rule.value)[0]
  if (!wanted) return false
  wanted[0] = programName(wanted[0])
  return call.commands.some((command) => command.readings.some((reading) => wanted.every((word, at) => reading[at] === word)))
}

function patternMatches(pattern, call) {
  if (pattern.tool?.(call.tool, call.input)) return true
  return Boolean(pattern.command) && call.commands.some(({ split, input }) => split.some(([program, args]) => pattern.command(program, args, input)))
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
    if (fs.statSync(APPROVALS_LOG).size > APPROVALS_MAX_BYTES) {
      fs.renameSync(APPROVALS_LOG, `${APPROVALS_LOG}.${Date.now()}-${process.pid}`)
    }
  } catch {
    // No log yet, or another call has just rotated it.
  }
  try {
    fs.appendFileSync(APPROVALS_LOG, `${line}\n`, { mode: 0o600 })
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
    if (Date.now() - fs.statSync(BROKEN_SEEN).mtimeMs < 600_000) return null
  } catch {
    // Not said yet.
  }
  note(call, { rule: 'broken-approvals-file', kind: 'broken', effect: 'off' })
  try {
    fs.writeFileSync(BROKEN_SEEN, '', { mode: 0o600 })
  } catch {
    // It will be said again.
  }
  return { systemMessage: `Mission Control's approvals file (${APPROVALS}) can't be read, so no approval rule is applied. Fix it on the Approvals page, or delete that file.` }
}

function approve(call) {
  let approvals
  try {
    if (fs.statSync(APPROVALS).size > 100 * 1024) throw new Error('too big')
    approvals = parseApprovals(JSON.parse(fs.readFileSync(APPROVALS, 'utf8')))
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
