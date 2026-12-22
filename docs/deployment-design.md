# Design: a cloud server as the bridge

**Status: nothing is online.** Joe decided the approach on 2026-12-21. What's still open is at the end.

## In short

Each computer keeps its own local dashboard, which also works offline. A cloud server is the bridge between them:

1. **Every computer sends its updates there** ([#48](https://github.com/joeflack4/mission-control/issues/48)).
2. **Every computer downloads what the others sent,** so each dashboard shows all of them ([#51](https://github.com/joeflack4/mission-control/issues/51)).
3. **Requests can pass through it,** such as "stop this agent" ([#52](https://github.com/joeflack4/mission-control/issues/52)).

The cloud server runs the same app, so Joe can also open it in a browser, behind a sign-in.

```
 Mac: local dashboard <──┐
                         ├── each computer connects out, over HTTPS ──> cloud server <── sign-in <── browser
 PC:  local dashboard <──┘
```

Computers only connect out. None needs an open port, a tunnel such as ngrok, or a private network such as Tailscale.

## How it works

- **Sending:** the app already reads the transcripts, so it also sends the updates. There's a "Sync now" button, and automatic sync every few minutes. Both are off until Joe sets them up. A preview shows exactly what would be sent.
- **Staying in sync:** only changes are sent. After a break, a computer catches up. Every response, session and claim has its own ID, so sending one twice changes nothing, and a response reported by two computers counts once.
- **Downloading:** a computer asks for what the others sent since last time, and keeps it apart from its own data.
- **Delay:** updates and requests arrive at the next sync, not at once. How often that is can be set.
- **Offline computers:** the cloud server keeps the last update and shows when it arrived. After 24 hours without one, the computer shows as offline.
- **Changes made by hand:** the "Not a claim" mark is sent, so the claim numbers match. Joined skill names stay on one dashboard at first. Syncing them is part of [#51](https://github.com/joeflack4/mission-control/issues/51).
- **The cloud copy runs in "hub mode",** which turns off everything that can run commands there.
- **Computers without the app:** the script from Joe's [skill-costs](https://github.com/joeflack4/skill-costs) sends usage only. The cloud server can accept its format later.

## Requests between computers

A request waits on the cloud server until the other computer picks it up, does it and reports back.

| Kind | Example | At first |
|---|---|---|
| Stop | Use the [off switch](https://github.com/joeflack4/mission-control/issues/18) on the PC from the Mac | Allowed |
| Harmless work | "Check claims now" | Off |
| Work for an agent | Send a message to a session, or start one | Off |

The last kind means that someone who breaks into the cloud server could give the agents work. So **each computer decides which kinds it accepts,** and that can only be changed on that computer. A request can never loosen a computer's own rules.

## What leaves each computer

| Sent | Never sent |
|---|---|
| Session ID and title, project name (the last folder name only) | Prompts, replies, file contents |
| Model, status, times, number of sub-agents | Commands and their output |
| Token counts for each response, its ID, and what else its price depends on | Full paths, user names, environment variables |
| Skill names and scheduled task names | Email address or account |
| Claim results: kind, result, reason, time, link to GitHub | The agent's sentence |
| | Keys or passwords, other than the computer's own key |

A title is sent only when the session was given one, never its first prompt. Paths and known kinds of secrets are cut out of titles, but a title can still hold private details. [#37](https://github.com/joeflack4/mission-control/issues/37) lists how they could leak, and adds a setting to leave them out for chosen projects.

The cloud server refuses any field that isn't on the list.

## Where the cloud server runs

The app needs SQLite on a lasting disk and runs jobs all the time, so it needs a machine that stays on.

| Option | Cost a month | Notes |
|---|---|---|
| **Small Google virtual machine** (suggested) | About $0 to $12 | The same app. One more machine to update |
| Cloud Run + Postgres | About $47, if it's always on | Managed, but moving the app to Postgres is a large change |

- Google's [free tier](https://docs.cloud.google.com/free/docs/free-cloud-features) includes one e2-micro machine and 30 GB of standard disk in some US regions. Whether 1 GB of memory is enough hasn't been tested. The app used about 310 MB here.
- The next size up, e2-small, is about $12 a month according to a third-party price list. Check Google's calculator first, including the charge for an external address.

## Sign-in

This is a separate piece of work: [#46](https://github.com/joeflack4/mission-control/issues/46). The sync can be built and tested without it, but nothing goes online before it.

The sign-in is checked **in front of** the app, so a flaw in the app's own sign-in doesn't expose it. The app's own sign-in stays on behind it.

| Sign-in in front | Cost a month | Notes |
|---|---|---|
| **Cloudflare Access + Tunnel** | [$0 for up to 50 users](https://www.cloudflare.com/plans/zero-trust-services/) | The machine only connects outward, so it needs no open port. Computers get through with [their own tokens](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/). Cloudflare can see the traffic, titles included. Needs an account with [payment details](https://developers.cloudflare.com/cloudflare-one/setup/), and a [domain whose name servers are moved to Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) |
| Google Identity-Aware Proxy | About $18, for the [load balancer](https://cloud.google.com/load-balancing/pricing) it needs in front of a virtual machine | Stays within Google Cloud. The app's port must be closed to everything else, or the sign-in can be bypassed |

Don't move the name servers of a domain that already runs short links or other sites without checking those first.

**Keys:** each computer has its own key for the cloud server. It can send that computer's updates, download the others' updates and requests, and nothing else. It can be cancelled by itself. A stolen key would show the other computers' session titles and costs, so keys are kept in the system's secure storage.

## Security review

Needed in full before the cloud server goes online with real data.

The original had nine published security advisories in December 2026, all fixed in 2.4.0 and 2.4.1. Treat it as young code.

- [ ] Hub mode refuses dispatch, web terminal, gateway control, runtime installs, skill edits and file browsing. A test checks every route that can run a command or write a file.
- [ ] A computer's key gets a refusal on every route except updates and requests.
- [ ] A computer refuses every kind of request it hasn't been set to accept. A changed, repeated or expired request does nothing.
- [ ] Updates have a size limit, a rate limit, a storage limit for each computer, and a fixed list of fields. Text is shown as text, never as HTML.
- [ ] The app listens only on the machine itself, and only the front sign-in passes requests to it. Checked from outside.
- [ ] Every address, including the one for updates, is refused without the front sign-in or a computer's token. Only Joe's account gets in.
- [ ] Keys are in files only their owner can read, never in the repo or logs.
- [ ] No known high-risk problems in the packages used.
- [ ] Nightly backup, encrypted, and a restore that was actually tried.
- [ ] Session titles are covered: who can read them, in the app, the backups and the logs.
- [ ] A way to notice new advisories for the original project.

## Build order

1. Sending updates, tested with made-up data and every copy on one machine.
2. Downloading the other computers' updates, tested the same way.
3. Requests: "stop" only.
4. Hub mode and its tests.
5. The front sign-in, tested online with made-up data only.
6. Full security review, then real data from the Mac and the PC.

## Decided

| Question | Decision, 2026-12-21 |
|---|---|
| How the computers connect | A cloud server is the bridge. No private network such as Tailscale |
| Local or web | Both. The local dashboards stay, and sync through the cloud server |
| Session titles | May be sent |

## Still open

1. Which sign-in goes in front? [#46](https://github.com/joeflack4/mission-control/issues/46)
2. Which machine runs it? [#43](https://github.com/joeflack4/mission-control/issues/43)
3. May computers accept requests other than "stop"? [#11](https://github.com/joeflack4/mission-control/issues/11)
