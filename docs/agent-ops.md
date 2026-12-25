# Agent operations: what we decided

How this fork helps run Claude Code agents on several computers. This page lists the decisions and the open issues. The steps are in
[plan.md](plan.md), what works today is in [status.md](status.md), and the private setup is in [deployment-design.md](deployment-design.md).

Builderz Labs made [the original app](https://github.com/builderz-labs/mission-control). These decisions are about this fork only.

**Related:** [CarePath](https://github.com/joeflack4/CarePath/blob/main/docs/agent-ops.md) applies the same ideas to an agent inside a healthcare demo
([compared below](#shared-with-carepath)). The [background notes](https://github.com/joeflack4/productivity/blob/main/agent-ops/README.md) are private.

## Decided

| # | Decision | Why | Status |
|---|---|---|---|
| 1 | **Build on this fork,** and move [skill-costs](https://github.com/joeflack4/skill-costs) into it | One place for sessions, cost and checks | Cost per skill works on one computer. Several: [#33](https://github.com/joeflack4/mission-control-center/issues/33) |
| 2 | **Check an agent's claims at the source:** GitHub, the web page or the disk. No model is asked | Agents often say "done" when it isn't, and another model is a poor judge of that ([study](https://arxiv.org/abs/2606.09863)) | First version built: [#17](https://github.com/joeflack4/mission-control-center/issues/17) |
| 3 | **"Couldn't check" never counts as success** | Missing data shouldn't look good | Built for claims. The old scores still show 100% with no data: [#22](https://github.com/joeflack4/mission-control-center/issues/22) |
| 4 | **Rules run in a hook on each computer,** outside the model, and work when this app is closed | A prompt is only a request, and the app may be down | Works on Joe's Mac: [#18](https://github.com/joeflack4/mission-control-center/issues/18) |
| 5 | **An off switch** for a session, project, tool or everything | Someone has to be able to stop one agent quickly | Works on Joe's Mac: [#18](https://github.com/joeflack4/mission-control-center/issues/18) |
| 6 | **Ask only about risky actions,** and record each decision | Users accept [93% of prompts](https://www.anthropic.com/engineering/claude-code-auto-mode), so frequent ones protect little | Built, all off until chosen. The Approval rules page shows how often people were asked and said yes: [#19](https://github.com/joeflack4/mission-control-center/issues/19) |
| 7 | **Jev, a decision model, may add a person's check, never remove one** | It's fast and cheap, but hostile text can sway it. It gets a short, cleaned description of an action, never its contents | After the rules: [#40](https://github.com/joeflack4/mission-control-center/issues/40) |
| 8 | **A small web app shows what each computer last sent.** Local dashboards stay | One place to look, also from a phone, even while the computer sleeps. It can only receive and show, so a break-in there can't start anything | Online since 2026-12-22, with one computer: [#43](https://github.com/joeflack4/mission-control-center/issues/43) |
| 9 | **It runs on Cloud Run and Neon,** like Joe's other apps | Close to $0 a month, and nothing new to look after | In use since 2026-12-22 |
| 10 | **The web app has its own sign-in, for its owner only.** A security review comes before real data | It's small and new, unlike the full app, which stays offline. An extra sign-in in front is a later improvement | In use. Left of the review: [#23](https://github.com/joeflack4/mission-control-center/issues/23), [#46](https://github.com/joeflack4/mission-control-center/issues/46) |
| 11 | **Reports hold numbers, names and session titles,** never prompts, replies, commands or file contents | Sessions contain private text. How titles could still leak: [#37](https://github.com/joeflack4/mission-control-center/issues/37) | Designed: [data list](deployment-design.md#what-leaves-each-computer) |
| 12 | **Claude Code gets cost reports, not spending limits.** Limits are for platforms billed by use | It runs on a subscription, so its costs are estimates | Planned: [#53](https://github.com/joeflack4/mission-control-center/issues/53), [#54](https://github.com/joeflack4/mission-control-center/issues/54), [#55](https://github.com/joeflack4/mission-control-center/issues/55) |
| 13 | **Count cost for each confirmed result** | Cost alone doesn't say what it bought | [#39](https://github.com/joeflack4/mission-control-center/issues/39) |
| 14 | **Keep new code in separate files,** and take the original's security fixes first | Merges stay small and quick | In use, with a weekly check for new releases and advisories: [#38](https://github.com/joeflack4/mission-control-center/issues/38) |
| 15 | **Automatic dispatch and the AI reviewer stay on** in the local copy | It runs only on its owner's computer. The web app can't start agents at all | Decided 2026-12-22: [#21](https://github.com/joeflack4/mission-control-center/issues/21) |
| 16 | **Other apps with their own agents may send a short summary of each run,** never messages or the agent's own words, only a fixed result such as "done". Full details stay in the app | Enough for cost, failures and what waits for a person. Free text can hold private details | Decided 2026-12-23, not built: [#62](https://github.com/joeflack4/mission-control-center/issues/62) |
| 17 | **The fork is called Mission Control Center** | Joe's choice. Builderz Labs' license, notice and credit stay | Decided 2026-12-22: [#26](https://github.com/joeflack4/mission-control-center/issues/26) |
| 18 | **Agent Tasks may send short sentences on what each project needs,** written by Claude from the conversations. An exception to 11 | The owner wants to see it on a phone, and the web app is behind their own sign-in | In use since 2026-12-24: [#68](https://github.com/joeflack4/mission-control-center/issues/68) |
| 19 | **The Agent Tasks list is refreshed by hand,** never by itself. Claude updates it without any tools, so text from a session can't make it act | A refresh uses the Claude plan. A schedule may come later | In use since 2026-12-24 |
| 20 | **An agent can't change the checks on its own work.** Agent keys can't add, run or remove a task's checks, or delete a task that has them. Only a signed-in person removes one or deletes such a task, and only a signed-in admin adds a file check | The checks are there to test the agent, and a file check says whether a path exists on the computer | [#17](https://github.com/joeflack4/mission-control-center/issues/17) |
| 21 | **Approval rules start as Off, and a broken approvals file lets calls through.** The page suggests Only record first | Updating must change nothing by itself, and many agents run unattended. The off switch stays the strict part | Built: [#19](https://github.com/joeflack4/mission-control-center/issues/19) |
| 22 | **The local dashboard may change the hooks' notification file,** only its four known switches, by a signed-in admin. Voice notifications can't be turned off there, and nothing of the file is synced | Agent keys must not silence, through the dashboard, the messages that say an agent is waiting. Agents use voice when they are stuck | In use: [#65](https://github.com/joeflack4/mission-control-center/issues/65) |

## What is needed next

| Area | Issues |
|---|---|
| **Control** | Jev [#40](https://github.com/joeflack4/mission-control-center/issues/40) |
| **Evaluation** | Tests from failures [#20](https://github.com/joeflack4/mission-control-center/issues/20), honest scores [#22](https://github.com/joeflack4/mission-control-center/issues/22) |
| **Web and several computers** | Web app [#43](https://github.com/joeflack4/mission-control-center/issues/43), cloud sessions [#8](https://github.com/joeflack4/mission-control-center/issues/8). On hold: other computers in each dashboard [#51](https://github.com/joeflack4/mission-control-center/issues/51), requests [#52](https://github.com/joeflack4/mission-control-center/issues/52) |
| **Security** | Ways round the off switch [#58](https://github.com/joeflack4/mission-control-center/issues/58), web app review [#23](https://github.com/joeflack4/mission-control-center/issues/23), changed MCP tools [#41](https://github.com/joeflack4/mission-control-center/issues/41), following the original [#38](https://github.com/joeflack4/mission-control-center/issues/38) |
| **Cost** | Cost for each confirmed result [#39](https://github.com/joeflack4/mission-control-center/issues/39), skills across computers [#33](https://github.com/joeflack4/mission-control-center/issues/33), platforms and limits [#53](https://github.com/joeflack4/mission-control-center/issues/53) |

## Still to decide

- Whether computers may ever accept requests from the web app, and which: [#11](https://github.com/joeflack4/mission-control-center/issues/11)

## Left out on purpose

- **Trace charts and OpenTelemetry.** Other tools do this well.
- **Automatic choice of model.** In [one comparison](https://arxiv.org/abs/2610.02762), six products did no better than chance.
- **A copy anyone can open.** The web app is for its owner only.

## Shared with CarePath

This app watches the coding agents that build software. CarePath's agent works inside an app, for a clinic.

| Idea | Here | In CarePath |
|---|---|---|
| Proof of work | GitHub, the web page or the disk | [The patient's record](https://github.com/joeflack4/CarePath/blob/main/docs/design-agents.md#checking-the-result) |
| Stopping an agent | Off switch, [#18](https://github.com/joeflack4/mission-control-center/issues/18) | [Tool switches and pause](https://github.com/joeflack4/CarePath/blob/main/docs/design-agents.md#tools) |
| Approvals | By risk, [#19](https://github.com/joeflack4/mission-control-center/issues/19) | One exact change, built |
| Jev | Risky tool calls, [#40](https://github.com/joeflack4/mission-control-center/issues/40) | Routing, and asking for a person, [#77](https://github.com/joeflack4/CarePath/issues/77) |
| Failures into tests | [#20](https://github.com/joeflack4/mission-control-center/issues/20) | [#82](https://github.com/joeflack4/CarePath/issues/82) |
| Cost of a confirmed result | [#39](https://github.com/joeflack4/mission-control-center/issues/39) | [Built](https://github.com/joeflack4/CarePath/blob/main/docs/design-agents.md#evaluation) |
