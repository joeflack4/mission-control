// @vitest-environment node
// The approval rules of the hook, run as Claude Code runs it. Commands are only read, never run.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const SOURCE = path.resolve('scripts/hooks/off-switch.mjs')
const KINDS = ['publish', 'deploy', 'delete', 'send', 'spend', 'never'] as const

let root: string
let dir: string
let script: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-approve-')))
  dir = path.join(root, 'off-switch')
  fs.mkdirSync(dir)
  script = path.join(dir, 'off-switch.mjs')
  fs.copyFileSync(SOURCE, script)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const every = (effect: string) => ({
  version: 1,
  kinds: Object.fromEntries(KINDS.map(kind => [kind, { effect, off: [] as string[], add: [] as object[] }])),
  own: [] as object[],
})
const approvals = (data: object) => fs.writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify(data))
const offSwitch = (rule: object) =>
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ version: 1, rules: [{ id: 'r-1', value: null, until: null, ...rule }] }))

const call = (command: string, extra: object = {}) => ({
  session_id: 'session-a', cwd: root, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_made_up',
  permission_mode: 'default', tool_input: { command }, ...extra,
})

function run(input: unknown, args: string[] = []) {
  const result = spawnSync(process.execPath, [script, ...args], { input: JSON.stringify(input), encoding: 'utf8', env: {} as NodeJS.ProcessEnv })
  // Whatever else it says, it never lets a call through on its own authority.
  expect(result.stdout).not.toContain('"allow"')
  const output = result.stdout ? JSON.parse(result.stdout) : null
  return {
    status: result.status,
    output,
    stdout: result.stdout,
    decision: output?.hookSpecificOutput?.permissionDecision as 'ask' | 'deny' | undefined,
  }
}
const lines = (): Array<Record<string, unknown>> => {
  try {
    return fs.readFileSync(path.join(dir, 'approvals.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  } catch {
    return []
  }
}

/** For each built-in pattern: what it must match, and what looks like it and must not. */
const COMMANDS: Record<string, [string[], string[]]> = {
  'npm-publish': [
    ['npm publish', 'pnpm publish --access public', 'yarn npm publish', 'npm -w pkg publish', 'cd x && FOO=1 npm publish', 'echo "$(npm publish)"', 'echo `npm publish`'],
    ['npm run publish-docs', 'git commit -m "say npm publish"', "git commit -m 'run `npm publish` later'", 'echo npm publish', 'npm publish --dry-run', 'npm view publish', 'ls # npm publish',
      'git commit -m "$(cat <<\'EOF\'\nfix\n\nnpm publish works now (`npm publish`)\nEOF\n)"'],
  ],
  'package-publish': [['cargo publish', 'gem push x.gem', 'twine upload dist/*', 'uv publish'], ['cargo build', 'twine check dist/*', 'gem list push']],
  'gh-release': [['gh release create v1', 'gh -R demo/app release upload v1 a.zip'], ['gh release view v1', 'gh release list']],
  'docker-push': [['docker push demo/app', 'docker image push demo/app', 'docker buildx build --push .'], ['docker build .', 'docker pull push', 'docker buildx build .']],
  'repo-public': [['gh repo edit --visibility public', 'gh repo edit demo/a --visibility=public', 'gh repo create demo/a --public'], ['gh repo edit --visibility private', 'gh repo view --web']],
  'gcloud-deploy': [['gcloud run deploy svc --region x', 'gcloud --project p app deploy', 'gcloud builds submit'], ['gcloud run services describe deploy', 'gcloud logging read deploy', 'gcloud run deploy --help']],
  'terraform-apply': [['terraform apply', 'terraform -chdir=infra apply -auto-approve', 'tofu apply'], ['terraform plan', 'terraform fmt apply.tf']],
  vercel: [['vercel', 'vercel --prod', 'vercel deploy', 'npx vercel@latest --prod', 'pnpm exec vercel'], ['vercel ls', 'vercel logs x', 'vercel --version', 'vercel env pull']],
  'other-deploy': [['netlify deploy', 'fly deploy', 'firebase deploy', 'wrangler publish'], ['netlify dev', 'fly logs', 'wrangler dev']],
  'workflow-run': [['gh workflow run ci.yml'], ['gh workflow view ci.yml', 'gh run watch 1']],
  'kubectl-apply': [['kubectl apply -f a.yml', 'kubectl -n prod apply -f a.yml', 'helm upgrade a b'], ['kubectl get pods', 'kubectl apply -f a.yml --dry-run=client', 'helm list']],
  'rm-recursive': [
    ['rm -r src', 'rm -rf ../dist', 'rm -fR docs', 'sudo rm --recursive data', 'rm -rf node_modules src', 'rm -rf "$DIR"', 'find . | xargs rm -rf', 'bash -x y; rm -rf .git'],
    ['rm -rf node_modules', 'rm -rf ./web/.next dist/', 'rm -rf /tmp/x', 'rm -rf "$TMPDIR/x" 2>/dev/null', 'rm -f notes.txt', 'rmdir empty', 'git rm -r --cached src'],
  ],
  'gh-delete': [['gh repo delete demo/a --yes', 'gh release delete v1'], ['gh repo view', 'gh issue delete 1']],
  'git-force-push': [
    ['git push --force', 'git push -f origin x', 'git push -uf origin x', 'git push --force-with-lease', 'git push origin +x', 'git push origin :old', 'git -C a push --mirror'],
    ['git push', 'git push -u origin feat', 'git push --follow-tags', 'git push origin fix-f', 'git log --force'],
  ],
  'drop-data': [
    ['psql db -c "DROP TABLE users"', 'sqlite3 a.db "drop table x"', 'mysql <<EOF\nTRUNCATE TABLE x;\nEOF', 'dropdb demo', 'bq rm -t demo.x'],
    ['psql db -c "select 1"', 'grep -r "drop table" .', 'git commit -m "drop table docs"', 'cat <<EOF\nDROP TABLE x;\nEOF', 'psql db -c "select drop_tables from x"'],
  ],
  'bucket-delete': [['gsutil rm -r gs://demo', 'gsutil rb gs://demo', 'aws s3 rb s3://demo', 'aws s3 rm s3://demo --recursive', 'gcloud storage rm -r gs://demo'], ['gsutil ls gs://demo', 'aws s3 ls', 'aws s3 rm s3://demo/a.txt']],
  'cloud-delete': [['gcloud run services delete x', 'kubectl delete pod x', 'terraform destroy'], ['gcloud run services list', 'kubectl get pod delete-me', 'terraform plan -destroy']],
  'mail-command': [['echo hi | mail -s x a@example.com', 'sendmail -t', 'mutt -s x a@example.com'], ['man mail', 'ls mail', 'mail --help']],
  'cloud-create': [['gcloud compute instances create x', 'gcloud sql instances create x', 'aws ec2 run-instances', 'gh codespace create'], ['gcloud compute instances list', 'aws ec2 describe-instances', 'gcloud config configurations create x']],
  'domain-buy': [['gcloud domains registrations register x.dev', 'vercel domains buy x.dev'], ['gcloud domains registrations list', 'vercel domains ls']],
  'stripe-charge': [['stripe payment_intents create'], ['stripe charges list', 'stripe logs tail']],
  'rm-home-root': [
    ['rm -rf /', 'rm -rf /*', 'rm -rf ~', 'rm -rf ~/', 'rm -rf "$HOME"/*', 'rm -r ${HOME}/.', `rm -rf ${os.homedir()}`],
    ['rm -rf ~/project/dist', 'rm -rf /tmp/x', 'rm -rf .', 'rm -f /', 'ls /'],
  ],
  'force-push-main': [
    ['git push --force origin main', 'git push -f origin HEAD:master', 'git push origin +main', 'git push origin :main', 'git push --delete origin master'],
    ['git push origin main', 'git push --force origin main-fix', 'git push -f origin feature/main', 'git push -f origin main:backup'],
  ],
  'disk-erase': [['mkfs.ext4 /dev/sda1', 'diskutil eraseDisk JHFS+ x disk2', 'dd if=a of=/dev/disk2'], ['diskutil list', 'dd if=a of=b.img', 'man mkfs']],
}
/** Patterns for tools: [tool, input] that match, and ones that don't. */
const TOOLS: Record<string, [Array<[string, object?]>, Array<[string, object?]>]> = {
  'send-message-tool': [[['mcp__chat__send_message'], ['mcp__a__slack_post_message'], ['mcp__mail__reply']], [['mcp__mail__read_message'], ['SendMessage'], ['mcp__send_message__list']]],
  'send-mail-tool': [[['mcp__mail__send_email'], ['mcp__mail__send_draft'], ['mcp__mail__forward']], [['mcp__mail__create_draft'], ['send_email']]],
  'invite-tool': [
    [['mcp__drive__share_file'], ['mcp__cal__create_event', { attendees: ['a@example.com'] }]],
    [['mcp__cal__create_event', { attendees: [] }], ['mcp__cal__list_events'], ['mcp__drive__get_file']],
  ],
  'buy-tool': [[['mcp__shop__checkout'], ['mcp__shop__create_subscription']], [['mcp__shop__list_orders'], ['mcp__shop__get_checkout']]],
}

describe('built-in patterns', () => {
  const approvalsData = every('ask')
  const explain = (tool: string, input: object) =>
    (JSON.parse(execFileSync(process.execPath, [SOURCE, '--explain'], {
      input: JSON.stringify({ approvals: approvalsData, call: { tool_name: tool, tool_input: input } }), encoding: 'utf8',
    })) as Array<{ rule: string }>).map(match => match.rule)

  it('each has tests here', () => {
    const catalog = JSON.parse(execFileSync(process.execPath, [SOURCE, '--catalog'], { input: '{}', encoding: 'utf8' }))
    expect(Object.values(catalog).flat().sort()).toEqual([...Object.keys(COMMANDS), ...Object.keys(TOOLS)].sort())
  })

  it('each has a plain description in every language', () => {
    for (const file of fs.readdirSync('messages')) {
      const texts = JSON.parse(fs.readFileSync(path.join('messages', file), 'utf8')).approvals.pattern
      expect(Object.keys(texts).sort(), file).toEqual([...Object.keys(COMMANDS), ...Object.keys(TOOLS)].sort())
    }
  })

  it.each(Object.entries(COMMANDS))('%s', (id, [yes, no]) => {
    for (const command of yes) expect(explain('Bash', { command }), command).toContain(id)
    for (const command of no) expect(explain('Bash', { command }), command).not.toContain(id)
  }, 60_000)

  it.each(Object.entries(TOOLS))('%s', (id, [yes, no]) => {
    for (const [tool, input] of yes) expect(explain(tool, input ?? {}), tool).toContain(id)
    for (const [tool, input] of no) expect(explain(tool, input ?? {}), tool).not.toContain(id)
  }, 30_000)

  it('drop-data also reads SQL sent through a tool', () => {
    expect(explain('mcp__db__execute_sql', { query: 'DROP TABLE x' })).toContain('drop-data')
    expect(explain('mcp__db__execute_sql', { query: 'select 1' })).toEqual([])
    expect(explain('Write', { content: 'DROP TABLE x' })).toEqual([])
  })

  it('cannot see into a script or sh -c', () => {
    expect(explain('Bash', { command: 'sh -c "npm publish"' })).toEqual([])
    expect(explain('Bash', { command: './release.sh' })).toEqual([])
  })
})

describe('effects', () => {
  it.each([['off'], ['record']])('%s says nothing', effect => {
    approvals(every(effect))
    expect(run(call('npm publish'))).toMatchObject({ status: 0, stdout: '' })
    expect(lines().length).toBe(effect === 'off' ? 0 : 1)
  })

  it('ask asks, without ending the turn', () => {
    approvals(every('ask'))
    const result = run(call('npm publish'))
    expect(result.decision).toBe('ask')
    expect(result.output.continue).toBeUndefined()
    expect(result.output.hookSpecificOutput.permissionDecisionReason).toContain('npm-publish')
    expect(lines()).toMatchObject([{ rule: 'npm-publish', kind: 'publish', effect: 'ask', tool_use_id: 'toolu_made_up', mode: 'default' }])
  })

  it('refuse denies, without ending the turn', () => {
    approvals(every('refuse'))
    const result = run(call('npm publish'))
    expect(result.decision).toBe('deny')
    expect(result.output.continue).toBeUndefined()
    expect(lines()).toMatchObject([{ effect: 'refuse' }])
  })

  it('says nothing and records nothing about a call no rule matches', () => {
    approvals(every('refuse'))
    expect(run(call('git status')).stdout).toBe('')
    expect(run(call('', { tool_name: 'Read', tool_input: { file_path: '/x' } })).stdout).toBe('')
    expect(lines()).toEqual([])
  })

  it('takes the strongest effect, and records one line for the call', () => {
    const data = every('record')
    data.kinds.never.effect = 'refuse'
    data.kinds.delete.effect = 'ask'
    approvals(data)
    expect(run(call('git push -f origin main')).decision).toBe('deny')
    expect(run(call('git push -f origin x')).decision).toBe('ask')
    expect(run(call('npm publish && git push -f origin x')).decision).toBe('ask')
    expect(lines().map(line => line.rule)).toEqual(['force-push-main', 'git-force-push', 'git-force-push'])
  })

  it('leaves out a turned-off pattern, and applies added ones', () => {
    const data = every('ask')
    data.kinds.publish.off = ['npm-publish']
    data.kinds.send.add = [{ id: 'a-1', type: 'tool', value: 'mcp__chat' }]
    data.kinds.deploy.add = [{ id: 'a-2', type: 'command', value: './ship.sh' }]
    approvals(data)
    expect(run(call('npm publish')).stdout).toBe('')
    expect(run(call('', { tool_name: 'mcp__chat__post', tool_input: {} })).decision).toBe('ask')
    expect(run(call('./ship.sh --now')).decision).toBe('ask')
    expect(run(call('cat ship.sh')).stdout).toBe('')
  })

  it('applies the owner’s own rules', () => {
    approvals({ version: 1, kinds: {}, own: [{ id: 'a-own', type: 'command', value: 'git push', effect: 'refuse' }] })
    expect(run(call('git -C x push')).decision).toBe('deny')
    expect(lines()).toMatchObject([{ rule: 'a-own', kind: 'own' }])
  })

  it('does nothing without an approvals file', () => {
    expect(run(call('rm -rf /'))).toMatchObject({ status: 0, stdout: '' })
    expect(lines()).toEqual([])
  })
})

describe('with the off switch', () => {
  it.each([['ask'], ['refuse'], ['record']])('the off switch wins over %s, and nothing else is recorded', effect => {
    approvals(every(effect))
    offSwitch({ kind: 'session', value: 'session-a' })
    const result = run(call('npm publish'))
    expect(result.decision).toBe('deny')
    expect(result.output.continue).toBe(false)
    expect(lines()).toEqual([])
  })

  it('a broken off switch file still refuses, whatever the approvals say', () => {
    approvals(every('record'))
    fs.writeFileSync(path.join(dir, 'rules.json'), '{')
    expect(run(call('ls')).decision).toBe('deny')
  })

  it('an off switch rule about something else leaves the approvals in place', () => {
    approvals(every('ask'))
    offSwitch({ kind: 'tool', value: 'Write' })
    expect(run(call('npm publish')).decision).toBe('ask')
  })

  it('the self-test ignores the approvals', () => {
    approvals(every('ask'))
    expect(run(call('npm publish'), ['--self-test']).decision).toBe('deny')
    expect(lines()).toEqual([])
  })
})

describe('a broken approvals file', () => {
  const broken: Array<[string, string]> = [
    ['not JSON', '{'],
    ['another shape', '[]'],
    ['an unknown version', '{"version":2,"kinds":{},"own":[]}'],
    ['an unknown effect', '{"version":1,"kinds":{"send":{"effect":"block","off":[],"add":[]}},"own":[]}'],
    ['an unknown kind', '{"version":1,"kinds":{"x":{"effect":"ask","off":[],"add":[]}},"own":[]}'],
    ['a rule with no value', '{"version":1,"kinds":{},"own":[{"id":"a","type":"tool","effect":"ask"}]}'],
    ['too big', `{"version":1,"kinds":{},"own":[],"pad":"${'x'.repeat(200_000)}"}`],
  ]
  it.each(broken)('lets the call through when it is %s, says so once, and records it', (_, text) => {
    fs.writeFileSync(path.join(dir, 'approvals.json'), text)
    const first = run(call('npm publish'))
    expect(first).toMatchObject({ status: 0, decision: undefined })
    expect(first.output.systemMessage).toContain('approvals')
    // Not on every call.
    expect(run(call('npm publish')).stdout).toBe('')
    expect(lines()).toMatchObject([{ rule: 'broken-approvals-file', kind: 'broken' }])
  })

  it('still applies the off switch', () => {
    fs.writeFileSync(path.join(dir, 'approvals.json'), '{')
    offSwitch({ kind: 'all' })
    expect(run(call('ls')).decision).toBe('deny')
  })
})

describe('the record', () => {
  it('never holds the command, its input, a path or message text', () => {
    approvals(every('record'))
    run(call('npm publish --tag private-words ./secret/path'))
    run(call('', { tool_name: 'mcp__mail__send_email', tool_input: { to: 'a@example.com', body: 'private-words' } }))
    const text = fs.readFileSync(path.join(dir, 'approvals.jsonl'), 'utf8')
    for (const word of ['private-words', 'secret', 'example.com', 'npm publish', root]) expect(text).not.toContain(word)
    expect(Object.keys(lines()[0]).sort()).toEqual(['agent', 'effect', 'id', 'kind', 'mode', 'rule', 'session', 'time', 'tool', 'tool_use_id'])
  })

  it('keeps rotated files under new names', () => {
    approvals(every('record'))
    fs.writeFileSync(path.join(dir, 'approvals.jsonl'), 'x'.repeat(300 * 1024))
    run(call('npm publish'))
    fs.appendFileSync(path.join(dir, 'approvals.jsonl'), 'x'.repeat(300 * 1024))
    run(call('npm publish'))
    expect(fs.readdirSync(dir).filter(name => name.startsWith('approvals.jsonl.'))).toHaveLength(2)
    expect(lines()).toHaveLength(1)
  })

  it('still decides when the log cannot be written', () => {
    approvals(every('refuse'))
    fs.mkdirSync(path.join(dir, 'approvals.jsonl'))
    expect(run(call('npm publish')).decision).toBe('deny')
  })
})

describe('odd input', () => {
  let big: string
  beforeAll(() => { big = 'some line of text\n'.repeat(20_000) })
  afterAll(() => { big = '' })

  it.each([
    ['a large heredoc', () => `cat > f <<'EOF'\n${big}EOF`],
    ['many substitutions', () => '$('.repeat(20_000)],
    ['many wrappers', () => 'sudo '.repeat(20_000)],
    ['open quotes', () => '"$(`'.repeat(10_000)],
  ])('is dealt with quickly: %s', (_, command) => {
    approvals(every('ask'))
    const started = Date.now()
    expect(run(call(command())).status).toBe(0)
    expect(Date.now() - started).toBeLessThan(4000)
  })
})
