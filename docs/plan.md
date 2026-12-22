# Plan for this fork

Goal: a tool that runs Claude Code agents on several computers, controls what they may do, and checks what they say they did.

The original project is a broad dashboard for agents. This fork goes deep on one question it doesn't answer: **the agent says it's done. Is it?**

What works today is in [status.md](status.md). The deployment design is in [deployment-design.md](deployment-design.md).

## Who made what

| Part | By |
|---|---|
| The app: dashboard, task board, schedules, agents, sign-in and roles, webhooks, alerts, security scan, API, command line | [Builderz Labs](https://github.com/builderz-labs/mission-control), MIT license |
| Agent tree of sessions and sub-agents | Joe Flack |
| Claude Code cost: counting, prices, sub-agents, cost page | Joe Flack |
| Cost per skill, and the collector on each computer | Joe Flack, from his [skill-costs](https://github.com/joeflack4/skill-costs) project (MIT license) |
| Everything else in the steps below | Joe Flack, as each one is finished |

## Steps

Each step says what Joe can claim once it's finished and in use, not before.

### 0. Base (in progress)

Latest security fixes, the agent tree, correct cost, and a cost page that shows Claude Code.

- **Claim:** "Extended an open-source agent dashboard with a live tree of Claude Code sessions and sub-agents, and fixed its cost accounting: repeated records, forked sessions, sub-agents and cache prices."
- **Skills:** observability, cost control

### 1. Proof that the work was done

Claims an agent makes are checked against the real thing, without asking a model.

- **Done.** Find claims in a session: a pull request opened or merged, issues opened or closed, commits pushed, checks passed, a page deployed, a file written.
- **Done.** Check each one at its source: GitHub, the web address, the disk.
- **Done.** Give each a result: **confirmed**, **contradicted**, or **couldn't check**. Never count "couldn't check" as success.
- **Done.** Main number: how many claims were made, and how many were confirmed.
- Not done: cost per confirmed result.
- Not done: tasks on the board can carry their own checks. A task isn't done until they pass. The AI reviewer's opinion is shown separately.
- Not done: evaluation scores show "no data" when there is none, or go away.

**Limits:** it finds only the kinds of claims it knows. The first version covers GitHub and git.

- **Claim:** "Built outcome verification for coding agents: compares what the agent said it finished with what GitHub, git and the live site show."
- **Skills:** evaluation, task completion, outcome checks

### 2. Cost per skill

What each Claude Code skill costs. This moves here from [skill-costs](https://github.com/joeflack4/skill-costs), Joe's own project, which already does it. Its rules and tests are the starting point.

- **Done. First, on one computer:** a view on the cost page with the total, a split by skill, and cost per day. It uses the same counting as the rest of the page, so the totals agree.
- **Done. Which skill a response belongs to:** the label Claude Code records, or else the skill a sub-agent loaded, or else the skill that started the sub-agent. The rest is "No skill".
- **Done. Scheduled runs:** the whole run counts toward the skill it exists to run, with a switch to count only the skill's own responses.
- **Done. Renamed skills:** two names can be joined, for past use too.
- **Done. Prices with dates:** when a price changes, older use keeps its old price.
- **Not done. Then, across computers:** comes with step 4. Each response counts once, even when two computers report it, and each skill can be split by computer.

**Limits:** the response in which Claude decides to use a skill counts as "No skill", except in scheduled runs. A skill used late in a long conversation looks dearer, because each response re-reads the conversation.

- **Claim:** "Built cost tracking for each agent skill, combined across computers without double counting."
- **Skills:** cost control, observability

### 3. Control for Claude Code

One small Claude Code hook runs before every tool call, sub-agents included, and reads a rules file on that computer.

- **Off switch:** for one session, one project, one tool, or everything. The next tool call is refused.
- **Limits:** cost, tool calls and running time per session. Warn first, then stop.
- **Approval by risk:** most calls pass without a prompt. Risky ones ask (publish, deploy, delete, send, spend). A few are always refused. The aim is few prompts, so people read them.
- **Record:** every refusal and approval, with the rule and the reason.

**Limits:** a hook can refuse the next action. It can't interrupt one already running or stop the model mid-answer. Hooks let the call through when they fail, unless set to block, so the rules file stays on the computer and works when the app is down. An agent that can edit its own settings could remove the hook, so the app reports any computer where it's missing. Claude Code's documentation doesn't say whether a hook's refusal holds when permission prompts are bypassed. Test that first.

- **Claim:** "Built an off switch, spending limits and risk-based approvals for Claude Code agents, enforced outside the model, with a record of each decision."
- **Skills:** permissions, human approval, audit trail, guardrails

### 4. Several computers

A small collector on each computer sends numbers and names to one hub. This is the design in [deployment-design.md](deployment-design.md), and it's needed before deploying.

- **Claim:** "Runs across several computers, with one view of every agent."
- **Skills:** fleet operations, distributed systems

### 5. Private deployment

Only Joe can open it. It needs a security review first. Dispatch, the web terminal and anything else that can run commands are off in the deployed copy.

- **Claim:** "Deployed privately, with a written threat review, limited keys per computer and tested backups."
- **Skills:** deployment, security

### 6. Tests from failures

- Turn a contradicted claim into a test case with one click: the starting files, the request and the checks.
- Run the cases against two versions of the setup (model, instructions, skills) and compare results and cost.
- Block a change that makes results worse.

**Limits:** each run costs money, so sets stay small. A few cases can't prove a small difference.

- **Claim:** "Built regression tests for agents from real failures, and used them to decide model and prompt changes."
- **Skills:** evaluation, safe release, learning from failures

## Why this order

Proof comes first because it's the clearest gap in this project and in similar tools, and because steps 3 and 6 use its results. Cost per skill is second because the feature is moving here from skill-costs, where most of it is already worked out. Control is third because it works on one computer. Tests come last because they need real failures to start from.

## Left out

- Trace charts and OpenTelemetry: other tools do this well.
- Automatic choice of model: weak evidence that it helps.
- OpenClaw features: they stay as they are.

## Keeping up with the original

- Merge each release of the original within a week, and security releases first.
- Keep new code in its own files, so merges stay small.
- Keep the MIT license and Builderz Labs' copyright notice, and credit them in the README.
