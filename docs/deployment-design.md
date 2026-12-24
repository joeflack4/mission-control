# Design: the web version

**Status: online since 2026-12-22,** with one computer sending every 15 minutes. Joe decided the approach on 2026-12-21 and 22. How to run and deploy it is in
[web/README.md](../web/README.md).

## In short

The Mac keeps its own local dashboard. A small web app shows the same information from anywhere, also on a phone. It shows what the Mac last sent, and when that was, so it still works while the Mac is asleep.

```
 Mac: local dashboard ── sends updates, over HTTPS ──> web app (Cloud Run) ──> database (Neon)
                                                             ^
                                             browser or phone, after signing in
```

**The web app is a separate, small app in this repo, not a copy of the whole dashboard.** It can receive updates and show them, and nothing else. It can't start agents, run commands or read files, because that code isn't in it. So the original app's known weak spots don't go online either.

## What it shows

- Which sessions are running, which need Joe, and which are finished
- Cost by day, model, project and skill
- Claims, and how many were confirmed
- For each computer: live, or "as of" the time it last sent something

## How it works

- **Sending:** the local dashboard sends updates by itself every 15 minutes, or when Joe presses "Sync now". Off until it's set up. A preview shows exactly what would be sent.
- **Staying in sync:** only changes are sent. After a break, the Mac catches up. Every response, session and claim has its own ID, so sending one twice changes nothing.
- **The Mac only connects out.** It needs no open port, no tunnel such as ngrok, and no private network such as Tailscale.
- **Other computers** can send to the same web app later, each with its own key.

## Later

- **Each local dashboard also shows the other computers** ([#51](https://github.com/joeflack4/mission-control-center/issues/51)). On hold.
- **Claude's own cloud sessions** in the same view ([#8](https://github.com/joeflack4/mission-control-center/issues/8)).
- **Requests between computers** ([#52](https://github.com/joeflack4/mission-control-center/issues/52)), described next.

## Requests between computers

A request would wait in the web app until the other computer picks it up, does it and reports back.

| Kind | Example | If it's built |
|---|---|---|
| Stop | Use the [off switch](https://github.com/joeflack4/mission-control-center/issues/18) on the PC from the Mac | Allowed |
| Harmless work | "Check claims now" | Off |
| Work for an agent | Send a message to a session, or start one | Off |

The last kind means that someone who breaks into the web app could give the agents work. So **each computer decides which kinds it accepts,** and that can only be changed on that computer. A request can never loosen a computer's own rules.

## What leaves each computer

| Sent | Never sent |
|---|---|
| Session ID and title, project name (the last folder name only) | Prompts, replies, file contents |
| Model, status, times, number of sub-agents, whether it waits for an answer or is unread | Commands and their output |
| Token counts for each response, its ID, and what else its price depends on | Full paths, user names, environment variables |
| Skill names and scheduled task names | Email address or account |
| Claim results: kind, result, reason, time, link to GitHub | The agent's sentence |
| | Keys or passwords, other than the computer's own key |

**One exception, since 2026-12-24:** with the project-needs skill installed, the list for the Projects page is sent too: project names and links, what each project needs from its owner, its top issues with the start of their texts, and the titles of running agents with what they are doing. Claude writes what a project needs and what an agent is doing in a few sentences from the conversations, so these can hold private details. Paths and known kinds of secrets are cut out.

A title is sent only when the session was given one, never its first prompt. Paths and known kinds of secrets are cut out of titles, but a title can still hold private details. [#37](https://github.com/joeflack4/mission-control-center/issues/37) lists how they could leak, and adds a setting to leave them out for chosen projects.

The web app refuses any field that isn't on the list.

## Where it runs

It uses what Joe's other apps already use:

| Part | Choice | Cost a month |
|---|---|---|
| App | Google Cloud Run, asleep when nobody uses it, at most one copy | Usually $0 |
| Database | Neon Postgres, free plan, in its own project | $0 |
| Deploys | GitHub Actions, without stored Google keys | $0 |
| Secrets | Google Secret Manager | A few cents at most |

**Why every 15 minutes:** Neon's [free plan](https://neon.com/pricing) has 100 compute hours a month for each project, and the database stays awake for 5 minutes after each use. At its smallest size, syncing every 5 minutes would keep it awake all the time and use about 180. Every 15 minutes uses about 60 to 70, less when the Mac sleeps.
The app as built uses less: it keeps what it reads in memory, and a sync with nothing new is written down at most once an
hour. Not measured on Neon.

## Sign-in

- **One account, for Joe only,** with a long password made by the setup script, as in his other private apps. There's no sign-up page.
- Wrong passwords are limited. The session cookie is secure and can't be read by scripts.
- Everything except the sign-in page and the health check needs it. That includes every data route.
- **Each computer has its own key,** which can only send that computer's updates. It can't read anything, and Joe can cancel it.

An extra sign-in in front, such as Cloudflare, isn't needed for this. It's a possible later improvement: [#46](https://github.com/joeflack4/mission-control-center/issues/46).

## Security review

Needed before real data goes online ([#23](https://github.com/joeflack4/mission-control-center/issues/23)).

- [ ] Every page and data route is refused without signing in. A test walks through all of them.
- [ ] A computer's key is refused everywhere except the route for updates.
- [ ] Updates have a size limit, a rate limit, a storage limit for each computer, and a fixed list of fields. A wrong key is refused before the body is read.
- [ ] Text from computers is shown as text, never as HTML. Strict browser security headers.
- [ ] The container runs without admin rights, and its Google account can read only its own secrets.
- [ ] Keys and passwords are stored as hashes, and never logged.
- [ ] No known high-risk problems in the packages used.
- [ ] Session titles are covered: who can read them in the app, the database, backups and logs.
- [ ] A backup, and a restore that was actually tried.
- [ ] Search engines are told to stay away.

## Build order

1. The web app, tested with made-up data on one machine.
2. Security review.
3. Online with made-up data. Check the sign-in from outside.
4. Real data from the Mac.

## Decided

| Question | Decision |
|---|---|
| How the web version gets its data | The Mac sends it. No Tailscale or ngrok |
| Local or web | Both. The local dashboard stays |
| Where it runs | Cloud Run and Neon, like Joe's other apps |
| Sign-in | The app's own, for Joe only. Cloudflare is a later improvement |
| Session titles | May be sent |
| Dashboards that also show other computers | On hold |
