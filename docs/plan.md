# Plan for this fork

Goal: a tool that runs Claude Code agents on several computers, controls what they may do, and checks what they say they did.

The original project is a broad dashboard for agents. This fork goes deep on one question it doesn't answer: **the agent says it's done. Is it?**

The decisions behind it are in [agent-ops.md](agent-ops.md). What works today is in [status.md](status.md). The deployment design is in [deployment-design.md](deployment-design.md).

## Who made what

| Part | By |
|---|---|
| The app: dashboard, task board, schedules, agents, sign-in and roles, webhooks, alerts, security scan, API, command line | [Builderz Labs](https://github.com/builderz-labs/mission-control), MIT license |
| Agent tree of sessions and sub-agents | Joe Flack |
| Claude Code cost: counting, prices, sub-agents, cost page | Joe Flack |
| Cost per skill | Joe Flack, from his [skill-costs](https://github.com/joeflack4/skill-costs) project (MIT license) |
| Everything else in the steps below | Joe Flack, as each one is finished |

## Steps

### 0. Base (in progress)

Latest security fixes, the agent tree, correct cost, and a cost page that shows Claude Code.

### 1. Proof that the work was done

Claims an agent makes are checked against the real thing, without asking a model.

- **Done.** Find claims in a session: a pull request opened or merged, issues opened or closed, commits pushed, checks passed, a page deployed, a file written.
- **Done.** Check each one at its source: GitHub, the web address, the disk.
- **Done.** Give each a result: **confirmed**, **contradicted**, or **couldn't check**. Never count "couldn't check" as success.
- **Done.** Main number: how many claims were made, and how many were confirmed.
- Not done: cost per confirmed result.
- **Done.** Tasks on the board can carry their own checks: a pull request is merged, an issue is closed, a pull request's checks passed, a web page loads, or a file exists. A task with checks isn't done until all are confirmed, however it is moved. The AI reviewer's opinion is shown separately.
- Not done: evaluation scores show "no data" when there is none, or go away.

**Limits:** it finds only the kinds of claims it knows. The first version covers GitHub, web pages and files.

### 2. Cost per skill

What each Claude Code skill costs. This moves here from [skill-costs](https://github.com/joeflack4/skill-costs), Joe's own project, which already does it. Its rules and tests are the starting point.

- **Done. First, on one computer:** a view on the cost page with the total, a split by skill, and cost per day. It uses the same counting as the rest of the page, so the totals agree.
- **Done. Which skill a response belongs to:** the label Claude Code records, or else the skill a sub-agent loaded, or else the skill that started the sub-agent. The rest is "No skill".
- **Done. Scheduled runs:** the whole run counts toward the skill it exists to run, with a switch to count only the skill's own responses.
- **Done. Renamed skills:** two names can be joined, for past use too.
- **Done. Prices with dates:** when a price changes, older use keeps its old price.
- **Not done. Then, across computers:** comes with step 4. Each response counts once, even when two computers report it, and each skill can be split by computer.

**Limits:** the response in which Claude decides to use a skill counts as "No skill", except in scheduled runs. A skill used late in a long conversation looks dearer, because each response re-reads the conversation.

### 3. Control for Claude Code

One small Claude Code hook runs before every tool call, sub-agents included, and reads a rules file on that computer.

- **Done. Off switch:** for one session, one project, one tool or command, or everything. The next tool call is refused. Installed on Joe's Mac.
- **Done. Approval by risk:** rules by kind of action (publish, deploy, delete, send, spend, and a short "never" list), plus your own. Each is Off, Only record, Ask or Refuse, set on the Approval rules page. Everything starts as Off. The same hook reads them after the off switch, and it only ever adds a question or a refusal. The aim is few prompts, so people read them: start with Only record and look at the numbers. **The installed hook has to be updated once,** with the button on the Off switch page.
- **Done. Record:** every refusal and every matched call, with the rule. Whether the person said yes is read from the session's transcript. Only a one-time yes counts: an answer that saves a rule leaves the same trace as the rule working by itself, so it shows as not known, like anything else that can't be told. A record never holds a command, its input, a path or message text.

**Limits:** a hook can refuse the next action. It can't interrupt one already running or stop the model mid-answer. Hooks let the call through when they fail, unless set to block, so the rules file stays on the computer and works when the app is down. A refusal holds [even when permission prompts are bypassed](https://code.claude.com/docs/en/hooks-guide). An agent that can edit its own settings could remove the hook, so the app shows when it's missing. Cloud sessions don't read this computer's settings, so neither the switch nor the approvals reach them. Claude Code can also be started without hooks, and a project's settings can turn them off.

**More limits of approvals:**

- **It isn't a wall.** Command rules read the words of a command, so a script, `sh -c`, `eval`, a pipe into a shell, an alias, a variable or another program gets past them. A heredoc or here-string fed to `sh`, `bash` or `zsh` with no script name and no `-c` is read. Tools are matched by name. A force push that names no branch isn't counted as one to main. Messages between Claude sessions don't count as sending.
- **`rm -r` isn't asked about** for temporary folders and build folders such as `node_modules` or `dist`. A build folder's name doesn't count for the project itself, nor, outside the project, directly in the home folder or one level below it. Elsewhere it does, whatever is really in there. `find -delete` isn't seen. Only a plain `cd` is followed. After one in brackets, a substitution, a fed shell or next to `&`, `|` or `||`, and after `popd`, the session's folder counts too, so it may ask when it needn't.
- **A question stops the agent** until someone answers. In `claude -p`, also with auto mode, Claude Code refuses the call instead and tells Claude why (tried on 2.1.341). In auto mode in a terminal, its [docs](https://code.claude.com/docs/en/hooks) say the question is shown. In bypass mode they don't say, and it wasn't tried.
- **A broken approvals file lets calls through,** as if there were no rules. The hook logs it and warns at most every ten minutes, and the page shows it in red. The off switch is the strict part: a broken rules file there refuses every call. Approvals only add care, and a typo in them shouldn't stop every session on the computer.

### 4. Web version

A small web app shows what the Mac's dashboard last sent, also on a phone. It runs on Cloud Run with a Neon database, behind a sign-in for Joe only. It can only receive and show, so nothing can be started or changed on the Mac from there. The design is in [deployment-design.md](deployment-design.md).

- **Done.** The local dashboard can send updates.
- **Done.** The web app, a security review, and putting it online. One computer sends to it every 15 minutes.
- **Not done.** A backup, and room for years of history ([#63](https://github.com/joeflack4/mission-control-center/issues/63)).

### 5. Several computers

On hold. Other computers can send to the same web app, each local dashboard can show the others, and requests such as "stop" can pass between them.

### 6. Tests from failures

- Turn a contradicted claim into a test case with one click: the starting files, the request and the checks.
- Run the cases against two versions of the setup (model, instructions, skills) and compare results and cost.
- Block a change that makes results worse.

**Limits:** each run costs money, so sets stay small. A few cases can't prove a small difference.

### 7. Platforms and spending limits

For agents outside Claude Code, such as open models from other services.

- **Platforms:** group agents and costs by where they run and how they're billed ([#53](https://github.com/joeflack4/mission-control-center/issues/53)).
- **Real costs:** read usage from those services, and keep billed amounts apart from estimates ([#54](https://github.com/joeflack4/mission-control-center/issues/54)).
- **Limits:** a monthly limit for each platform. Claude Code runs on a subscription, so it gets cost reports and no limit ([#55](https://github.com/joeflack4/mission-control-center/issues/55)).

## Why this order

Proof comes first because it's the clearest gap in this project and in similar tools, and because steps 3 and 6 use its results. Cost per skill is second because the feature is moving here from skill-costs, where most of it is already worked out. Control is third because it works on one computer. Tests come last because they need real failures to start from.

## Left out

- Trace charts and OpenTelemetry: other tools do this well.
- Automatic choice of model: weak evidence that it helps.
- OpenClaw features: they stay as they are.

## Keeping up with the original

- Merge each release of the original within a week, and security releases first.
- Every Monday, a [workflow](../.github/workflows/upstream-check.yml) looks for releases and security advisories that this fork doesn't have. It opens an issue only when there are.
- Keep new code in its own files, so merges stay small.
- Keep the MIT license and Builderz Labs' copyright notice, and credit them in the README.
