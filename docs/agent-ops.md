# Agent operations: what we decided

How this fork helps run Claude Code agents on several computers. This page lists the decisions and the open issues. The steps are in
[plan.md](plan.md), what works today is in [status.md](status.md), and the private setup is in [deployment-design.md](deployment-design.md).

Builderz Labs made [the original app](https://github.com/builderz-labs/mission-control). These decisions are about this fork only.

**Related:** [CarePath](https://github.com/joeflack4/CarePath/blob/main/docs/agent-ops.md) applies the same ideas to an agent inside a healthcare demo
([compared below](#shared-with-carepath)). The [background notes](https://github.com/joeflack4/productivity/blob/main/agent-ops/README.md) are private.

## Decided

| # | Decision | Why | Status |
|---|---|---|---|
| 1 | **Build on this fork,** and move [skill-costs](https://github.com/joeflack4/skill-costs) into it | One place for sessions, cost and checks | Cost per skill works on one computer. Several: [#33](https://github.com/joeflack4/mission-control/issues/33) |
| 2 | **Check an agent's claims at the source:** GitHub, the web page or the disk. No model is asked | Agents often say "done" when it isn't, and another model is a poor judge of that ([study](https://arxiv.org/abs/2606.09863)) | First version built: [#17](https://github.com/joeflack4/mission-control/issues/17) |
| 3 | **"Couldn't check" never counts as success** | Missing data shouldn't look good | Built for claims. The old scores still show 100% with no data: [#22](https://github.com/joeflack4/mission-control/issues/22) |
| 4 | **Rules run in a hook on each computer,** outside the model, and work when this app is closed | A prompt is only a request, and the app may be down | Built, not installed on Joe's computers yet: [#18](https://github.com/joeflack4/mission-control/issues/18) |
| 5 | **An off switch** for a session, project, tool or everything | Someone has to be able to stop one agent quickly | Built, not installed on Joe's computers yet: [#18](https://github.com/joeflack4/mission-control/issues/18) |
| 6 | **Ask only about risky actions,** and record each decision | Users accept [93% of prompts](https://www.anthropic.com/engineering/claude-code-auto-mode), so frequent ones protect little | Next: [#19](https://github.com/joeflack4/mission-control/issues/19) |
| 7 | **Jev, a decision model, may add a person's check, never remove one** | It's fast and cheap, but hostile text can sway it. It gets a short, cleaned description of an action, never its contents | After the rules: [#40](https://github.com/joeflack4/mission-control/issues/40) |
| 8 | **A cloud server is the bridge between the computers.** Local dashboards stay, send their updates there, and download the others' | Every dashboard shows every computer, and no computer needs an open port or a private network | Sending updates works, tested on one computer: [#48](https://github.com/joeflack4/mission-control/issues/48). Downloading: [#51](https://github.com/joeflack4/mission-control/issues/51) |
| 9 | **Each computer decides which requests it accepts** from the others, at first only "stop" | A break-in at the cloud server shouldn't be able to start work | Planned: [#52](https://github.com/joeflack4/mission-control/issues/52) |
| 10 | **A sign-in is checked in front of the cloud server,** and a security review comes first | The original had nine security advisories in December 2026, so its own sign-in isn't enough | Planned: [#46](https://github.com/joeflack4/mission-control/issues/46), [#23](https://github.com/joeflack4/mission-control/issues/23) |
| 11 | **Reports hold numbers, names and session titles,** never prompts, replies, commands or file contents | Sessions contain private text. How titles could still leak: [#37](https://github.com/joeflack4/mission-control/issues/37) | Designed: [data list](deployment-design.md#what-leaves-each-computer) |
| 12 | **Claude Code gets cost reports, not spending limits.** Limits are for platforms billed by use | It runs on a subscription, so its costs are estimates | Planned: [#53](https://github.com/joeflack4/mission-control/issues/53), [#54](https://github.com/joeflack4/mission-control/issues/54), [#55](https://github.com/joeflack4/mission-control/issues/55) |
| 13 | **Count cost for each confirmed result** | Cost alone doesn't say what it bought | [#39](https://github.com/joeflack4/mission-control/issues/39) |
| 14 | **Keep new code in separate files,** and take the original's security fixes first | Merges stay small and quick | In use; a regular check: [#38](https://github.com/joeflack4/mission-control/issues/38) |

## What is needed next

| Area | Issues |
|---|---|
| **Safe defaults** | Turn off automatic dispatch and the AI reviewer [#21](https://github.com/joeflack4/mission-control/issues/21) |
| **Control** | Approvals by risk [#19](https://github.com/joeflack4/mission-control/issues/19), Jev [#40](https://github.com/joeflack4/mission-control/issues/40) |
| **Evaluation** | Tests from failures [#20](https://github.com/joeflack4/mission-control/issues/20), honest scores [#22](https://github.com/joeflack4/mission-control/issues/22) |
| **Several computers** | Send [#48](https://github.com/joeflack4/mission-control/issues/48), download [#51](https://github.com/joeflack4/mission-control/issues/51), requests [#52](https://github.com/joeflack4/mission-control/issues/52), cloud server [#43](https://github.com/joeflack4/mission-control/issues/43), cloud sessions [#8](https://github.com/joeflack4/mission-control/issues/8) |
| **Security** | Sign-in in front [#46](https://github.com/joeflack4/mission-control/issues/46), hub mode and review [#23](https://github.com/joeflack4/mission-control/issues/23), changed MCP tools [#41](https://github.com/joeflack4/mission-control/issues/41), following the original [#38](https://github.com/joeflack4/mission-control/issues/38) |
| **Cost** | Cost for each confirmed result [#39](https://github.com/joeflack4/mission-control/issues/39), skills across computers [#33](https://github.com/joeflack4/mission-control/issues/33), platforms and limits [#53](https://github.com/joeflack4/mission-control/issues/53) |

## Still to decide

- Which sign-in goes in front of the cloud server: [#46](https://github.com/joeflack4/mission-control/issues/46)
- Which machine hosts it: [#43](https://github.com/joeflack4/mission-control/issues/43)
- Whether computers may accept requests other than "stop", such as starting work: [#11](https://github.com/joeflack4/mission-control/issues/11)
- Which automatic checks to turn on: [#27](https://github.com/joeflack4/mission-control/issues/27)
- A name for the fork: [#26](https://github.com/joeflack4/mission-control/issues/26)

## Left out on purpose

- **Trace charts and OpenTelemetry.** Other tools do this well.
- **Automatic choice of model.** In [one comparison](https://arxiv.org/abs/2610.02762), six products did no better than chance.
- **A copy anyone can open.** The cloud copy is for its owner only.

## Shared with CarePath

This app watches the coding agents that build software. CarePath's agent works inside an app, for a clinic.

| Idea | Here | In CarePath |
|---|---|---|
| Proof of work | GitHub, the web page or the disk | [The patient's record](https://github.com/joeflack4/CarePath/blob/main/docs/design-agents.md#checking-the-result) |
| Stopping an agent | Off switch, [#18](https://github.com/joeflack4/mission-control/issues/18) | [Tool switches and pause](https://github.com/joeflack4/CarePath/blob/main/docs/design-agents.md#tools) |
| Approvals | By risk, [#19](https://github.com/joeflack4/mission-control/issues/19) | One exact change, built |
| Jev | Risky tool calls, [#40](https://github.com/joeflack4/mission-control/issues/40) | Routing, and asking for a person, [#77](https://github.com/joeflack4/CarePath/issues/77) |
| Failures into tests | [#20](https://github.com/joeflack4/mission-control/issues/20) | [#82](https://github.com/joeflack4/CarePath/issues/82) |
| Cost of a confirmed result | [#39](https://github.com/joeflack4/mission-control/issues/39) | [Built](https://github.com/joeflack4/CarePath/blob/main/docs/design-agents.md#evaluation) |
