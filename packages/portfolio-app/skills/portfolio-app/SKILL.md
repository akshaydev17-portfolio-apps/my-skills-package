---
name: portfolio-app
description: Bootstrap a new sub-app of the personal site (akshayprabhakant.com) — its Cloudflare Access app for the path, its D1 database id in backend/wrangler.jsonc, and its GitHub production environment secrets; or, for an app explicitly meant to be public, its D1 database, R2 bucket and Worker route `<prefix>*` with no Access step; or, for an app signed in by default with named public paths, a second Bypass-for-Everyone Access app on exactly those paths — and check that a path is behind Cloudflare Access. Use when asked to set up, bootstrap, onboard or wire a new sub-app or path of the site, put a path behind Access, set up a public sub-app, make some paths of a signed-in sub-app public (a public view, a landing page, static assets), create a sub-app's D1 database or R2 bucket, route a path to a sub-app's Worker, set a sub-app repo's deploy secrets, or add a login check that blocks deploys when a path is public. Also use for the site's pre-prod copy (preprod.akshayprabhakant.com): putting an app on pre-prod, writing or checking its `env.preprod`, its pre-prod D1 or R2 twins, seeding or migrating pre-prod, checking which commit is deployed, gating a release to prod, or rolling one back. And for feature switches in any app: adding one to `flags.json`, creating an app's switch stores, turning a switch on or off in pre-prod or live, the ready-for-release view, recording a release, and the release notes an app's page serves.
---

# Bootstrap a portfolio sub-app

Every sub-app of the site lives under its own path prefix (`/quiz`, `/graph`, …), in its own repo, deployed by that repo's CI. Before its first deploy it needs three things that used to be done by hand: a Cloudflare Access app guarding the prefix, its D1 database (and the id committed into `backend/wrangler.jsonc`, or the Worker config `--wrangler` names), and the repo's GitHub `production` environment with the deploy secrets. The bundled script does all three, idempotently, and prints the plan before changing anything.

The script is `scripts/portfolio-app.mjs`, next to this file. Run it with `node` (Node 20+); it is also the `portfolio-app` bin of the npm package `@akshaydev17/portfolio-app`.

## Inputs

- **Repo** — `owner/name` of the sub-app (e.g. `akshayDev17/graph-notes`).
- **Prefix** — the path it lives under (e.g. `/graph`). Refused: empty, `/`, and anything under ai-chat-archive's site-wide `/api`, `/_next` or `/vendors`.
- **Local clone** — a checkout of that repo; the D1 id is written into its `backend/wrangler.jsonc` (or the `--wrangler` file).
- **Worker config** — optional `--wrangler <path>`, a path inside the clone, for a repo whose Worker config is not `backend/wrangler.jsonc` (chief-of-staff's is `shell/wrangler.jsonc`). It replaces the default for the whole run: the D1 plan and write, the messages that name the file, and, with `--public`, the R2 and Worker-name reads. A path that leaves the clone is refused. Pass it on the plan and on `--apply` alike.
- **Access variables** — optional `--access-vars` (never with `--public`): `--apply` also sets the GitHub `production` variables `ACCESS_AUD` (the sign-in app's AUD tag) and `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`). Add it only when the user asks or the app's CI reads them; the plan lists both lines, and a variable already equal is skipped.
- **D1 name** — optional; by default the `database_name` of the entry still holding a placeholder: `REPLACE_AFTER_d1_create` or `00000000-0000-0000-0000-000000000000`.
- **Public or private** — private (behind Access) unless the user explicitly says the app is public. Never choose public yourself, from the repo being public, the path, or anything else. Public adds `--public`.
- **Public paths of a private app (mixed)** — only the paths the user names, each as `--public-path <path>` (repeatable): `/<prefix>` itself, `/<prefix>/` (exactly the prefix's trailing-slash path; `/time-track` and `/time-track/` are different paths to Access; accepted only alongside `/<prefix>`, so pass both or the plan is a conflict), an exact path under it, or `<dir>/*`. Never add one the user did not name, never widen one (`/graph/api/public/*` must not become `/graph/api/*`), and never pass `--public` with them. Paths outside the prefix, `/<prefix>/*` and any other empty segment (`/<prefix>/x/`, `/<prefix>//`) are refused. A path without `/*` is meant to be public on its own: Cloudflare lets its children inherit its Bypass, so the script adds a narrowing `<path>/*` to the Allow app for each such path (none for `/<prefix>` or `/<prefix>/`, whose children the Allow app's `<prefix>/*` already covers), checks that a path under it still asks for sign-in, and stops if it does not. To make one more path public on an app that already has its public app, re-run with the full list plus the new path: the script adds only that destination to `<repo name> (public)`.

One-time machine setup (config file and the two keychain entries) is in the package README. If `bootstrap` reports a missing config or keychain entry, point the user there; never ask them to paste a token into the conversation.

## Steps

1. **Plan.**
   `node scripts/portfolio-app.mjs bootstrap --repo <owner/name> --path /<prefix> --clone <clone dir>`
   (add `--public` only for an app the user said is public, or one `--public-path` per public path the user named). This reads only. Each line is `✓` exists, `+` will be created, `-` will be deleted (only a public app's old Worker routes, replaced by `<prefix>*`), `!` a warning (for `--public`, that the path will be reachable by anyone), `·` information, `✗` conflict.
   *Done when the plan is printed and shown to the user verbatim.*

2. **Resolve conflicts (`✗`) by hand.** Exit code 2 means a conflict: an Access app that overlaps the prefix without matching it, an Access app or Access redirect on a path planned as `--public`, for `--public-path` an app other than `<repo name> (public)` already holding a listed path, a Bypass app opening more of the prefix than the list, an Allow app holding something unexpected or unable to take its narrowing destinations, a `<repo name> (public)` holding some of the listed paths but unable to take the rest, or `--public-path /<prefix>/` listed without `--public-path /<prefix>`, a Worker route that reaches into the prefix and is not the app's own, a clone of the wrong repo, an ambiguous `wrangler.jsonc`, a setup token missing a permission (the line names it; the user adds it in the Cloudflare dashboard), or a missing deploy-token keychain entry. The script will not apply while one stands. Report it; do not work around it, never remove an Access app to make `--public` pass, and never edit, remove or move a destination out of an existing app to make `--public-path` pass. The script's own `+ add narrowing destination(s) … to "<app>"` line is the one change it makes to an existing Allow app; it only shrinks what is public. Its `+ add public destination(s) … to Bypass app "<app>"` line is the one change it makes to an existing public app, and it adds only the paths the user named.
   *Done when a re-plan shows no `✗`.*

3. **Get explicit approval for the exact plan, then apply.** Creating a policy, an Access app or a public route changes who can reach the site, so `--apply` runs only after the user approves the printed plan in this conversation. Then re-run the same command with `--apply`. It creates the `+` lines in order. For a private app it first waits until the prefix redirects to `<team>.cloudflareaccess.com`, and stops with an error before touching anything else if it never does. For a mixed app it creates the Allow app with its narrowing destinations (or adds the missing ones to the existing Allow app), then the Bypass app (or adds the newly listed paths to the existing one), and waits until the private paths redirect and every listed public path answers signed out; the plan's "who answers" lines show which app covers each destination, the narrowing ones included. The private paths include `/<prefix>/portfolio-app-verify`, `/<prefix>/api/portfolio-app-verify` and a child of each public path listed without `/*`, and they now pass because of the narrowing destinations (for `/<prefix>/`, because of the Allow app's `<prefix>/*`, which the docs do not promise). If the error still names such a child (`<path>/portfolio-app-verify answered … not behind Access`), Cloudflare is letting the children of that exact path through despite the narrowing: both Access apps now exist and that path's children are public. Report it to the user at once and do not continue or change any Access app yourself; what to do next is their decision. **Only a run that adds `/<prefix>/` takes anything out again** (the plan's `<prefix>/<child>` line says whether this run does): if its wait fails, the script removes exactly `<domain>/<prefix>/` from the public app it added it to, keeps everything else that app holds (the bare `<domain>/<prefix>` always among it), deletes no app, then checks again without `/<prefix>/` and reports both; the run still exits 1. If a private path that asked for sign-in before `/<prefix>/` was added answers signed out, it does this at once rather than waiting. Report the error to the user verbatim: the first part says what failed, then `Rollback: removed <domain>/<prefix>/ from Bypass app "<name>", which keeps …` says what was removed, and the last part (`Without /<prefix>/ listed, …`) whether the site passes the check without it. The same removal runs if the write that adds `/<prefix>/` to the existing public app fails, since a write can go through and still fail. Do not re-run `--apply` or change any Access app yourself to get past it; what to do next is their decision. If the error says taking it out failed, `nothing was removed`, `it still holds it`, that the app now guards something other than expected, or (for a new public app) that the app `may exist all the same`, tell the user at once that paths under the prefix may still be public and that the app needs checking in the Zero Trust dashboard now. For a public app there is no Access wait; whenever `<domain>/<prefix>*` exists or the run creates it, it waits until `/<prefix>?portfolio-app-verify=1` answers as `/<prefix>` does (or redirects into the prefix) and `/<prefix>portfolio-app-verify` still comes from the origin (GitHub Pages), and only then deletes the Worker's old `<domain>/<prefix>` + `<domain>/<prefix>/*` (the `-` lines). If that check fails it deletes nothing, keeps `<domain>/<prefix>*` in place (the error says whether this run created it) and stops before GitHub; report the error verbatim. A re-run checks again, so it cannot end `done` while the check fails. An error naming `/<prefix>portfolio-app-verify` means the app's Worker does not pass outside paths to the origin (see below): the fix is in the app's repo, not a route change. If the plan said the Worker is not deployed yet, the route comes from a re-run after its first deploy.
   After the Access check passes, the run prints `AUD tag of Access app "<name>" (created|found): <tag>` for each Access app it created or found (the sign-in app, and the Bypass app of a mixed app); plan lines for apps that already exist end in `(AUD <tag>)`. The tag is the audience the app's Worker checks Access tokens against and is not a secret; give it to the user, who sets it in the app's Worker config. If a line says the tag was not in Cloudflare's answer, tell the user to read it from the app in the Zero Trust dashboard rather than guessing.
   *Done when the run ends with `done` (and, for a public app, a re-run after the first deploy shows the route `<domain>/<prefix>*` `✓` and no `-` line).*

4. **Commit the `wrangler.jsonc` change through the repo's normal delivery path.** The script edits the clone and never commits. The diff is one line: the placeholder replaced by the database id (in the file `--wrangler` named, if given).
   *Done when the change is on a branch headed for review.*

5. **Private apps only: gate the deploy on the login check.** Skip this for a public app; `verify` fails on a public path by design. The first step of the repo's deploy job should be:
   `npx -y @akshaydev17/portfolio-app@0.1.0 verify --domain akshayprabhakant.com --team shiny-moon-6b37 --path /<prefix>`
   (or `node <path>/portfolio-app.mjs verify …` until the package is on npm). It needs no secrets and exits non-zero unless both `/<prefix>` and a path under it redirect to Access. For a mixed app, add the same `--public-path` list (`/<prefix>/` included, if it is listed): then the private paths (`/<prefix>/api/…` and a child of each public path listed without `/*` among them) must redirect and each public path must answer signed out. A public path answering a bare 403 fails; that may be bot protection rather than Access, so check it in a private browser window.
   *Done when the deploy workflow runs `verify` before any deploy step.*

## The app's Worker route and its pass-through

A Cloudflare Worker route matches the whole URL, query string included, and a pattern cannot contain a query, so the exact route `<domain>/<prefix>` never matches `/<prefix>?<query>`: that request falls through to the zone's origin (GitHub Pages, a 404). The one pattern that matches it is `<domain>/<prefix>*`, which every app's Worker gets — from `--public` here, and in the app's own `frontend/wrangler.jsonc` (`"routes": [{ "pattern": "<domain>/<prefix>*", "zone_name": "<domain>" }]`) for the others. `<prefix>*` also matches siblings such as `/<prefix>foo` and `/<prefix>.html`, so the app's Worker must return `fetch(req)` untouched for every path that is neither `/<prefix>` nor under `/<prefix>/` (the README has the snippet). `bootstrap --public --apply` checks both for a public app. Access does not change with it: an Access app keeps exactly `<domain>/<prefix>` and `<domain>/<prefix>/*`, which already cover `/<prefix>?<query>`; `<prefix>*` there would put `/<prefix>foo` behind sign-in.

## Pre-prod: every change runs on a private copy of the site first

The site has a second copy at `preprod.<domain>` (for this site, `preprod.akshayprabhakant.com`). Every app has a twin there, built from the same commit and the same config as the live one. A merge to `main` deploys to pre-prod; a release then moves one commit that passed there to prod. The base below is the same for every app, so an app has nothing to design, only a short list to fill in. The README's "Pre-prod" section has the detail behind each line here.

### The contract every app follows

**Names are derived, never chosen.** Nobody picks a pre-prod name, and the tool takes no flag for one:

| thing | live | pre-prod |
|---|---|---|
| hostname | `<domain>` | `preprod.<domain>` |
| wrangler environment | top level | `env.preprod` |
| Worker | `<name>` | `<name>-preprod` (wrangler appends it) |
| route | `<domain>/<path>` | `preprod.<domain>/<path>`, the same path |
| D1 database, R2 bucket, service binding | `<x>` | `<x>-preprod` |
| GitHub environment | `production` | `preprod` |

**One sign-in app guards the whole pre-prod hostname.** Nothing on pre-prod is public, whatever the app is in prod. No app gets an Access app of its own there: a second app on any path of that host would decide who gets in on its paths. Machine checks pass the gate with the service token `preprod-checks`, which never expires and is attached to that one app only.

**Each `wrangler.jsonc` states its whole pre-prod environment.** Wrangler copies `routes`, `triggers`, `workers_dev` and `preview_urls` from the top level into an environment that does not state them, and copies no binding and no var. So an `env.preprod` that says nothing deploys a Worker holding the live routes and the live cron. `check-env` refuses a config unless `env.preprod`:

- exists (C1);
- states `routes`, all on `preprod.<domain>`, one for each live path and no other (C2); only `site-shell` holds the bare hostname, as a Custom Domain;
- states `"workers_dev": false` and `"preview_urls": false` (C3);
- states `triggers`: `{ "crons": [] }`, or live crons the user has named for pre-prod with `--allow-cron` (C4);
- restates every binding and every var the top level has, under the same binding names, pointing at the twins: `<db>-preprod` with an id of its own (no live id of any config in the repo) and the same `migrations_dir`, `<bucket>-preprod`, `<service>-preprod` (C5);
- has no var that names the live hostname (C6);
- limits any `send_email` binding to named destination addresses (C7);

and the top level names no `-preprod` resource (C8). A config key the check has no rule for is refused, not waved through.

**Three workflows per repo, the same shape everywhere.** `ci.yml` (tests and `check-env`; on a push to `main` it calls `deploy.yml` for `preprod`), `deploy.yml` (inputs `environment` and `sha`; one job per Worker group with `environment: <environment>`, jobs chained with `needs:`), `release.yml` (runs the release gate in a job with `environment: production`, then calls `deploy.yml` for `production`). The steps of a deploy job, in this order, for both environments:

1. its own guard: `production` only for a commit on `main` that passed the release gate; `preprod` only from `main`
2. `check-env`
3. `check-access` (through the Cloudflare API, before any deploy step)
4. `migrate`, if the app has D1
5. the app's own build and `wrangler deploy [--env preprod] --tag <full commit sha> --message <full commit sha>`, API Worker before frontend
6. `verify-deploy`
7. the app's smoke check, given a base URL; in `preprod` it sends the service token, and without one it is reported as skipped, never as passed
8. in `preprod` only, for an app with a switch store: `flags-record-check` with the commit and which checks passed (below, "The recorded check")

Steps 2, 3, 4, 6 and 8, the release gate, `seed`, `status` and `rollback` are actions in this repo, so a deploy job runs the tool with no install: `uses: akshaydev17-portfolio-apps/my-skills-package/actions/<command>@v2.0.0`. Name the full version, the same one on every line, and never a moving tag such as `@v1` or `@v2`: a version is a fixed tag that this repo's release workflow cuts when the owner says to cut it, it can never be moved or deleted afterwards, and Dependabot proposes each new one to the app as a pull request (`v1.0.0` has no `flags-check` and refuses any `FLAGS` binding; what an app needs before it moves to `@v2.0.0` is in the README, "Moving an app from version 1 to version 2"; the recorded check, `rollback --broken` and `flags-record-check` come with the version after it, "Moving an app from version 2 to version 3"). `check-env` takes no Cloudflare token (it reads the repo's two GitHub environments with the job's own GitHub token) and `flags-check` takes none at all; the others take the deploy token as an input (`cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}`), never from this machine.

**No job but `deploy.yml`'s declares `environment: preprod`.** GitHub records a deployment for every job that names an environment, and the release gate reads the newest `preprod` record of the commit. The gate job under `preprod` would read its own unfinished record and never pass; a `seed`, `status` or `rollback` job there would add a `success` that hides a failed deploy. The gate job uses `environment: production`; run the others from this machine, or in a job with `environment: production`.

**What an app supplies**, and nothing else:

1. an `env.preprod` in each `wrangler.jsonc` that passes `check-env`;
2. its build and deploy steps in `deploy.yml`, honouring `environment`, with `--tag`;
3. a smoke check that takes a base URL;
4. optionally `preprod/after-seed.sql`: statements run on the pre-prod copy after each seed, for rows that must not survive the copy (stored keys, tokens). It runs at prod's schema level, before any pending migration, so it may name only tables and columns prod already has: statements for a new table go in after its migration is released to prod and before the next seed, and statements for a dropped table come out at the same point;
5. for everything that reaches outside (email, another service, a cron): off in pre-prod, or pinned to the owner;
6. optionally `preprod/secrets.json`: its pre-prod Worker secrets by config path, each marked `"generate"` (32 random bytes), `"allowed-emails"` (the config's sign-in list) or `"owner"` (only the owner has the value; the tool reports it and never sets it). No secret is ever copied from prod.

### Commands

All take `--env preprod` or `--env production` where both make sense. Only the first two read the setup token; every other one works with the narrow deploy token (from `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in a job, from the keychain and the config on this machine).

| command | what it does |
|---|---|
| `bootstrap-site --env preprod [--apply]` | Once for the site: the whole-host sign-in app, then the service token and its Service Auth policy on that app only. The token's secret goes to the keychain. |
| `bootstrap --env preprod --repo <owner/name> --clone <dir> [--access-vars] [--apply]` | An app's twins: D1 and R2 found or created, the D1 id written into `env.preprod`, the GitHub `preprod` environment with the deploy credentials and the service token, the secrets of `preprod/secrets.json`. It also restricts the GitHub environments `preprod` and `production` to jobs from `main`, and, for a repo with a `flags.json`, plans the pre-prod switch store. Creates no Access app. |
| `check-env [--path /<prefix>…] [--allow-cron "<expr>"…] [--repo <owner/name>]` | The config rules above, and the rule for the `FLAGS` key-value binding (each environment its own store). Reads files only, unless `--repo` is given: then it also asks GitHub whether `preprod` and `production` take jobs from `main` only, and fails when either does not. The `check-env` action passes the repo by default. `--path` gives the live prefixes of a Worker whose routes are attached outside its config (a `--public` app). |
| `check-access --env <env>` | The sign-in layout, asked of the API. `preprod`: one app over the whole host, no Bypass, nothing else on the host. `production`: one `--path /<path>` with `--protected-path`, `--public-path` or `--public` describing the app. |
| `migrate --env <env>` | Pending D1 migrations: restore point, apply, foreign-key check (also when nothing is pending), row counts per table. In `preprod` a pending migration first refreshes the database from prod, so it runs on today's data. |
| `seed --env preprod` | Replaces each pre-prod database with a copy of prod, checks the copy (tables, rows per table, foreign keys), then runs `preprod/after-seed.sql`; if any of that fails, the copy is emptied again. Prints counts only. When the export, the import or `after-seed.sql` fails it also prints wrangler's error reason with its SQLite or D1 code, never statement text, with the token and account id masked; without such a reason, or when a query that drops, counts or checks the copy fails, only that the output is withheld. |
| `verify-deploy --env <env> --sha <commit>` | Exit 0 only when Cloudflare says every Worker of the app runs that commit. |
| `status --env <env>` | The commit each Worker runs. |
| `release-gate --repo <owner/name> --sha <commit>` | Exit 0 only when the commit is on the default branch, GitHub's newest `preprod` deployment of it succeeded, and every pre-prod Worker runs it now. |
| `rollback --env <env> --to <commit> [--apply]` | Each Worker back to the version deployed from that commit, in the order of `--wrangler`; nothing changes if any Worker has no such version. Data is not rolled back. It touches no switch. |
| `rollback --env production --to <commit> --broken "…" --seen <…> --by <name> [--apply]` | A broken live release: the same rollback, which never waits for the switch store, then one write to the live switch store that switches off every switch that was not on when that version was last live, records the rollback and withdraws the notes recorded since, then the after-report. It turns nothing on. |
| `verify --env preprod [--path /<prefix>]` | Exit 0 only when the pre-prod hostname redirects to Access, signed out. Run it from this machine, not from CI. |

`bootstrap` and `verify` without `--env` are the live site's commands and behave as the sections above describe. One step was added to that `bootstrap`: it restricts the GitHub environment `production` to jobs from `main` (its own block in the plan, sent last by `--apply`; an environment with reviewers or a further branch is left for the user to set by hand, with a `!`).

### Putting an app on pre-prod

1. **The site's part exists.** `check-access --env preprod` exits 0. If it does not, the whole-host sign-in app is missing: show the user the plan of `bootstrap-site --env preprod` and apply it only with their approval of that plan. *Done when `check-access --env preprod` exits 0.*
2. **Plan the twins.** `bootstrap --env preprod --repo <owner/name> --clone <dir>`; show the plan verbatim. Every name in it ends in `-preprod`; if one does not, stop and report it. *Done when the plan is shown and has no `✗`.*
3. **Apply with the user's approval of that plan.** Re-run with `--apply`. It prints each new D1 id. *Done when it ends with `done`.*
4. **Write `env.preprod`** in each `wrangler.jsonc`, with the ids from step 3, and the app's `preprod/` files if it needs them. *Done when `check-env` exits 0 in the clone.*
5. **Add the three workflows**, in the step order above. *Done when a pull request holds steps 4 and 5 together and CI runs `check-env` on it.*
6. **After the first pre-prod deploy:** re-run step 2 with `--apply` if the plan lists secrets waiting for the Worker, and have the user set each `owner` secret with the `wrangler secret put` line the plan prints. If any secret was set, either way, re-run the pre-prod deploy of the same commit: setting a secret makes a new Worker version with no commit tag, and if Cloudflare serves it at once (not verified), `status`, `verify-deploy` and the release gate no longer see the commit. Then `verify --env preprod --path /<prefix>` from this machine and `status --env preprod`. *Done when both pass and every Worker shows the merged commit.*

**A release to live runs only on the owner's explicit word for that release** (the rule since 2026-12-29). The gate passing means a commit may be released; it never starts one. When pre-prod's commit is ready, print `flags report`, send it as the ready-for-release message, and stop. Run `release.yml` with the commit only after the owner says so, then record it with `flags release` (below).

**A release that is broken in live is rolled back at once and reported after.** Broken means one of two things: someone could do or see this correctly before the change and cannot now; or something has become visible or been sent that must not be. Then `rollback --env production --to <the last released commit before it> --broken "<what broke>" --seen <the address or check output> --by <name>`: print the plan, apply it without waiting for approval, and send the owner the after-report it prints, word for word, at once. With `--broken` and `--seen` the command also switches off every switch that was not on when that version was last live, records the rollback, and takes the notes of the release that went away off the public page, so nothing is run after it. It needs no word because it only ever returns to a version the owner already approved and turns nothing on. A rollback for any other reason, or to any other version, is the plain `rollback` and waits for the approval of its plan. Unfinished-looking, slow or disliked is not broken and waits for the owner's word.

The GitHub environments `preprod` and `production` take jobs from the `main` branch only. `bootstrap --env preprod` sets both, the live `bootstrap` sets `production`, and `check-env --repo` fails without it.

## Feature switches: merge unfinished work switched off

An unfinished feature is merged to `main` behind a switch that is off, so `main` stays releasable. The owner judges it on pre-prod with the switch on there, and it goes on in live only on the owner's word, by name, and only after a check of it on pre-prod, switched on, is recorded for the commit live runs. The README's "Feature switches" section has the contract; this is the working order.

| command | what it does |
|---|---|
| `flags check` | For the app's CI (action `flags-check`): refuses a malformed `flags.json`, an unknown dependency, a cycle, a reused name, a switch read but not declared, one declared but never read. No token. |
| `bootstrap [--env preprod] --flags-only --repo <owner/name> --clone <dir> [--apply]` | Plans or creates the app's switch store for that environment (`<repo>-flags`, `<repo>-flags-preprod`) and says which token lacks `Workers KV Storage: Edit`. |
| `flags status --env <env>` | Every switch: on or off, since when, what holds it off. Reads only. |
| `flags on --env <env> --flag <name>… --by <name> [--word "…"]` | Turns switches on. Live needs `--word`, the owner's words, quoted, and every switch that would go on named, one that was only held off included. Live also needs, for each switch, a check recorded on pre-prod for the commit live runs, made while that switch was on there. |
| `flags record-check --env preprod --sha <commit> --checked "<which checks passed>" --by <name> [--run <address>] [--flag <name>]…` | Records in pre-prod's store that the checks passed at that commit, with the switches pre-prod served as on. Refuses unless pre-prod runs that commit and, with `--flag`, each named switch is on there. It runs no check itself and turns nothing. |
| `flags off --env <env> --flag <name>… --by <name> [--word "…" \| --broken "…" --seen <…>] [--with-dependants]` | Turns switches off. Live needs `--word`, or `--broken` and `--seen` for something broken. |
| `flags report` | What a release of pre-prod's commit would do to live: the text of the ready-for-release message. It splits the merged changes into "not behind a switch" and "behind a switch", by a line `Flag: <name>` or `Flag: none (<why>)` in each commit message (no line counts as not behind one), and says which features have no recorded check. Reads only. |
| `flags release --env <env> --sha <commit> --by <name> [--word "…"] [--note "…"]… [--flag <name>]…` | After a release ran: records the commit, the approved one-line notes and the switches turned on with it. |
| `flags rolled-back --env <env> --to <commit> --by <name> [--word "…" [--flag <name>]… \| --broken "…" --seen <…>]` | After a plain `rollback` ran (`rollback --broken` records itself): records that an earlier recorded release is live again and withdraws the notes of the releases after it. It rolls nothing back itself. |
| `flags withdraw-note --env <env> --note "…" --reason "…" --by <name>` | Takes one mistyped or wrong note off the release-notes page; the record keeps it with the reason. |
| `flags notes --env <env>` | What the app's release-notes page serves. |
| `flags log --env <env> [--entry <id>]` | The flips, recorded checks, releases, rollbacks and withdrawn notes; one entry's after-report. |

**Adding a switch to an app.**

1. Add the entry to `flags.json` (name, `description` for the owner, `release_note` for visitors, `"default": "off"`, `depends_on`, `added`, `pr`) and wrap the new code in `await flags(env).getBooleanValue("<name>", false)`. The old side stays and keeps working. Write a line `Flag: <name>` in the commit message of every change that is wholly behind the switch, and `Flag: none (<why>)` in one that is not: exactly that form, at the start of a line, one switch a line, in every commit of the branch (a squash with one commit that lacks it counts as not behind a switch). `flags report` sorts the release's changes by it. The line must be in the commit that lands on `main`; squash-merge the pull request, and where a repo's squash takes the commits' messages (both existing apps are set that way), a line that is only in the pull request's description is lost. *Done when `flags check` exits 0 in the clone.*
2. Merge it. Nothing changes anywhere: the switch is off. *Done when pre-prod runs the commit and `flags status --env preprod` lists the switch as OFF.*
3. Turn it on in pre-prod: `flags on --env preprod --flag <name> --by <name>`. If the owner does not like it, turn it off, change it and repeat; or scratch it (the owner's word, then a pull request that removes the code and moves the entry to `retired`). *Done when the owner has seen it on pre-prod.*
4. **The recorded check.** With the switch on in pre-prod, run the app's hosted checks against pre-prod again, and when they pass: `flags record-check --env preprod --sha <the commit pre-prod runs> --flag <name> --checked "<which checks passed>" --by <name>`. Do it before pre-prod moves to a newer commit: a record can only be made for the commit pre-prod runs now, and the live turn-on needs one for the commit live runs. Never record a check that did not run or did not pass, and never record it to get past a refusal. *Done when it prints "the check of … is recorded" and names the switch as covered.*

**Releasing, and turning a switch on in live.**

1. `flags report`. Send its text, word for word, and stop. If it says `WOULD GO ON`, the release itself turns that feature on in live: run the release only if the owner's words name that feature. If it says a feature has no recorded check, do step 4 above first, or tell the owner that it cannot be turned on with this release. *Done when the owner has answered.*
2. The owner's sentence may name the release and switches ("release it and turn on mp-attendance"). Run `release.yml` for the commit only if the sentence releases it. *Done when `verify-deploy --env production --sha <commit>` exits 0.*
3. `flags release --env production --sha <commit> --by <name> --word "<the owner's sentence>" --note "<each approved line>" --flag <each switch the owner named>`. A switch the owner did not name is not passed. It refuses a named switch that has no recorded check for the commit (step 4 above): record the release without that `--flag`, tell the owner the switch is still off and why, and turn it on with `flags on` once the check is recorded. A switch that was already stored as on in live and came on with the release (`WOULD GO ON`) needs its record too, and leaving out its `--flag` is refused as well: without the record, switch it off in live first (`flags off --env production`, with the owner's word, or `--broken` if it is broken), then record the release. The command refuses if the release turned on a feature that is not named (`WOULD GO ON` in the report): pass it with `--flag` only if the owner named it, else switch it off first, or roll the release back when its switch is gone. If the notes lack the line of a feature whose switch was removed, give the approved line as a `--note`. *Done when it prints "the release … is recorded" and `flags notes --env production` shows what the owner approved and nothing else.*

**Something a switch turned on is broken in live.** `flags off --env production --flag <name> --by <name> --broken "<what broke>" --seen <the address or check output>`. It switches off what depends on it too and prints the after-report: send that to the owner at once. If it refuses because the switch was removed and its feature kept, the release itself is what is broken: roll it back (above). *Done when `flags status --env production` shows it OFF and the owner has the report.*

**After `rollback --broken`.** Nothing more is run when it ended with `done`: the switches are off, the rollback is recorded, the notes are withdrawn. Send the after-report and check `flags status --env production` and `flags notes --env production` against it. If it ended with "the switch store was NOT written", the Workers are rolled back and the store is not: run the `flags off … --broken` and `flags rolled-back` lines it printed, at once. If it ended with "the switch store could NOT be read", the Workers are rolled back and which switches are on is unknown: send the report, put right what the error names, and run the same `rollback --broken … --apply` again before any other `flags` command. Run the same command again too when it says a Worker was NOT rolled back or that live could not be confirmed. It exits 1 in each of these cases. If it said the release record has never seen the commit, withdraw the notes of the release that went away one by one with `flags withdraw-note`. *Done when the owner has the report and the two views agree with it.*

**After a plain rollback of live** (one the owner asked for). Do these in order, at once:

1. `flags status --env production`. Switch off, with the owner's word, any switch whose feature the older code does not finish. *Done when none is left on.*
2. `flags rolled-back --env production --to <commit> --by <name>` with `--broken "<what broke>" --seen <…>`, or `--word "<the owner's words>"` when the owner asked for the rollback. If it refuses because a switch came on with the older code, switch that one off first, or pass it with `--flag` and the owner's words for it, which also needs its recorded check for that commit; without one, switch it off first. If it says the record has never seen the commit, withdraw the notes of the release that went away one by one with `flags withdraw-note`. *Done when `flags notes --env production` shows no note of the release that went away.*

When a fixed release goes out later, its `flags release` serves only its own notes: a note of the withdrawn release that is true again is given again as a `--note`, approved like any other.

### Never, with switches

- Never pass `--word` with words the owner did not say, and never turn on in live a switch the owner did not name. A dependency is named by the owner like any other switch.
- Never use `--broken` for something that is not broken by the two questions above.
- Never remove a switch, or its entry from `flags.json`, without the owner's word. `flags report` lists candidates; it is the owner's call.
- Never edit a store by any other means (the dashboard, `wrangler kv`): the log would not show it, and the release notes could keep a line they should have lost. A wrong note goes with `flags withdraw-note`.
- Never run a `flags` command that writes from a GitHub job that declares the `preprod` or `production` environment. The one exception is `flags-record-check` as the last step of the pre-prod deploy job itself; it is never a job of its own.
- Never record a check (`flags record-check`) for checks that did not run or did not pass, and never pass `--broken` to `rollback` for something that is not broken by the two questions.
- Never bind `FLAGS` in one environment to the other environment's store to make something work.
- Never run `bootstrap --flags-only --apply` without the user's approval of the plan it will carry out.

To undo a release that is not broken, the owner decides; the command is `rollback --env production --to <the previous commit>` without `--broken`, plan first, then `flags rolled-back`.

### Never, on pre-prod

- Never run `bootstrap-site --apply`, `bootstrap --env preprod --apply` or `rollback --apply` without the user's approval of the plan it will carry out. The one exception: a release that is broken in live, by the two questions above, is rolled back at once to the last released version with `rollback --broken`, and reported after with the report it prints.
- Never create an Access app on a path of the pre-prod hostname, and never add a Bypass policy to the whole-host app.
- Never make `check-env` pass by pointing `env.preprod` at a live database, bucket, service or hostname, and never pass `--allow-cron` for a cron the user did not name.
- Never copy a secret from prod, and never put the setup token or the service token's secret into a file, a log or the conversation.
- Never run `seed` or `migrate` against anything but the derived twin; the tool refuses, and that refusal is not something to work around.
- Never attach the service token to a live Access app.

## Never

- Never run `--apply` without the user's approval of the plan it will carry out. The one exception is `rollback --env production --broken … --seen … --apply` for a release that is broken in live, by the two questions under "Pre-prod", back to the last released version: at once, reported after.
- Never print, log or echo a token. The script reads them from the keychain itself.
- Never give GitHub the setup token; only the narrow deploy token goes into `CLOUDFLARE_API_TOKEN`.
- Never widen an Access app beyond `<domain>/<prefix>` and `<domain>/<prefix>/*`, or a Worker route beyond `<domain>/<prefix>*`, whose Worker passes every path outside the prefix to the origin.
- Never pass `--public` unless the user explicitly asked for a public app.
- Never pass a `--public-path` the user did not name, or a wider one than they named.
