# Mission Control Center, the web version

A small app that receives what a Mission Control dashboard sends and shows it, also on a phone and while that computer is
asleep. It's for one person. Design: [docs/deployment-design.md](../docs/deployment-design.md). It's online, for its owner only.

It can receive updates and show them, and nothing else: it runs no commands, reads no files and calls no other address. The
only thing it connects to is its database.

| Page | Shows |
|---|---|
| Now | Sessions that need you, then running ones, then recent ones |
| Cost | Total, by day, model and project, at API list prices |
| Skills | Cost per skill, split by computer when there are several |
| Claims | How many claims were confirmed, contradicted ones first |
| Computers | Add a computer, see its key once, replace or cancel it, last sync |

Every page says for each computer whether it's live (a sync in the last 35 minutes) or "as of" when. A session that a
quiet computer last reported as running is shown as "was running".

## A computer with only the skill-costs collector

A computer that runs no dashboard can send its costs with the collector from
[skill-costs](https://github.com/joeflack4/skill-costs), unchanged: `python3 skill_costs.py setup --url <this app>`, then
`run` and `install`. Add the computer here first. The collector only saves a token shaped like skill-costs' own, so the
page shows the computer's key in a second spelling for it (`sc_web_…`). A computer with both should use one entry: with two, a scheduled run can be split between them.

It posts to `/api/ingest` and `/api/heartbeat`. Only its fields are accepted ([src/collector.ts](src/collector.ts)).
Session titles and Claude Code's own total are checked and not stored. Names are cleaned as a dashboard cleans them:
secrets are blanked, and one that looks like a path or an address is left out. An odd value, such as a time ahead of the
clock, is corrected rather than refused, because the collector would stop there for good.

**Counting once.** Both senders take a response's ID from the transcript's `message.id`. The computer that sends it first
keeps it, so it is in the total once and under that computer in the split.

- The same prices give the same cost per skill as skill-costs. This app uses the main app's prices.
- The first run sends one session at a time. Past 120 sessions a minute it's told to wait, and the next run carries on.
- A quiet computer's collector says it's there every 12 hours, so it mostly shows "as of" rather than "live".
- It only has the transcripts still on the computer. History that only skill-costs' database has isn't moved.

## How it shares code

The message format, pricing and cost grouping are the main app's own files, bundled at build time. The list is in
[shared-files.txt](shared-files.txt), and a test fails if the build takes anything else from the main app.

Sender and receiver must use the same version of the format (now 4). If they differ, the sending dashboard says so on its
Computers page.

## Run it on one machine, with made-up data

You need Node 22.18 or newer (the container uses 24), pnpm, and a Postgres server used only for this.

```bash
cd web
pnpm install
pnpm build
# A password hash for trying it out. Choose your own password.
read -rs WEB_PASSWORD && export WEB_PASSWORD
export WEB_PASSWORD_HASH="$(node -e 'import("./src/password.ts").then(async m => console.log(await m.hashPassword(process.env.WEB_PASSWORD)))')"
export SESSION_SECRET="$(openssl rand -hex 32)"
export DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/mission_control_web
HOST=127.0.0.1 PORT=3232 pnpm start
```

Open http://127.0.0.1:3232, sign in, and add a computer on the Computers page. Then, in another folder, start a local
dashboard with a made-up Claude home and point it at the web app:

```bash
node scripts/demo/make-claude-home.mjs /tmp/demo-claude
MC_SYNC_ALLOW_LOCAL_HTTP=1 MC_CLAUDE_HOME=/tmp/demo-claude MISSION_CONTROL_DATA_DIR=/tmp/demo-data pnpm dev
```

`MC_SYNC_ALLOW_LOCAL_HTTP=1` lets the dashboard send over plain http to this computer. It is for testing only: any
program listening on that port gets the key.

In the dashboard: Computers, "Send from this computer", address `http://127.0.0.1:3232`, the key, Save, Sync now.

| Setting | Needed | What it is |
|---|---|---|
| `DATABASE_URL` | yes | Postgres. Anywhere but this machine, the connection is encrypted and the certificate checked |
| `WEB_PASSWORD_HASH` | yes | The password's scrypt hash. There is no default password |
| `SESSION_SECRET` | yes | At least 32 characters. Changing it signs out every browser |
| `PORT`, `HOST` | no | 8080 and 0.0.0.0 |
| `TZ` | no | Time zone for days and times, like `America/New_York`. UTC if unset |
| `MAX_ROWS_PER_COMPUTER` | no | 300,000. All computers together may keep twice that. There are size limits too: 120 MB each, 180 MB together |

## Tests

```bash
export TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/postgres   # it creates and drops its own databases
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm api:parity   # the main app's real sender against this app; needs `pnpm install` in the folder above too
# Also compares with skill-costs' own collector and report (needs python3 and psql; CI doesn't run this part):
SKILL_COSTS_DIR=/path/to/skill-costs pnpm api:parity
```

To see how a quiet computer looks, [tests/support/clock-server.ts](tests/support/clock-server.ts) runs the app with a clock
that can be moved. It isn't part of the built app.

## Sign-in and keys

- One password, made by the setup script and kept in the Mac's Keychain. The app gets only its hash.
- The sign-in lasts 30 days, in a cookie that scripts can't read and other sites can't send.
- To sign out everywhere: `node scripts/set-secrets.ts --project PROJECT --new-session-secret`, then deploy again.
- Wrong passwords: 5 for each address every 15 minutes, counted in memory. There's no limit for everyone together, because a
  stranger could use that to shut you out. The password is 192 random bits, so guessing it is hopeless. **Use only a
  password made by the script.**
- Each computer has its own key, which can only send that computer's updates. Only its hash is stored. Its second spelling,
  for the collector, is the same secret: cancelling or replacing the key ends both.

## Put it online

Done on 2026-12-22. These are the steps, for doing it again.
It uses the same services as Joe's other apps: Cloud Run (one instance, 512 MB, asleep when idle), a free Neon database and
Secret Manager. The service is called `mission-control-web`.

Once:

1. Check that GitHub Actions is on for the repository ([#27](https://github.com/joeflack4/mission-control-center/issues/27)). It ran
   this app's tests on its pull request.
2. Create a Neon project of its own and copy its **pooled** connection string.
3. Check that no service called `mission-control-web` exists in the Google project.
4. Create the account the app runs as:
   ```bash
   gcloud iam service-accounts create mission-control-web-runtime --project PROJECT
   gcloud iam service-accounts add-iam-policy-binding mission-control-web-runtime@PROJECT.iam.gserviceaccount.com \
     --project PROJECT --member serviceAccount:DEPLOYER_EMAIL --role roles/iam.serviceAccountUser
   ```
5. On the Mac: `node web/scripts/set-secrets.ts --project PROJECT`. It asks for the connection string without showing it,
   makes the password, keeps it in Keychain as `mission-control-web-password`, and puts the three secrets in Secret Manager.
6. Let that account read those three secrets and nothing else:
   ```bash
   for name in database-url password-hash session-secret; do
     gcloud secrets add-iam-policy-binding "mission-control-web-$name" --project PROJECT \
       --member serviceAccount:mission-control-web-runtime@PROJECT.iam.gserviceaccount.com --role roles/secretmanager.secretAccessor
   done
   ```
7. Check that the keyless sign-in from GitHub trusts this repository, on `main` only.
8. In the repository, add the secrets `GCP_PROJECT_ID`, `GCP_REGION`, `GCP_WIF_PROVIDER`, `GCP_DEPLOYER_SA`,
   `GCP_BUILDER_SA` and `GCP_RUNTIME_SA`, and the variables `WEB_TZ` and `WEB_DEPLOY` (`true`).

Then run the "Web app" workflow on `main`. Open the app, sign in, add a computer and give its key to the Mac's dashboard.

## Backup

The database holds session titles and short sentences about your work, so a backup is private. The Mac can send most of it
again, but only while its transcripts exist, and what other computers sent can't be made again from the Mac.

You need gcloud signed in, `pnpm install` done in `web/`, and `pg_dump` at least as new as the database's Postgres version
(the script says if it isn't). It looks in the folder in `PG_BIN`, then in Postgres.app, then on the `PATH`.
With Homebrew: `PG_BIN=/opt/homebrew/opt/postgresql@18/bin`.

```bash
node web/scripts/backup.ts --project PROJECT
```

This writes a file to `~/.mission-control-web-backups` (folder and files for you only), reads the file back, says how many
rows of each table it holds and keeps the newest 14. `--dir` and `--keep` change that. A folder in a code repository, in
iCloud Drive or in `~/Library/CloudStorage` is refused, but the script can't tell whether another one is copied to a cloud,
such as Documents. The database address is read from Secret Manager and never shown. The file isn't encrypted by itself:
FileVault on the Mac does that.

A database with no computers gives no file and an error. Older backups are not removed when the new one holds no sessions
and no responses, or less than half the rows of an older one, so that lost data can't push out the good copies.

To restore, create a new, empty database (in Neon), then:

```bash
node web/scripts/restore.ts ~/.mission-control-web-backups/mission-control-web-DATE.dump
```

It asks for the address of that database without showing it, and compares the row counts afterwards. The address needs a
host, a user and a database name. It refuses a database that has data. A restore changes everything or nothing. Restore only
files that the backup script made.

`--replace` replaces what is in a database of this app. It shows the host, the database name and the rows there now, and
asks you to type `yes`. **Make a fresh backup first.**

A restore cancels every computer key in the restored database, so that a key you cancelled after the backup can't work
again. Then do all of this, or something will be missing:

1. Point the app at the database: `node web/scripts/set-secrets.ts --project PROJECT`, then run the "Web app" workflow on
   `main`. This also signs out every browser. The password stays the same. If you restored into the database the app already
   uses, only deploy, so that it reads the database again.
2. On the web Computers page, choose **New key** for every computer **still in use** (not "Add"), paste the key into that
   computer's dashboard, Save and Sync now. A computer remembers what it has sent and won't send it again; saving a new key
   makes it start over. What is already there isn't added twice. Leave the others cancelled: a new key turns a computer
   back on.
3. Add again any computer you added after the backup was made, then turn sync on there.

What can't come back: anything other computers sent after the backup whose transcripts are gone, and the same for the Mac.
After a move to a new database, the old one still holds everything until you delete it in Neon. The Agent Tasks page may
show the list from the day of the backup until the next refresh and sync.

## What isn't tested

- `set-secrets.ts --new-password` and `--new-session-secret`. The first setup worked for real.
- One sending computer at a time on a real dashboard, on a Mac. A second one only with made-up updates and the sender's tests.
- A restore into Neon itself. A real backup from Neon was restored into a local database, and the app ran on it.
- A real phone. The pages were checked in Chrome at 390 and 1440 pixels wide.

## Limits worth knowing

- Skills joined under one name on a computer's dashboard are counted apart here: the names aren't sent. The same goes for
  names and scheduled tasks set up in skill-costs, and its cloud sessions (telemetry) aren't taken.
- The first page after the app wakes reads everything from the database. With a very large history that takes a few
  seconds and uses Neon's data transfer allowance.
- A full computer is refused new items, and its dashboard says so. Nothing is deleted by itself, and the app has no button
  for it: what a computer sent, a stolen key's included, is removed in Neon.
- The Agent Tasks page shows the last refresh of the computer that synced last. Only that computer's dashboard can refresh it.
  With no scripts here, the page can't remember which projects are closed.
- The rate limits start again when the app restarts.
- Totals on the Computers page show once another page has loaded them.

## Risks we accept

- **Stolen sign-in cookie:** works for up to 30 days, even after "Sign out" on that browser. A new session secret and a
  deploy end it.
- **Stolen computer key:** can add false data for that computer and keep the database awake until it's cancelled. It can't
  read anything or change another computer's data. Cancelling works even when the app can't load its content.
- **A flood of requests** can make the app slow, and adds some cost for requests and traffic. One instance is the most that
  runs. Set a [budget alert](https://console.cloud.google.com/billing/budgets): it warns but doesn't stop spending.
- **A stranger can't wake the database** without a real computer key, except at most once each time the app starts.
- **Whoever can merge to `main` can deploy,** changes merged from the original project included.
