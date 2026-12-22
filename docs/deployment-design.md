# Design: a private deployment

**Status: nothing is deployed.** Joe decided the order on 2026-12-21. What's still open is at the end.

## In short

Joe uses two kinds of copies of the same app:

- **A local dashboard on each computer.** It works by itself, also offline.
- **A web version behind a sign-in,** which shows every computer in one place. Each local dashboard sends it updates through an API ([#48](https://github.com/joeflack4/mission-control/issues/48)).

Two steps, in this order:

1. **The Mac's dashboard over a private network** ([#36](https://github.com/joeflack4/mission-control/issues/36)), then the PC and phone ([#47](https://github.com/joeflack4/mission-control/issues/47)). This opens the Mac's dashboard on other devices, with nothing on the internet.
2. **The web version** ([#43](https://github.com/joeflack4/mission-control/issues/43)).

The web version never connects to the computers and can't run anything on them.

## Parts

```
 Mac: local dashboard ──┐
                        ├── HTTPS, outgoing only ──> web version (app + SQLite) <── sign-in <── Joe's browser
 PC:  local dashboard ──┘
```

- **Sync in the local dashboard:** the app already reads the transcripts, so it also sends the updates. It connects out to the web version, so no computer needs an open port, and no tunnel such as ngrok.
  - **By hand or by itself:** a "Sync now" button, and automatic sync every few minutes. Both are off until Joe sets them up.
  - **What it sends:** only what changed. It can show exactly what that would be.
- **Computers without the app:** the script from Joe's [skill-costs](https://github.com/joeflack4/skill-costs) sends usage only, and needs nothing but Python. The web version can accept its format later. It reads transcripts with its own code, so both must pass the same test transcripts, or their totals will drift apart.
- **Web version:** this app in a "hub mode" that turns off everything that can run commands.
- **Staying in sync:** computers send, and the web version shows. After a break, a computer sends everything it hasn't sent yet. Every response, session and claim has its own ID, so sending one twice changes nothing.
- **Changes made by hand** (joined skill names, a sentence marked "Not a claim") belong to one dashboard and don't sync at first.
- **Offline computers:** the web version keeps the last report and shows when it arrived. After 5 minutes the computer is marked offline.
- **Off switch across computers:** each computer can also fetch the rules file from step 3 of the plan. The strictest rule wins, so the web version can stop agents but never loosen a computer's own rules.

## What leaves each computer

| Sent | Never sent |
|---|---|
| Computer name chosen by Joe, session ID and title, project name | Prompts, replies, file contents |
| Model, status, times | Commands and their output |
| Token counts for each response, and its ID | Full paths, user names, environment variables |
| Skill names and scheduled task names | Email address or account |
| Claim results: kind, result, public link | Keys or passwords |

Titles are included by Joe's decision. They can still hold private details, so [#37](https://github.com/joeflack4/mission-control/issues/37) lists how they could leak, and adds a setting to leave them out for chosen projects.

The web version refuses any field that isn't on the list.

## Step 1: the Mac over a private network

The Mac's dashboard stays on the Mac. [Tailscale](https://tailscale.com/pricing) lets Joe's other devices open it. It's free for up to 6 users, for non-commercial use.

- **What it adds:** nothing on the Mac alone. It becomes useful when the PC or phone joins.
- **Catch:** it can't be opened while the Mac sleeps.
- **Who can open it:** only devices signed in to Joe's Tailscale network, and then only with the app's own sign-in. Tailscale's public sharing (Funnel) stays off.
- **Before turning it on:** create the admin account, because the setup page lets whoever opens it first create one. Turn off task dispatch and the AI reviewer ([#21](https://github.com/joeflack4/mission-control/issues/21)).

## Step 2: web version behind a sign-in

The app needs SQLite on a lasting disk and runs jobs all the time, so it needs a machine that stays on.

| Where it runs | Cost a month | Notes |
|---|---|---|
| **Small Google virtual machine** (suggested) | About $0 to $12 | The same app. One more machine to update |
| Cloud Run + Postgres | About $47, if it's always on | Managed, but moving the app to Postgres is a large change |

The sign-in is checked **in front of** the app, so a flaw in the app's own sign-in doesn't expose it. The app's own sign-in stays on behind it.

| Sign-in in front | Cost a month | Notes |
|---|---|---|
| **Cloudflare Access + Tunnel** | [$0 for up to 50 users](https://www.cloudflare.com/plans/zero-trust-services/) | The machine only connects outward, so it needs no open port. Computers get through with [their own tokens](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/). Cloudflare can see the traffic, titles included. Needs an account with [payment details](https://developers.cloudflare.com/cloudflare-one/setup/), and a [domain whose name servers are moved to Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) |
| Tailscale only | $0 | No public address at all. It opens only on devices that have Tailscale |
| Google Identity-Aware Proxy | About $18, for the [load balancer](https://cloud.google.com/load-balancing/pricing) it needs in front of a virtual machine | Stays within Google Cloud. The app's port must be closed to everything else, or the sign-in can be bypassed |

The choice is in [#46](https://github.com/joeflack4/mission-control/issues/46). Don't move the name servers of a domain that already runs short links or other sites without checking those first.

Cost notes:

- Google's [free tier](https://docs.cloud.google.com/free/docs/free-cloud-features) includes one e2-micro machine and 30 GB of standard disk in some US regions. Whether 1 GB of memory is enough hasn't been tested. The app used about 310 MB here.
- The next size up, e2-small, is about $12 a month according to a third-party price list. Check Google's calculator first, including the charge for an external address.

**Keys:** each computer has its own key for the web version. It can send updates and, once the off switch exists, fetch the rules file. It can't read any other data, and it can be cancelled on its own.

## Security review

Needed in full before the web version goes online. Step 1 needs the items about sign-in, network and packages.

The original had nine published security advisories in December 2026, all fixed in 2.4.0 and 2.4.1. Treat it as young code.

- [ ] Hub mode refuses dispatch, web terminal, gateway control, runtime installs, skill edits and file browsing. A test checks every route that can run a command or write a file.
- [ ] A computer's key gets a refusal on every route except updates and rules.
- [ ] Updates have a size limit, a rate limit and a fixed list of fields. Text is shown as text, never as HTML.
- [ ] The app listens only on the machine itself, and only Tailscale or the front sign-in passes requests to it. Checked from outside.
- [ ] Web version: every address, including the one for updates, is refused without the front sign-in or a computer's token. Only Joe's account gets in.
- [ ] Keys are in files only their owner can read, never in the repo or logs.
- [ ] No known high-risk problems in the packages used.
- [ ] Nightly backup, encrypted, and a restore that was actually tried.
- [ ] Session titles are covered: who can read them, in the app, the backups and the logs.
- [ ] A way to notice new advisories for the original project.

## Build order

1. The Mac over Tailscale, then the PC and phone.
2. The sync: a route that receives updates, and a local dashboard that sends them. Tested with made-up data, with every copy on one machine.
3. Session status, claims and cost per skill for each computer. Compared with each local dashboard.
4. Hub mode and its tests.
5. The front sign-in, tested with made-up data only.
6. Full security review, then the web version with real data.

## Decided

| Question | Decision, 2026-12-21 |
|---|---|
| Where to start | The Mac, over a private network. Then a web version behind a sign-in |
| Local or web | Both. Each local dashboard sends updates to the web version through an API, by hand or by itself |
| Session titles | May be sent |

## Still open

1. Which sign-in goes in front of the web version? [#46](https://github.com/joeflack4/mission-control/issues/46)
2. Which machine runs it? [#43](https://github.com/joeflack4/mission-control/issues/43)
