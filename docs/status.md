# What works today

Checked on 2026-12-21 on a Mac, with version 2.4.1 of the original project and real Claude Code sessions. No OpenClaw gateway was installed. The project's own checks passed: lint, types and 1,736 unit tests.

"Works" means it was seen working. "Empty" means the page opens, but nothing in a Claude Code setup fills it.

## Works

| Area | Notes |
|---|---|
| Claims | Finds statements in Claude Code sessions that something is finished (pull requests, issues, commits, checks, pages, files) and, when you ask, checks them against GitHub, the web page or the disk. It misses claims worded in other ways, and a page that loads or a file that exists doesn't prove what's in it |
| Checks on tasks | A task can have up to 10 checks, added in its detail view. It moves to done only when all are confirmed then, also by drag, the API, the AI reviewer or GitHub sync. When the reviewer or GitHub sync is refused, the task stays, gets a comment, and you move it yourself later. Agents can't change checks. A page that loads or a file that exists doesn't prove what's in it, and a task that an agent creates has no checks until you add some. A pull request that is "merged" may have been merged at any time and into any branch, a "closed" issue includes one closed as not planned, and page text must match the page's source. "Checks passed" needs a check run, such as GitHub Actions, and not only commit statuses. Each repeat of a recurring task gets the same checks, so one about a certain pull request stays passed |
| Agent Tasks | Under Agent Tree. For each project: what needs you, its top issues in two sets (yours, and ones agents can do alone), and what agents are doing, each with a page of its own. It changes only when you press Refresh: that reads the agents and issues, then asks Claude to update the list, which took about half a minute and some of the Claude plan in a test. Every refresh is kept. Needs the project-needs skill for Claude Code, which isn't in this repo. The web version shows the last refresh, but can't start one or remember which projects are closed |
| Agent Tree | Shows Claude Code sessions and their sub-agents on this computer, with status, tokens and estimated cost. You can sort sessions into groups of your own: each group folds, and a folded one still shows how many agents need your input. A session that another session started is listed on its own, so move it on its own. The desktop app's sidebar groups aren't read: they are in its private storage, whose shape can change with any update. The web version has no groups |
| Claude Code cost | A view on the Cost Tracker page shows cost by day, model, project and session, at API list prices. Added in [#29](https://github.com/joeflack4/mission-control-center/pull/29) |
| Cost per skill | The same view splits the cost by Claude Code skill, in total and per day, and lets you join renamed skills. This computer only. The response in which Claude decides to use a skill counts as "No skill" except in scheduled runs, and a skill used late in a long conversation looks dearer |
| Session list and chat view | Finds Claude Code and Codex sessions, and shows which are active |
| Sync between copies | A computer's dashboard can send usage, session titles and claim results to one other copy, by hand or every few minutes, and the Computers page there shows each computer. Off until set up. In use from one computer ([#48](https://github.com/joeflack4/mission-control-center/issues/48)) |
| Web version | A small app in [`web/`](../web/README.md) that receives a dashboard's updates and shows them behind a sign-in, on a phone too. Online since 2026-12-22, with one computer sending to it. Not checked on a real phone yet |
| Office | Shows active sessions as a crew |
| System monitor | CPU, memory, disk, processes |
| Task board, agents, webhooks, alert rules | The pages and their API work. They hold only what you or an agent put in them |
| Task dispatch | Starts the `claude` command for assigned tasks. It can limit tools and spending for the runs it starts itself |
| Schedules | Lists the app's own 12 background jobs |
| Security scan | Real checks of the computer and the app's settings |
| Off switch | A Claude Code hook that refuses tool calls for one session, one project, one tool or command, or everything, also when this app is closed. Installed from the Off switch page, only when asked. It refuses the next call but can't interrupt one that is running. Command rules miss scripts and `sh -c`. A project's settings can turn hooks off. Installed on Joe's Mac, where it refused a test command in a running session |
| Approval rules | Rules by kind of action that only record, ask or refuse, applied by the off switch's hook, with a record of each match and whether you said yes. Everything starts as Off, and the installed hook needs one update from the Off switch page. Tried with real `claude -p` runs, in default and auto mode, where nobody could answer and the call was refused. A yes or no to a real prompt on screen hasn't been tried, nor has bypass mode. Command rules miss scripts and `sh -c` |
| Phone notifications | A page for the notification file that this computer's hooks read: phone push when an agent finishes or waits for you, how many ntfy messages to keep for voice, the spoken idle reminder, and today's ntfy count. Set `MC_NOTIFICATIONS_FILE` to use it. It can't turn off voice notifications, and sends no test message. Tried with made-up files only |
| Session cost and tokens | Main sessions came out about 60% too high, sub-agents were left out, and forked sessions replaced the ones they came from. Fixed in [#15](https://github.com/joeflack4/mission-control-center/pull/15) |
| Sign-in, roles, audit trail, settings | Work. The audit trail covers actions in the app, not what agents do |

## Works, but is wrong or incomplete

| Area | Problem |
|---|---|
| Skills | Reads `~/.codex/skills` and `~/.agents/skills`, but not `~/.claude/skills` |
| AI reviewer ("Aegis") | It's given the task and the agent's own account of the work, and nothing tells it to check. In one test it did look on disk and caught a false claim, because it runs as a full Claude Code session with your permissions. Through a direct API or the gateway it may have no way to look |
| Several open tabs | With about six tabs open in one browser, pages stop loading |

## Only a screen

| Area | Why |
|---|---|
| Evaluation scores | An agent that has done nothing scores 100% on every measure. The page that should show the scores asks for them without naming an agent, so it always gets an error. Test sets can be saved, but nothing runs them |
| Agent trust, tool audit, tool reliability | They read a log of tool calls that nothing writes |
| Cost Tracker, outside the Claude Code view | The other views read a table that Claude Code sessions never fill, so they show $0.00 for them |

## Needs OpenClaw

Pausing or stopping a session, approving commands, channels, nodes and logs all go through the OpenClaw gateway. For a Claude Code session, the stop button returns an error.

## Worth knowing before you use it

- **It can start agents by itself.** Task dispatch and the AI reviewer are on by default. A task assigned to an agent starts `claude` within about a minute, with your own settings and permissions. Turn both off in Settings unless you want that.
- **It listens on every network interface** when started with `pnpm start`. Set `MC_BIND_HOST=127.0.0.1` and use `pnpm start:standalone`.
