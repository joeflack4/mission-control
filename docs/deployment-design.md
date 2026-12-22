# Design: a private deployment

**Status: nothing is deployed.** Joe decided the order on 2026-12-21. What's still open is at the end.

## In short

One hub collects a small summary from each computer, in two stages:

1. **First, on one of Joe's computers,** reachable only over a private network ([#36](https://github.com/joeflack4/mission-control/issues/36)).
2. **Then a web version behind a sign-in,** which Joe can open from anywhere ([#43](https://github.com/joeflack4/mission-control/issues/43)).

Each computer keeps its own dashboard, which also works offline. The hub never connects to the computers and can't run anything on them.

## Parts

```
 Mac: dashboard + collector ──┐
                              ├── HTTPS ──> hub (app + SQLite) <── sign-in <── Joe's browser or phone
 PC:  dashboard + collector ──┘
```

- **Collector:** the script from Joe's [skill-costs](https://github.com/joeflack4/skill-costs), extended. It already runs on macOS, Windows and Linux with only Python, sends only what changed, keeps its key in the system's secure storage, and only makes outgoing connections. The hub accepts the same format, so a computer that already runs it only needs the new address and a new key.
  - **It sends usage now:** one record for each response, with its ID. The hub stores an ID once, so a response reported by two computers counts once.
  - **To add:** the list of sessions with their status, and claim results. Status needs to be sent about every minute; usage can stay at every 10 minutes.
  - **One risk:** the app reads transcripts with its own code, in another language. Both must pass the same set of test transcripts, or their totals will drift apart.
- **Hub:** this app in a "hub mode" that turns off everything that can run commands.
- **Staying in sync:** computers send, and the hub shows. After a break, a collector sends everything it hasn't sent yet. Every response, session and claim has its own ID, so sending one twice changes nothing.
- **Changes made by hand** (joined skill names, a sentence marked "Not a claim") belong to one dashboard and don't sync at first. If that gets in the way, computers can send them too.
- **Offline computers:** the hub keeps the last report and shows when it arrived. After 5 minutes the computer is marked offline.
- **Off switch across computers:** the collector also downloads the rules file from step 3 of the plan. The strictest rule wins, so the hub can stop agents but never loosen a computer's own rules.

## What leaves each computer

| Sent | Never sent |
|---|---|
| Computer name chosen by Joe, session ID and title, project name | Prompts, replies, file contents |
| Model, status, times | Commands and their output |
| Token counts for each response, and its ID | Full paths, user names, environment variables |
| Skill names and scheduled task names | Email address or account |
| Claim results: kind, result, public link | Keys or passwords |

Titles are included by Joe's decision. They can still hold private details, so [#37](https://github.com/joeflack4/mission-control/issues/37) lists how they could leak, and adds a setting to leave them out for chosen projects.

The collector can print exactly what it would send. The hub refuses any field that isn't on the list.

## Stage 1: one computer, private network

The hub runs on the Mac or the PC. The other computer and the phone reach it over [Tailscale](https://tailscale.com/pricing), which is free for up to 6 users and for non-commercial use.

- **Cost:** $0. No data leaves Joe's own devices.
- **Catch:** it can't be opened while that computer sleeps. The other computer catches up afterwards.
- **Who can open it:** only devices signed in to Joe's Tailscale network, and then only with the app's own sign-in. Tailscale's public sharing (Funnel) stays off.

## Stage 2: web version behind a sign-in

The app needs SQLite on a lasting disk and runs jobs all the time, so it needs a machine that stays on.

| Where it runs | Cost a month | Notes |
|---|---|---|
| **Small Google virtual machine** (suggested) | About $0 to $12 | Same app and same database file as stage 1. One more machine to update |
| Cloud Run + Postgres | About $47, if it's always on | Managed, but moving the app to Postgres is a large change |

The sign-in is checked **in front of** the app, so a flaw in the app's own sign-in doesn't expose it. The app's own sign-in stays on behind it.

| Sign-in in front | Cost a month | Notes |
|---|---|---|
| **Cloudflare Access + Tunnel** (suggested) | [$0 for up to 50 users](https://www.cloudflare.com/plans/zero-trust-services/) | The machine only connects outward, so it needs no open port. Collectors get through with [their own tokens](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/). Cloudflare decrypts the traffic on the way, so it could see titles. Needs a Cloudflare account, and probably a domain managed there: not confirmed |
| Google Identity-Aware Proxy | About $18, for the [load balancer](https://cloud.google.com/load-balancing/pricing) it needs in front of a virtual machine | Stays within Google Cloud. The app's port must be closed to everything else, or the sign-in can be bypassed |

Cost notes:

- Google's [free tier](https://docs.cloud.google.com/free/docs/free-cloud-features) includes one e2-micro machine and 30 GB of standard disk in some US regions. Whether 1 GB of memory is enough hasn't been tested. The app used about 310 MB here.
- The next size up, e2-small, is about $12 a month according to a third-party price list. Check Google's calculator first, including the charge for an external address.

**Computers in both stages:** each collector has its own key. It can send reports and, once the off switch exists, fetch the rules file. It can't read any other data, and it can be cancelled on its own.

## Security review

Needed in full before the web version goes online. Stage 1 needs everything except the web version's items.

The original had nine published security advisories in December 2026, all fixed in 2.4.0 and 2.4.1. Treat it as young code.

- [ ] Hub mode refuses dispatch, web terminal, gateway control, runtime installs, skill edits and file browsing. A test checks every route that can run a command or write a file.
- [ ] A collector key gets a refusal on every route except reports and rules.
- [ ] Reports have a size limit, a rate limit and a fixed list of fields. Text is shown as text, never as HTML.
- [ ] The app listens only on the machine itself, and only Tailscale or the front sign-in passes requests to it. Checked from outside.
- [ ] Web version: every address, including the one for reports, is refused without the front sign-in or a collector's token. Only Joe's account gets in.
- [ ] Keys are in files only their owner can read, never in the repo or logs.
- [ ] No known high-risk problems in the packages used.
- [ ] Nightly backup, encrypted, and a restore that was actually tried.
- [ ] Session titles are covered: who can read them, in the app, the backups and the logs.
- [ ] A way to notice new advisories for the original project.

## Build order

1. The report route, accepting what the skill-costs collector sends. Tested with two made-up computers on one machine.
2. Cost per skill across computers, compared with the skill-costs dashboard on the same data.
3. Session status and claim results in the collector.
4. Hub mode and its tests.
5. Security review for stage 1, then the Mac and PC over the private network.
6. The front sign-in, tested with made-up data only.
7. Full security review, then the web version with real data.

## Decided

| Question | Decision, 2026-12-21 |
|---|---|
| Where to start | One of Joe's computers, over a private network. Then a web version behind a sign-in |
| Session titles | May be sent |

## Still open

1. Which computer hosts stage 1, and is Tailscale fine on both computers and the phone? [#36](https://github.com/joeflack4/mission-control/issues/36)
2. Which machine and which front sign-in for the web version? [#43](https://github.com/joeflack4/mission-control/issues/43)
