# Design: a private deployment

**Status: a proposal. Nothing is deployed.** It needs Joe's decision on the questions at the end.

## In short

One hub, reachable only from Joe's own devices over a private network (Tailscale). Each computer sends it a small summary. The hub never connects to the computers and can't run anything on them.

## Parts

```
 Mac collector ──┐
                 ├── private network, HTTPS ──> hub (app + SQLite) <── Joe's browser or phone
 PC collector ───┘
```

- **Collector:** the script from Joe's [skill-costs](https://github.com/joeflack4/skill-costs), extended. It already runs on macOS, Windows and Linux with only Python, sends only what changed, keeps its key in the system's secure storage, and only makes outgoing connections. The hub accepts the same format, so a computer that already runs it only needs the new address and a new key.
  - **It sends usage now:** one record for each response, with its ID. The hub stores an ID once, so a response reported by two computers counts once.
  - **To add:** the list of sessions with their status, and claim results. Status needs to be sent about every minute; usage can stay at every 10 minutes.
  - **One risk:** the app reads transcripts with its own code, in another language. Both must pass the same set of test transcripts, or their totals will drift apart.
- **Hub:** this app in a "hub mode" that turns off everything that can run commands.
- **Offline computers:** the hub keeps the last report and shows when it arrived. After 5 minutes the computer is marked offline.
- **Off switch across computers:** the collector also downloads the rules file from step 3 of the plan. The strictest rule wins, so the hub can stop agents but never loosen a computer's own rules.

## What leaves each computer

| Sent | Never sent |
|---|---|
| Computer name chosen by Joe, session ID, project name | Prompts, replies, file contents |
| Model, status, times | Commands and their output |
| Token counts for each response, and its ID | Full paths, user names, environment variables |
| Skill names and scheduled task names | Email address or account |
| Claim results: kind, result, public link | Keys or passwords |
| Session titles, **only if turned on** | |

Titles are off at first, because they often contain private details. Skill-costs sends titles that match an approved list, by default `*-orchestrator*`, and that would stay as an option. The collector can print exactly what it would send. The hub refuses any field that isn't on the list.

## Where it runs

| Option | Cost a month | For | Against |
|---|---|---|---|
| **A. One of Joe's computers + Tailscale** | $0 | Nothing new to rent; data stays home | Down when that computer sleeps |
| **B. Small Google virtual machine + Tailscale** | About $0 to $12 | Always on | One more machine to update |
| C. Cloud Run + Neon | About $47, before storage | Managed | The app needs SQLite on a lasting disk and runs jobs all the time. Moving it to Postgres is a large change |

**Recommendation: start with A, then move to B.** The app and collector are the same in both, so the move is a copy of one database file.

Cost notes:

- Google's [free tier](https://docs.cloud.google.com/free/docs/free-cloud-features) includes one e2-micro machine and 30 GB of standard disk in some US regions. Whether 1 GB of memory is enough hasn't been tested. The app used about 310 MB here.
- The next size up, e2-small, is about $12 a month according to a third-party price list. Check Google's calculator first, including the charge for an external address.
- [Tailscale's Personal plan](https://tailscale.com/pricing) is free for up to 6 users and is for non-commercial use.

## Who can open it

1. **Network:** only devices signed in to Joe's Tailscale network can reach it. There is no public address for the app, and public sharing (Funnel) stays off.
2. **App sign-in:** the app's own admin account, as now.
3. **Computers:** each collector has its own key that can only send reports. It can't read anything, and it can be cancelled on its own.

## Security review, before going live

The original had nine published security advisories in December 2026, all fixed in 2.4.0 and 2.4.1. Treat it as young code.

- [ ] Hub mode refuses dispatch, web terminal, gateway control, runtime installs, skill edits and file browsing. A test checks every route that can run a command or write a file.
- [ ] A collector key gets a refusal on every other route.
- [ ] Reports have a size limit, a rate limit and a fixed list of fields. Text is shown as text, never as HTML.
- [ ] The app listens only on the machine itself; Tailscale passes requests to it. Checked from outside the network.
- [ ] Keys are in files only their owner can read, never in the repo or logs.
- [ ] No known high-risk problems in the packages used.
- [ ] Nightly backup, and a restore that was actually tried.
- [ ] A way to notice new advisories for the original project.

## Build order

1. The report route, accepting what the skill-costs collector sends. Tested with two made-up computers on one machine.
2. Cost per skill across computers, compared with the skill-costs dashboard on the same data.
3. Session status and claim results in the collector.
4. Hub mode and its tests.
5. Mac and PC over Tailscale (option A).
6. Security review.
7. Move to option B, if wanted.

## Questions for Joe

1. Is Tailscale OK on the Mac, PC and phone?
2. Start on one of your computers (A), or go straight to a small Google machine (B)?
3. May session titles leave the computers?
