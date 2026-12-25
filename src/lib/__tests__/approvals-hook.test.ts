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
    return fs.readFileSync(path.join(dir, 'approvals.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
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
  'mail-command': [['echo hi | mail -s x a@example.com', 'sendmail -t', 'mutt -s x a@example.com'], ['man mail', 'ls mail', 'mutt --help']],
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

describe('false alarms', () => {
  const explain = (command: string, cwd?: string) =>
    (JSON.parse(execFileSync(process.execPath, [SOURCE, '--explain'], {
      input: JSON.stringify({ approvals: every('ask'), call: { tool_name: 'Bash', tool_input: { command }, cwd } }), encoding: 'utf8',
    })) as Array<{ rule: string }>).map(match => match.rule)

  it.each([
    'kubectl rollout status deploy/x', 'kubectl rollout history deploy/x', 'npm publish -h', 'gh release create -h', 'terraform apply -help',
    'kubectl apply -h', 'gcloud run deploy -h', 'docker push -h', 'vercel -h', 'cargo publish -n',
  ])('says nothing about %j', command => {
    expect(explain(command)).toEqual([])
  })

  it('still counts `-h` where it names a host or a home page, and the other rollouts', () => {
    expect(explain('psql -h db.example -c "drop table x"')).toContain('drop-data')
    expect(explain('gh repo create demo/a --public -h https://example.com')).toContain('repo-public')
    expect(explain('kubectl rollout restart deploy/x')).toContain('kubectl-apply')
    expect(explain('kubectl rollout undo deploy/x')).toContain('kubectl-apply')
  })

  it.each(['.venv', 'venv', 'test-results', 'playwright-report'])('%s is a build folder', folder => {
    expect(explain(`rm -rf ${folder}`)).toEqual([])
    expect(explain(`rm -rf web/${folder}`, '/work/app')).toEqual([])
  })

  it('counts a bare * as the home or root folder only in that folder', () => {
    for (const command of ['rm -rf *', 'rm -rf ./*', 'cd build && rm -rf *', 'cd ~ && cd projects/x && rm -rf *', 'cd "$SOMEWHERE" && rm -rf *']) {
      expect(explain(command), command).toContain('rm-recursive')
      expect(explain(command), command).not.toContain('rm-home-root')
    }
    for (const command of ['cd && rm -rf *', 'cd ~ && rm -rf *', 'cd "$HOME"; rm -rf ./*', 'cd / && ls && rm -rf *', `cd ${os.homedir()} && rm -rf *`, 'cd ~/a && cd .. && rm -rf *']) {
      expect(explain(command), command).toContain('rm-home-root')
    }
    // A session that is already there counts too.
    expect(explain('rm -rf *', os.homedir())).toContain('rm-home-root')
  })

  it('does not take a build folder’s name for the project itself, or for one just below home', () => {
    const home = os.homedir()
    const app = `${home}/projects/app`
    const asks = (command: string, cwd?: string) => explain(command, cwd).includes('rm-recursive')
    expect(asks('rm -rf ~/projects/build', app)).toBe(true)
    expect(asks('rm -rf ~/build', app)).toBe(true)
    expect(asks(`rm -rf ${home}/projects/build`)).toBe(true)
    expect(asks('rm -rf ~/projects/app/build', app)).toBe(false)
    expect(asks('rm -rf ~/projects/app/build', `${home}/elsewhere/deep`)).toBe(false)
    expect(asks('rm -rf build', app)).toBe(false)
    expect(asks('rm -rf dist', `${home}/app`)).toBe(false)
    // The project is called build.
    expect(asks(`rm -rf ${home}/projects/x/build`, `${home}/projects/x/build`)).toBe(true)
    expect(asks('rm -rf ../build', `${home}/projects/x/build`)).toBe(true)
    expect(asks('rm -rf /work/build', '/work/build/sub')).toBe(true)
    expect(asks('cd ~ && rm -rf build', app)).toBe(true)
  })

  it('leaves messages between Claude sessions out of Send', () => {
    approvals(every('ask'))
    for (const tool of ['mcp__ccd_session_mgmt__send_message', 'mcp__ccd_session__send_message']) {
      expect(run(call('', { tool_name: tool, tool_input: {} })).stdout, tool).toBe('')
    }
    expect(run(call('', { tool_name: 'mcp__chat__send_message', tool_input: {} })).decision).toBe('ask')
  })
})

describe('cheap misses', () => {
  const data = every('ask')
  const explain = (command: string) =>
    (JSON.parse(execFileSync(process.execPath, [SOURCE, '--explain'], {
      input: JSON.stringify({ approvals: data, call: { tool_name: 'Bash', tool_input: { command } } }), encoding: 'utf8',
    })) as Array<{ rule: string }>).map(match => match.rule)

  it.each([
    ['npm-publish', "bash <<EOF\nnpm publish\nEOF"],
    ['npm-publish', "sh <<'EOF'\nnpm publish\nEOF"],
    ['npm-publish', 'sudo zsh -s <<EOF\nnpm publish\nEOF'],
    ['npm-publish', 'bash <<< "npm publish"'],
    ['npm-publish', "sh <<<'cd x && npm publish'"],
    ['npm-publish', 'bash <<A\nbash <<B\nnpm publish\nB\nA'],
    ['vercel', 'vercel --token x deploy'],
    ['other-deploy', 'fly -a app deploy'],
    ['other-deploy', 'firebase --project p deploy'],
    ['kubectl-apply', 'helm -n prod upgrade a b'],
    ['docker-push', 'docker compose -f x.yml push'],
    ['workflow-run', 'gh workflow -R demo/a run ci.yml'],
    ['gh-release', 'gh release -R demo/a create v1'],
    ['gh-delete', 'gh repo -R demo/a delete'],
    ['gcloud-deploy', 'gcloud builds --region x submit'],
    ['docker-push', 'docker build --push .'],
    ['docker-push', 'docker buildx build --push=true .'],
    ['other-deploy', 'npx firebase-tools deploy'],
    ['other-deploy', 'npx netlify-cli deploy'],
    ['vercel', 'vc --prod'],
    ['other-deploy', 'wrangler pages deploy dist'],
    ['package-publish', 'python -m twine upload dist/*'],
    ['package-publish', 'python3.12 -u -m twine upload dist/*'],
    ['gcloud-deploy', 'gcloud run services update svc --image x'],
    ['gcloud-deploy', 'gcloud run services update-traffic svc --to-latest'],
    ['gcloud-deploy', 'gcloud run services replace svc.yaml'],
    ['drop-data', 'psql db -c "TRUNCATE users"'],
    ['npm-publish', 'sudo --user demo npm publish'],
    ['npm-publish', 'timeout --signal KILL 5 npm publish'],
  ])('%s: %j', (rule, command) => {
    expect(explain(command.replaceAll('\\n', '\n'))).toContain(rule)
  })

  it.each([
    'cat <<EOF\nnpm publish\nEOF', 'grep x <<< "npm publish"', 'docker build --push=false .', 'docker compose -f push.yml up',
    'python -m pip install twine', 'gcloud run services describe svc', 'vercel --token deploy ls', 'psql db -c "select truncate(1.5, 0)"',
  ])('not %j', command => {
    expect(explain(command)).toEqual([])
  })
})

describe('the folder a delete runs in', () => {
  const explain = (command: string, cwd = '/work/app') =>
    (JSON.parse(execFileSync(process.execPath, [SOURCE, '--explain'], {
      input: JSON.stringify({ approvals: every('ask'), call: { tool_name: 'Bash', tool_input: { command }, cwd } }), encoding: 'utf8',
    })) as Array<{ rule: string }>).map(match => match.rule)

  it.each([
    'X=$(cd dist && pwd); rm -rf src',
    'echo "`cd dist`"; rm -rf src',
    '(cd /tmp/x && ls); rm -rf src',
    '(cd /tmp/x); rm -rf src',
    '(ls && cd dist); rm -rf src',
    '(cd dist && zip -r ../a.zip .) && rm -rf src',
    '{ cd dist; }; rm -rf src',
    'pushd dist; ls; popd; rm -rf src',
    'cd dist & rm -rf src',
    'cd dist | true; rm -rf src',
    'echo x | cd dist; rm -rf src',
    'cd dist || true; rm -rf src',
    'true || cd dist; rm -rf src',
    'false && cd dist; rm -rf src',
    'if false; then cd dist; fi; rm -rf src',
    'bash <<EOF\ncd dist\nEOF\nrm -rf src',
  ])('looks at the session’s folder too: %j', command => {
    expect(explain(command)).toContain('rm-recursive')
  })

  it.each([
    'cd /tmp/x && rm -rf y',
    'cd /tmp/x; rm -rf y',
    'cd /tmp\ncd x\nrm -rf y',
    'cd /tmp && cd x && rm -rf y',
    'cd /tmp/x >/dev/null 2>&1 && rm -rf y',
    'cd dist && rm -rf assets',
  ])('follows a plain cd: %j', command => {
    expect(explain(command)).not.toContain('rm-recursive')
  })

  it('counts a bare * as home if either folder is', () => {
    expect(explain('(cd ~ && ls); rm -rf *')).toContain('rm-home-root')
    expect(explain('cd ~ & rm -rf *')).toContain('rm-home-root')
    expect(explain('(cd /tmp/x); rm -rf *', os.homedir())).toContain('rm-home-root')
  })

  it('is not kept busy by a long run of cd', () => {
    const started = Date.now()
    explain(`${'cd aaaaaaaaaaaaaaaaaaaa; '.repeat(20_000)}rm -rf src`)
    expect(Date.now() - started).toBeLessThan(4000)
  }, 60_000)

  it.each(['rm -rf src --help', 'rm -rf src --dry-run', 'rm -rf src -h'])('rm is never harmless: %j', command => {
    expect(explain(command)).toContain('rm-recursive')
  })

  it('takes --help and --dry-run only from programs that have them', () => {
    expect(explain('mkfs.ext4 /dev/sda1 --help')).toContain('disk-erase')
    expect(explain('npm publish --help')).toEqual([])
    expect(explain('psql --help -c "drop table x"')).toEqual([])
  })

  it.each([
    'bash <<EOF\nnpm publish\nEOF', 'bash -e -o pipefail <<EOF\nnpm publish\nEOF', 'bash -s one <<EOF\nnpm publish\nEOF',
    'sh 2>&1 <<EOF\nnpm publish\nEOF', 'bash > log <<EOF\nnpm publish\nEOF',
  ])('reads what a shell is fed as commands: %j', command => {
    expect(explain(command)).toContain('npm-publish')
  })

  it.each([
    'bash run.sh <<EOF\nnpm publish\nEOF', "bash -c 'cat' <<EOF\nnpm publish\nEOF", 'sh -ec "cat" <<EOF\nnpm publish\nEOF', 'bash run.sh <<< "npm publish"',
  ])('but not as input for a script: %j', command => {
    expect(explain(command)).toEqual([])
  })

  it.each(['uvx twine upload dist/*', 'uv run twine upload dist/*', 'uv run --with twine twine upload dist/*'])('%j publishes', command => {
    expect(explain(command)).toContain('package-publish')
  })

  it('names the page in its warning', () => {
    fs.writeFileSync(path.join(dir, 'approvals.json'), '{')
    expect(run(call('ls')).output.systemMessage).toContain('Approval rules page')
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

describe('files that are not plain files', () => {
  it('counts an approvals file that is a pipe as broken, without waiting for it', () => {
    execFileSync('mkfifo', [path.join(dir, 'approvals.json')])
    const started = Date.now()
    const result = spawnSync(process.execPath, [script], { input: JSON.stringify(call('npm publish')), encoding: 'utf8', timeout: 4000 })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).systemMessage).toContain('approvals')
    expect(Date.now() - started).toBeLessThan(4000)
  })

  it('does not write its log through a link', () => {
    approvals(every('refuse'))
    const elsewhere = path.join(root, 'elsewhere')
    fs.writeFileSync(elsewhere, 'keep')
    fs.symlinkSync(elsewhere, path.join(dir, 'approvals.jsonl'))
    expect(run(call('npm publish')).decision).toBe('deny')
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('keep')
  })

  it('does not empty what a link in the marker’s place points to', () => {
    fs.writeFileSync(path.join(dir, 'approvals.json'), '{')
    const elsewhere = path.join(root, 'elsewhere')
    fs.writeFileSync(elsewhere, 'keep')
    fs.utimesSync(elsewhere, 0, 0)
    fs.symlinkSync(elsewhere, path.join(dir, 'approvals.broken-logged'))
    fs.lutimesSync(path.join(dir, 'approvals.broken-logged'), 0, 0)
    run(call('ls'))
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('keep')
  })
})

describe('the record', () => {
  it('begins each line with a line break, so that a cut-off one can’t swallow it', () => {
    approvals(every('record'))
    fs.writeFileSync(path.join(dir, 'approvals.jsonl'), '{"id":"cut')
    run(call('npm publish'))
    const written = fs.readFileSync(path.join(dir, 'approvals.jsonl'), 'utf8').split('\n').filter(Boolean)
    expect(written).toHaveLength(2)
    expect(JSON.parse(written[1])).toMatchObject({ rule: 'npm-publish' })
  })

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
    // Quoted, with a line break in it: the old way to take off "@version" took the square of this.
    ['a long run of @', () => `'${'@'.repeat(200_000)}\n'`],
  ])('is dealt with quickly: %s', (_, command) => {
    approvals(every('ask'))
    const started = Date.now()
    expect(run(call(command())).status).toBe(0)
    expect(Date.now() - started).toBeLessThan(4000)
  })
})
