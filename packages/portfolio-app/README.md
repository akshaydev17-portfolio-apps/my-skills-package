# @akshaydev17/portfolio-app

Set up a new sub-app of the personal site in one command, and check from CI that its path is
behind Cloudflare Access before every deploy. A sub-app meant for everyone can instead be set up
as a public app with `--public`, which skips Access and gives it an R2 bucket and the Worker
route `<domain>/<prefix>*`.
A sub-app that is signed in by default but has a few public paths is a mixed app: name each
public path with `--public-path`, and it gets a second Access app whose destinations are exactly
those paths. A path listed without a final `/*` is meant to be public on its own, so its Allow
app also gets a narrowing `<path>/*` that keeps the paths under it behind sign-in, and they are
checked to still ask for it.

It also holds the part of the site's pre-prod copy that is the same for every app (the
[Pre-prod](#pre-prod) section): the twins of an app's resources, a check that a pre-prod Worker
config cannot touch anything live, the D1 migrate and seed steps, and the reading of which
commit each Worker runs that gates a release and drives a rollback.

And it holds the shared part of feature switches (the [Feature switches](#feature-switches)
section): the `flags.json` an app declares its switches in, the check its CI runs, a key-value
store for each app and environment, [their daily backup](#the-backup-of-the-switch-stores), the commands that turn a switch and record on whose word, the record that a switch passed its
checks on pre-prod before it goes on in live, the view the owner reads before a release, the
rollback of a broken release with its switches and its report, the record behind each app's
release-notes page, and the OpenFeature provider an app's Worker reads switches through.

Ships one skill (`skills/portfolio-app/SKILL.md`) and the script it drives
(`skills/portfolio-app/scripts/portfolio-app.mjs`), which is also the package's `portfolio-app`
bin, so it runs with or without an agent. Works with Claude Code, Codex, Gemini and DSH; the
`lib/` + `cordis.patch.yml` pairing is DSH's mounting glue only. Node 20+, no dependencies.

## `bootstrap`

```sh
portfolio-app bootstrap --repo <owner/name> --path /<prefix> [--public | --public-path <path>…]
                        [--d1 <name>] [--clone <dir>] [--wrangler <path>] [--access-vars] [--apply]
```

A prefix may have several segments (`/work/election-atlas`). Without `--public`, four steps,
each one only filling in what is missing:

1. **Cloudflare Access.** Find or create one reusable *allow* policy named
   `portfolio-app sign-in` that includes the config's `allowedEmails`. Then find or create a self-hosted Access
   app whose destinations are exactly `<domain>/<prefix>` and `<domain>/<prefix>/*`, attached to
   that policy. With `--apply`, it then waits until the path redirects (3xx) to
   `<team>.cloudflareaccess.com/cdn-cgi/access/login/…`, and stops before touching D1 or GitHub
   if it never does.
2. **D1.** Find the database by name or create it, then write its id into the clone's
   `backend/wrangler.jsonc`, replacing the placeholder `REPLACE_AFTER_d1_create` or
   `00000000-0000-0000-0000-000000000000` held by a `database_id` in the top-level
   `d1_databases` (comments are preserved, and so is an all-zero id in any other field, such
   as a KV namespace's `id`, or in a nested section such as `env.preview.d1_databases`). The
   edit is a one-line diff. The commit is left to the repo's normal delivery path. `--clone`
   defaults to the current directory, and its `origin` must be `--repo`. `--d1` defaults to the
   `database_name` of the entry that holds the placeholder. Entries holding either placeholder
   for one database are replaced together; entries naming several databases are a conflict.
   `--wrangler <path>` names the Worker config when it is not `backend/wrangler.jsonc`, say
   `--wrangler shell/wrangler.jsonc`: a path inside `--clone` (an absolute one, or one that
   leaves the clone, is a usage error, exit 2). It replaces the default for the whole run:
   the D1 step's plan and apply, the "already carries the database_id" check, the write, every
   message that names the file, and, with `--public`, the reads of `r2_buckets` and the Worker
   `name`, which come from the same file. Without it nothing changes.
3. **GitHub.** Create the repo's `production` environment and set `CLOUDFLARE_API_TOKEN` (the
   narrow deploy token) and `CLOUDFLARE_ACCOUNT_ID` through `gh`. Secret values go to `gh` over
   stdin, never in argv. With `--access-vars` (off by default, so existing apps and re-runs
   change nothing; not allowed with `--public`, which has no Access app) it also sets two
   non-secret *variables* in that environment: `ACCESS_AUD`, the sign-in Access app's AUD tag
   (never the Bypass app's), and `ACCESS_TEAM_DOMAIN`, the config's `<team>.cloudflareaccess.com`.
   The plan shows both lines before `--apply`; a variable that already holds the value is
   skipped, one holding another value is updated, and for an app the run is about to create
   the plan says the AUD is known once it exists. An existing sign-in app whose answer has no
   AUD is a conflict. The owner never types either value.

   Then it restricts that environment to jobs from the `main` branch, as its own block after
   the plan's last line:

   ```
   Branch restriction (GitHub environment "production" of <owner/name>)
     + restrict environment "production" to jobs from main
   ```

   The environment holds the deploy token, so without the restriction a workflow file on any
   branch could name it and deploy. `--apply` sends it after the
   run's Cloudflare and GitHub writes above, and before the Workers step below (a
   custom branch policy with the one entry `main`) and prints `+ environment "production" now
   accepts jobs from main only`. An environment that already takes jobs from `main` only shows
   `✓` and is sent nothing. One that has reviewers or a wait timer, or lists a further branch
   or tag, is not changed: the block shows a `!`, the run still exits 0, and it is set by hand
   in the repo's Settings → Environments. [`check-env --repo`](#check-env-a-pre-prod-deploy-cannot-touch-a-live-resource)
   keeps failing until it is. This command never reads or changes the `preprod` or
   `preprod-data` environment; `bootstrap --env preprod` restricts those and `production`.
   `bootstrap --flags-only` does not do this step.
4. **Workers.** The app's first deploy must not be what creates its Workers
   ([why, and the rules](#workers-exist-before-their-first-deploy)). So the run looks for the
   live Worker of the config it was given and of every other tracked `wrangler.jsonc` of the
   clone, and prints them as the plan's last block:

   ```
   Workers (production)
     + create Worker "graph-notes-backend" as an inert placeholder (no route, workers.dev and previews off) and wait until Cloudflare reports it, so that its first deploy does not create it
   ```

   The plan's last line counts these lines with all the others: a Worker to create is a
   change, one that cannot be read is a conflict, and a plan whose only work is to wait for a
   Worker says so. `--apply` creates each missing one, last of all, and waits until Cloudflare
   reports it. A deployed Worker shows `✓` and is sent nothing; one that still serves the placeholder is
   waited for again. This step asks and writes with the
   **deploy token**, not the setup token, so the plan reads that token's value. While the
   plan above has a conflict the block says `not looked at` and asks nothing.
   `bootstrap --flags-only` does not do this step.

### `--public`: an app anyone can reach

Only `--public` makes an app public: there is no config default and nothing is inferred from
the repo or the path. The plan's header says `(public: no Access sign-in)` and its first line
says the two destinations will be reachable by anyone. The steps, in apply order:

1. **No Access.** No policy and no Access app are created, and apply does not wait for a
   login redirect. If an Access app already guards either destination, or the path already
   redirects to an Access login (a wider app such as `<domain>/work/*`), the plan is a
   conflict: the tool never removes protection.
2. **D1**, as above.
3. **R2.** Find the bucket by name or create it. The name is the single `bucket_name` in the
   clone's `r2_buckets` (several names are a conflict; none means no R2 step).
4. **Worker route.** Exactly one, `<domain>/<prefix>*`, pointing at the Worker named by `name`
   in the clone's Worker config, `backend/wrangler.jsonc` or the `--wrangler` file (why one
   route and not `<domain>/<prefix>` + `<domain>/<prefix>/*`, and what the Worker must do with
   it: see
   [The Worker route and its pass-through](#the-worker-route-and-its-pass-through)). A route
   can only name a deployed Worker (see the research notes), so before the first deploy the
   plan says so and creates nothing here; re-run after that deploy to add the route. The
   placeholder Worker that the Workers step creates does not count as deployed: while the
   Worker still serves it, the route line says so and no route is attached. With
   `--apply`, whenever the route exists or this run creates it, it waits until the route check
   passes, and stops before GitHub, deleting nothing, if it never does (a route this run created
   stays in place). The check, signed out: `/<prefix>?portfolio-app-verify=1` must answer with
   the status `/<prefix>` answers with, or redirect to `/<prefix>` or a path under `/<prefix>/`
   on the same host, with neither answer from the origin nor a redirect to an Access login; and
   `/<prefix>portfolio-app-verify` must come from the origin. "From the origin" means the answer
   carries GitHub Pages' `x-github-request-id` header. A query probe from the origin means the
   Worker route misses `/<prefix>?<query>`; a sibling probe without the header means the Worker
   serves paths outside its prefix; an Access login redirect means nothing about the route can
   be told signed out. An app bootstrapped
   before this change holds that same Worker's exact pair `<domain>/<prefix>` +
   `<domain>/<prefix>/*`: the plan shows each as a `-` line, and apply deletes them only after
   `<domain>/<prefix>*` exists and the check passes. Both point at the same Worker, so the app
   answers throughout.
5. **GitHub**, as above.
6. **Workers**, as above.

`verify` fails by design on a public path, so a public app's deploy job does not run it.

### `--public-path`: signed in by default, with named public paths

A mixed app is a private app (all of the above) plus a list of public paths given on the
command line, one `--public-path` per path. Nothing is inferred: a path is public only when it
is listed. Each path is one of:

- `/<prefix>` itself;
- `/<prefix>/`, the prefix's trailing-slash path, exactly, and only alongside `/<prefix>` (see
  below);
- an exact path under it, such as `/graph/public.txt`;
- a directory under it with a final `/*`, such as `/graph/_next/*`.

A path without a final `/*` is meant to be public on its own, not with what is under it:
`/graph/public` does not make `/graph/public/x` public. Cloudflare lets a sub-path inherit its
parent path's rule, so on its own an exact Bypass destination opens its children too (seen on
the live account; see the research notes). So the Allow app gets a **narrowing destination**
`<path>/*` for each such path: `/graph/public` adds `<domain>/graph/public/*`. It is more specific
than the inherited `<domain>/graph/public`, so the children ask for sign-in while the path itself
stays public. None is added for the bare prefix, whose children are the Allow app's own
`<prefix>/*` already, nor for a path whose children another listed `/*` path makes public. The
tool still requests a child of each exact public path and requires the Access login; if one
answers signed out, `--apply` stops and `verify` fails, naming that child. To make the children
public too, list `<path>/*` as well.

The leading `/` is optional. Refused before anything is read: a path outside the prefix,
`/<prefix>/*` (the whole app; that is `--public`), a `*` anywhere but a final `/*`, empty, `.` or
`..` segments (the one exception is `/<prefix>/` itself: `/<prefix>//`, `/<prefix>/x/` and
`/<prefix>//x` are refused), queries, and `--public` together with `--public-path`.

**The trailing-slash path `/<prefix>/`.** `/time-track` and `/time-track/` are two request paths,
and Access tells them apart: with `time-track` public and `time-track/*` behind sign-in, the first
answers signed out and the second asks for sign-in (seen on the live account). Listing
`/<prefix>/` makes exactly `<domain>/<prefix>/` a public destination. It gets no narrowing
destination: that would be `<prefix>/*`, which the Allow app already holds. But it is the parent
of every page under the prefix, and an Access destination covers its subpaths too; the docs do
not say whether `<prefix>/` or the Allow app's `<prefix>/*` is the more specific for
`<prefix>/<child>` (see the research notes). So the plan says the children are meant for the
Allow app and that a child is checked, and `--apply` probes `<prefix>/portfolio-app-verify` and
`<prefix>/api/portfolio-app-verify`, which must still redirect to the login. If this run added
`<prefix>/` and they answer signed out, or the check fails in any other way, apply takes
`<prefix>/` out of the public app again (step 5 below). A run that does not add it (a re-run
after it is in place) only reports a failed check and removes nothing, and the plan's line for
the children says which of the two applies.

`/<prefix>/` is accepted only alongside `/<prefix>`. Listing `--public-path /<prefix>/` without
`--public-path /<prefix>` is a plan conflict (`✗`, exit 2, nothing applied), whether the public
app is new or already exists. That way the public app always holds the bare prefix, so taking
`<prefix>/` out again always leaves it a destination to keep, and the tool never has to delete
an app.

```sh
# time-track: everything signed in except the landing page and its static assets
portfolio-app bootstrap --repo owner/time-track --path /time-track \
  --public-path /time-track --public-path '/time-track/_next/*' --clone ../time-track

# graph-notes: its Allow app and D1 came first; a first mixed run on such an app adds the
# public app, and the narrowing destinations for its three exact public paths to the Allow app
portfolio-app bootstrap --repo owner/graph-notes --path /graph \
  --public-path /graph/public --public-path /graph/public.txt --public-path '/graph/_next/*' \
  --public-path '/graph/icons/*' --public-path /graph/manifest.webmanifest \
  --public-path '/graph/api/public/*' --clone ../graph-notes
```

Both apps are set up on the live account now, so re-running either command plans zero changes.
graph-notes' Allow app already holds its three narrowing destinations (the owner approved adding
them on 2026-11-15) and its public app matches the list; its Access section reads:

```
  ✓ reusable policy "portfolio-app sign-in" exists
  ✓ Access app "graph-notes (/graph)" guards example.com/graph + example.com/graph/* + example.com/graph/public/* + example.com/graph/public.txt/* + example.com/graph/manifest.webmanifest/*
  ✓ Bypass app "graph-notes (public)" lets anyone reach example.com/graph/public + example.com/graph/public.txt + example.com/graph/_next/* + example.com/graph/icons/* + example.com/graph/manifest.webmanifest + example.com/graph/api/public/*
  · who answers (…): one line per destination, as below
  ✓ /graph already redirects to <team>.cloudflareaccess.com, and its public paths answer signed out
…
nothing to create — already bootstrapped
```

time-track's only exact public path is the bare prefix, so it has no narrowing destination:

```
  ✓ reusable policy "portfolio-app sign-in" exists
  ✓ Access app "time-track (/time-track)" guards example.com/time-track/*
  ✓ Bypass app "time-track (public)" lets anyone reach example.com/time-track + example.com/time-track/_next/*
  · who answers (…)
  ✓ /time-track already redirects to <team>.cloudflareaccess.com, and its public paths answer signed out
…
nothing to create — already bootstrapped
```

Signed out, `/time-track/` (with the slash) still asks for sign-in, because only the exact
`time-track` is public. The owner's fix is the same command with that path listed too:

```sh
portfolio-app bootstrap --repo owner/time-track --path /time-track \
  --public-path /time-track --public-path '/time-track/_next/*' --public-path /time-track/ \
  --clone ../time-track
```

It plans one change, to the public app only:

```
  ✓ Bypass app "time-track (public)" lets anyone reach example.com/time-track + example.com/time-track/_next/*
  + add public destination(s) example.com/time-track/ to Bypass app "time-track (public)" (anyone, no sign-in)
  · who answers (…):
  ·   example.com/time-track → "time-track (public)" — Bypass, anyone
  ·   example.com/time-track/_next/* → "time-track (public)" — Bypass, anyone
  ·   example.com/time-track/ → "time-track (public)" — Bypass, anyone
  ·   example.com/time-track/* (the rest) → "time-track (/time-track)" — Allow, sign-in
  ·   example.com/time-track/<child> → "time-track (/time-track)" (by example.com/time-track/*) — Allow, sign-in; example.com/time-track/ covers its subpaths too and the docs do not rank it against example.com/time-track/*, so apply checks a child and takes example.com/time-track/ out again if one answers signed out
…
1 change(s) planned
```

`verify` for time-track then takes the same three `--public-path` flags.

The Cloudflare Access step, in apply order:

1. **The Allow app**, as for a private app, on `<domain>/<prefix>` and `<domain>/<prefix>/*`,
   plus a narrowing `<domain><path>/*` for each exact public path (above). If `/<prefix>` itself
   is public, that destination is left out, so time-track's Allow app holds only
   `<domain>/time-track/*`. An existing Allow app that holds the base destinations and some or
   none of the narrowing ones is reused, and the plan shows
   `+ add narrowing destination(s) … to "<app>"` for the missing ones. That is the one change the
   tool makes to an existing Allow app, and it only shrinks what is public (the other change it
   makes to an existing app is adding newly listed paths to the public app, step 3). Apply reads
   the app again, refuses if its destinations changed since the plan, and sends it back with
   `PUT` (which replaces the whole app) carrying every current setting, the same policies by id and
   precedence, and only the missing destinations added. It never removes or alters any other
   destination, policy or setting. This comes before the Bypass app, so no child is ever public.
2. **The Bypass policy.** Find or create one reusable policy named `portfolio-app public`, with
   decision *bypass* and the single include rule *Everyone*. If a policy by that name exists and
   is anything else, the plan is a conflict; the tool does not rewrite it.
3. **The Bypass app** `<repo name> (public)` (graph-notes gets `graph-notes (public)`), whose
   destinations are exactly the listed paths, attached to that policy. An existing app holding
   exactly those destinations, all of whose policies are Bypass for Everyone, is reused under
   whatever name it has. An existing `<repo name> (public)` that holds only some of the listed
   paths and nothing else, is Bypass for Everyone and can take a plain `PUT` (self-hosted, its
   paths in `destinations`, all public hostnames) gets the missing ones added, the same way as
   the narrowing destinations: the plan shows `+ add public destination(s) … to Bypass app
   "<app>"`, and apply reads the app again, refuses if it changed since the plan, and sends it
   back with only those destinations added. So a re-run with one more `--public-path` adds only
   that destination.
4. **Wait for both answers.** With `--apply`, it waits until every private probe redirects to
   the Access login and every public path answers signed out (see `verify` below), and stops
   before D1 or GitHub if that never happens. The private probes include a child of each public
   path listed without a `/*`, so a run whose exact public paths open their children despite
   the narrowing destinations stops here, with both Access apps already in place; nothing is
   removed for you (the one exception is a run that added `<prefix>/`, step 5).
   The two apps start answering at different moments, so the first round in which every probe
   passes may hold private answers taken before the Bypass app was live. That round is run
   again at once, and apply goes on only when the second run passes too. If the second run
   fails, the wait carries on like after any failed round, until a round and its second run
   both pass or the attempts run out.
5. **Take `<prefix>/` out again, if this run added it and the wait fails.** This applies only
   to a run that added the trailing-slash destination `<domain>/<prefix>/`, to an existing
   Bypass app or as part of one it created; no narrowing destination protects that path's
   children, so a failed check may mean they are public. Apply reads the Bypass app again and
   sends it back with only `<domain>/<prefix>/` taken out. Everything else the app holds stays,
   no app is deleted, and nothing that existed before the run is removed. Then it runs the
   wait again with the other public paths, and reports all three: the original failure, what
   it removed, and whether the site passes the check without `<prefix>/`. It exits 1 either way,
   and D1 and GitHub are not touched. The error reads `Rollback: removed <domain>/<prefix>/
   from Bypass app "<name>", which keeps …`, naming what the app still holds; the bare
   `<domain>/<prefix>` is always among it, because `/<prefix>/` is planned only alongside
   `/<prefix>`. It ends with `Without /<prefix>/ listed, the site passes the check` or the
   probes that still fail.
   The same removal runs when the write that adds `<domain>/<prefix>/` to an existing Bypass
   app fails, because a `PUT` can go through and still fail (a lost response, or an answer
   that does not list the destination as sent). Apply reads the app again and sends a removal
   only if the app holds `<domain>/<prefix>/` under exactly that name. Otherwise the error says
   `does not hold <domain>/<prefix>/, so nothing was removed`, lists what the app guards, and
   asks you to check it in the dashboard now. If Cloudflare answers the removal with the
   destination still there, the error says `tried to remove … but it still holds it`.
   A failed create of a new Bypass app that would hold `<domain>/<prefix>/` gives no app id to
   work with, so that error says the app may exist all the same and must be checked in the
   dashboard now.
   Before such a run adds `<domain>/<prefix>/`, apply records which private probes ask for
   sign-in. If one of those answers signed out during the wait, the run has made it public, so
   the wait stops at once and the destination comes out, instead of staying public until the
   attempts run out.
   Every other mixed run that fails the wait stops with `Access is not answering for <prefix>: …`
   and leaves the apps it created in place for you to look at.

D1, GitHub and Workers follow as for a private app. Each step only fills in what is missing, so a mixed
run on an app that already has its Allow app, D1 and secrets adds only the narrowing
destinations it lacks, and the Bypass policy and app (or the public destinations its Bypass app
lacks).

**Which app answers which path.** When several Access apps match a request, the one with the
most specific matching destination applies, and within one app Bypass policies are evaluated
before Allow. A listed destination under the prefix is more specific than the Allow app's
`<prefix>/*`, so the Bypass app wins there; a public `/<prefix>` is left out of the Allow app, so
only the Bypass app holds it. The paths under an exact public path would inherit its Bypass, so
its narrowing destination, more specific again, sends them to the Allow app. Everything else
under the prefix goes to the Allow app's `<prefix>/*`. A public `<prefix>/` is the exception: the
paths under it are meant for `<prefix>/*` too, but which of the two wins there is not documented,
and no narrowing destination can decide it, so the plan adds a line saying so. A child of each
exact public path is still probed and must ask for sign-in. The plan prints the intended answer
per destination:

```
  · who answers (the app with the most specific matching destination wins; Bypass lets anyone in, Allow asks for sign-in):
  ·   example.com/time-track → "time-track (public)" — Bypass, anyone
  ·   example.com/time-track/_next/* → "time-track (public)" — Bypass, anyone
  ·   example.com/time-track/* (the rest) → "time-track (/time-track)" — Allow, sign-in
```

and, for graph-notes, after its six Bypass lines:

```
  ·   example.com/graph → "graph-notes (/graph)" — Allow, sign-in
  ·   example.com/graph/public/* (narrowing) → "graph-notes (/graph)" — Allow, sign-in
  ·   example.com/graph/public.txt/* (narrowing) → "graph-notes (/graph)" — Allow, sign-in
  ·   example.com/graph/manifest.webmanifest/* (narrowing) → "graph-notes (/graph)" — Allow, sign-in
  ·   example.com/graph/* (the rest) → "graph-notes (/graph)" — Allow, sign-in
```

A `/*` destination does not cover its own base: `/graph/_next/*` makes `/graph/_next/a.js` public,
not `/graph/_next`.

### Plan, apply, exit codes

**AUD tags.** Each Access app a run creates or finds (the sign-in app and, for a mixed app,
the `<repo name> (public)` Bypass app) is printed with its audience tag, the value the app's
Worker checks Access tokens against. Plan lines for apps that exist end in `(AUD <tag>)`; an
app the plan would create has no tag yet and none is shown. After `--apply`'s Access check the
run prints `AUD tag of Access app "<name>" (created|found): <tag>` for each, so a re-run on an
already bootstrapped app prints them again. The tag is read from the `aud` field of the app
record Cloudflare returns on create and list; if an answer has none the line says so rather
than showing a value. The tag is not a secret; no token or secret value is ever printed.

Without `--apply`, the command prints the plan and changes nothing: planning makes Cloudflare
`GET`s (with the setup token read from the keychain), `gh` reads, `git remote get-url` and
`git ls-files`. It also reads the deploy token's value from the keychain, to ask Cloudflare
with it whether each of the app's Workers exists and what it serves (`GET` only) and, for a repo
with a `flags.json`, to list the account's key-value stores. Before the Workers step existed, a plan
only checked that the deploy-token entry was there. Exit codes: `0` ok, `1` a step failed,
`2` usage error or a conflict in the plan.

**What it refuses or leaves alone.**

- **Refused prefixes:** an empty prefix, `/`, and anything under ai-chat-archive's site-wide
  `/api`, `/_next` or `/vendors`. Also refused: wildcards, dots, queries and uppercase.
- **Conflicts (`✗`), where nothing is applied:**
  - an existing Access app that overlaps the two destinations without matching them exactly
    (for a mixed app: one holding anything beyond the base and narrowing destinations, such as a
    narrowing destination for a path no longer listed);
  - with `--public-path`, an existing Allow app that lacks a narrowing destination but cannot take
    one by a plain `PUT`: one that is not self-hosted, holds its paths in the deprecated
    `self_hosted_domains`, holds a destination that is not a public hostname, or has a Bypass
    policy (a destination added to it would not ask for sign-in);
  - with `--public`, any Access app on the destinations, or a path that already redirects to
    an Access login;
  - with `--public-path`: an app other than the public app that already holds a listed path (a
    destination is never moved from one app to another); an app named `<repo name> (public)`
    that holds anything beyond the listed paths, or only some of them but is not Bypass for
    Everyone or cannot take a plain `PUT`; an app holding exactly the listed paths
    that is not Bypass for Everyone; a Bypass app that opens more of the prefix than the list
    (say `<domain>/graph/api/*` when only `/graph/api/public/*` is listed); a
    `portfolio-app public` policy that is not Bypass for Everyone; and `/<prefix>/` listed
    without `/<prefix>`;
  - a clone of a different repo;
  - placeholder entries that name more than one database; with `--public`, `r2_buckets` that
    name several buckets, an entry with no `bucket_name` or an invalid one, or a
    `wrangler.jsonc` with no `name` for the routes;
  - a Worker route that reaches into the prefix and is not the app's own: one owned by another
    Worker or by none (another Worker's `<domain>/<prefix>*`, `<domain>/<prefix>` or
    `<domain>/<prefix>/*` included), or one of the app's Worker that also matches paths outside
    the prefix and is not `<domain>/<prefix>*` (`<domain>/work/*` for `/work/election-atlas`);
  - with `--public`, a setup token that may not read R2 buckets, the zone, its Worker routes
    or the Worker scripts (the line names the permission; see the keychain table);
  - a missing deploy-token keychain entry, or a deploy token that Cloudflare refuses when it
    is asked about the app's Workers;
  - a Worker whose serving version cannot be told from the placeholder, now or by waiting
    ([the rules](#workers-exist-before-their-first-deploy)).
- **Reported but left alone (`!` or `·`):**
  - a policy whose emails differ from the config;
  - an exact-match Access app that is not attached to the policy;
  - a broader route of another Worker, such as the home site's `<domain>/*`: the app's longer
    pattern is more specific, so Cloudflare sends the prefix to the app;
  - a route on a sibling path that `<domain>/<prefix>*` also matches, such as
    `<domain>/work/election-atlas-old/*`: it is more specific, so it keeps its paths;
  - with `--public-path`, a Bypass app above the prefix (such as one on `<domain>`): the app's
    own destinations are more specific, so it does not reach the private paths.

  Changing who can sign in is a decision for the Zero Trust dashboard, not for a re-run.

## The Worker route and its pass-through

Cloudflare matches a Worker route against the whole request URL, **query string included**, and
a route pattern cannot contain a query; its only wildcards are a leading `*` on the host and a
trailing `*` on the path. So the exact route `<domain>/<prefix>` never matches
`/<prefix>?<query>`, and `<domain>/<prefix>/*` needs the slash: `/graph?g=rag` matched no
route and went to the zone's origin, GitHub Pages, which answered 404 (seen for every sub-app
on 2026-11-15). The only pattern that matches it is **`<domain>/<prefix>*`**, so that is the one
route every app's Worker gets: from `bootstrap --public`, and in the app's own
`frontend/wrangler.jsonc` for the others:

```jsonc
"routes": [{ "pattern": "akshayprabhakant.com/graph*", "zone_name": "akshayprabhakant.com" }],
```

More specific routes still win under it (`/graph/api/*` on the API Worker, `/_site/*` on
site-shell). But `<prefix>*` also matches every sibling path that starts with the prefix:
`/graphfoo`, `/graphs`, `/graph.html`, `/graph-x/y`. **The app's Worker must pass each of those
to the origin untouched**, returning `fetch(req)` for any path that is neither `/<prefix>` nor
under `/<prefix>/`. A Worker's subrequest to its own zone goes to the origin and does not
re-enter the Worker, and `fetch(req)` forwards the incoming request itself (method, headers,
body; a 3xx comes back as is). At the top of the Worker's `fetch`, after any `/_site/*` forward
(under `wrangler dev` the Worker stands in for site-shell's route), with `PREFIX` the app's
prefix as a pattern such as `/^\/graph(?=\/|$)/`:

```js
const u = new URL(req.url);
const ours = PREFIX.test(u.pathname);            // /graph or /graph/…, not /graphfoo
u.pathname = u.pathname.replace(PREFIX, '') || '/';
if (u.pathname.startsWith('/_site/') && env.SHELL) return env.SHELL.fetch(new Request(u, req));
if (!ours) return fetch(req);                     // /graphfoo etc.: the origin, untouched
```

Then `/<prefix>?<query>` reaches the app. Whether it serves that in place or redirects to
`/<prefix>/?<query>` (keeping the query) is the app's choice: redirect only when `/<prefix>` and
`/<prefix>/` have the same Access (both signed in or both public) and the app's canonical URL
has the trailing slash; otherwise serve in place (so a mixed app with `--public-path /<prefix>`
but not `/<prefix>/` serves in place). To redirect, test the request's own path: after the
rewrite above, `u.pathname` is `/` for both `/graph` and `/graph/`:

```js
const { pathname, search } = new URL(req.url);
if (pathname === '/graph' && search) {
  return new Response(null, { status: 308, headers: { location: `/graph/${search}` } });
}
```

**Access does not change.** An Access app keeps exactly `<domain>/<prefix>` and
`<domain>/<prefix>/*`: Access already matches `/<prefix>?<query>` with the `<prefix>`
destination (signed out, `/graph?x=1` redirects to the login like `/graph`), and widening it to
`<prefix>*` would put `/<prefix>foo` behind sign-in. Those sibling paths stay public, as before.
They now count as Worker requests (the free plan allows 100,000 a day); they are 404s nobody
links to.

## `verify`: the login check for deploy jobs

```sh
portfolio-app verify --path /<prefix> --domain <host> [--team <team>] [--public-path <path>…]
```

Requests `https://<host>/<prefix>` and `https://<host>/<prefix>/portfolio-app-verify` without
following redirects. It exits `0` only when both answer 3xx to
`<team>.cloudflareaccess.com/cdn-cgi/access/login/…`. If `--team` is omitted, any
`*.cloudflareaccess.com` login host is accepted. It needs no token and no config (with `--domain`
given), so it can be the first step of a GitHub Actions deploy job:

```yaml
- name: Refuse to deploy unless the path is behind Cloudflare Access
  run: npx -y @akshaydev17/portfolio-app@0.1.0 verify --domain akshayprabhakant.com --team shiny-moon-6b37 --path /quiz
```

Until the package is published to npm, run the script from a checkout of this repo instead:
`node packages/portfolio-app/skills/portfolio-app/scripts/portfolio-app.mjs verify …`.

**A mixed app** passes the same `--public-path` list it was bootstrapped with, and then the check
goes both ways. The probes run in this order:

1. The private probes, each of which must redirect to the Access login: `/<prefix>`,
   `/<prefix>/portfolio-app-verify`, `/<prefix>/api/portfolio-app-verify`, then
   `<path>/portfolio-app-verify` for each public path listed without a `/*`, in the order
   listed. Any of these that a listed public path covers is left out (`/<prefix>` when it is
   public, a child when `<path>/*` is listed too), and one that appears twice is requested once.
2. The public probes, in the order listed, each of which must answer without a redirect to any
   Access login: an exact path as itself, a `<dir>/*` path as `<dir>/portfolio-app-verify`. The
   app's own 404 counts as an answer.

For graph-notes' six paths that is `/graph`, `/graph/portfolio-app-verify`,
`/graph/api/portfolio-app-verify`, `/graph/public/portfolio-app-verify`,
`/graph/public.txt/portfolio-app-verify` and `/graph/manifest.webmanifest/portfolio-app-verify`
as private, then the six public probes. The three children pass only because the Allow app holds
their narrowing destinations. For time-track, the child of the public `/time-track` is
`/time-track/portfolio-app-verify`, which is already a private probe, and so is the child of
`/time-track/`. With `/time-track/` listed, time-track's probes are
`/time-track/portfolio-app-verify` and `/time-track/api/portfolio-app-verify` as private, then
`/time-track`, `/time-track/_next/portfolio-app-verify` and `/time-track/` as public. Without
`--public-path`, `verify` behaves exactly as before.

**Limit:** a public path that answers a bare `401` or `403` fails the check. Access can answer
that way, and so can Cloudflare's bot protection when it refuses an automated client; from a
signed-out request without a browser the two look the same, so the line says to open the path in
a private browser window. The private probes need a real 3xx to the login, so a bot-protection
`403` can never pass a private path.

## Pre-prod

The site has a private copy of itself at `preprod.<domain>`. Every app has a twin there, built
from the same commit and the same Worker config as the live one, so a change runs in pre-prod
before it is released. The commands in this section are the part of that which is the same for
every app. `verify` without `--env` is not changed by any of it, and `bootstrap` without
`--env` in two places only: it now also restricts the GitHub environment `production` to
`main`, and it makes sure the app's live Workers exist before the app's first deploy.
`test/no-env-pinned.test.mjs` compares whole runs with ones recorded before pre-prod existed.
A `bootstrap` run differs from its recording by exactly those two steps:

- the branch restriction: two more printed lines after the plan's last line (the block's
  heading and its one line), one more read (`gh api repos/<repo>/environments/production`), and with `--apply`
  two writes after the run's own (a `PUT` of the environment with the policy, a `POST` of the
  branch `main`) and one more printed line;
- the Workers step: the `Workers (production)` heading and one line for the Worker at the end
  of the plan, whose last line counts a Worker to create as one change more (the one line of the
  recording that was changed by hand, so that it holds the true count), a
  `git ls-files` of the clone's Worker configs, one read of the deploy token's value, and
  Cloudflare calls made with the deploy token: `GET`s for the plan, and with `--apply`, for a
  Worker that does not exist, one upload, the write that turns workers.dev and previews off,
  the polling reads, and three printed lines before `done`.

The exit code, stderr, every HTTP call made with the setup token or to the site, and the config
written are as recorded, and so is every `verify` run; the test takes the two steps out,
compares the rest with the recording whole, and compares each step with that list.

### Names are derived

No command takes a pre-prod name. Each one is the live name with one fixed change
(`scripts/lib/env.mjs`):

| thing | live | pre-prod |
|---|---|---|
| hostname | `<domain>` | `preprod.<domain>` |
| wrangler environment | top level | `env.preprod` |
| Worker | `<name>` | `<name>-preprod` (wrangler appends the environment) |
| route | `<domain>/<path>` | `preprod.<domain>/<path>` |
| D1 database, R2 bucket, service binding | `<x>` | `<x>-preprod` |
| GitHub environment | `production` | `preprod` |

The hostname is derived from the config's `domain`; there is no second config value for it.

### `bootstrap-site --env preprod`: the gate, once for the site

```sh
portfolio-app bootstrap-site --env preprod            # plan
portfolio-app bootstrap-site --env preprod --apply
```

Plans, and with `--apply` creates:

1. one self-hosted Access app, `preprod (all apps)`, whose only destination is the bare
   hostname `preprod.<domain>`, attached to the reusable policy `portfolio-app sign-in` that the
   live apps use. A bare hostname covers every path on it, so nothing on pre-prod is public;
2. the service token `preprod-checks`, with the duration `forever`: it never expires, so
   nothing here needs renewing;
3. a reusable Service Auth policy, `portfolio-app preprod-checks`, that admits that one token
   and nothing else, added to the app of step 1 and to no other app.

The sign-in app is created first and with the sign-in policy only, so the gate exists before
anything can be deployed behind it, and a failure further down leaves it in place; a re-run
finishes the rest. Cloudflare shows a service token's secret once, in its answer to the create.
It goes straight to the keychain (`portfolio-app` / `preprod-checks-client-id` and
`preprod-checks-client-secret`) over `security -i`'s stdin, never as an argument, and is never
printed. If the keychain write fails, the token just created is deleted again, so a re-run
starts clean. The plan is a conflict, and nothing is applied, if the reusable sign-in policy
does not exist, if another app already holds a path on the pre-prod host, if a reusable policy
named `portfolio-app preprod-checks` exists and does not admit exactly that token (the plan says
to delete it), or if the setup token may not read service tokens.

A machine passes the gate by sending the two values as the headers `CF-Access-Client-Id` and
`CF-Access-Client-Secret`.

The same command also plans and sets up [the backup of the switch stores](#the-backup-of-the-switch-stores),
live's and pre-prod's. A conflict in either part applies neither.

### `bootstrap --env preprod`: an app's twins

```sh
portfolio-app bootstrap --env preprod --repo <owner/name> --clone <dir> [--wrangler <path>…] [--access-vars] [--apply]
```

It reads every tracked `wrangler.jsonc` of the clone (or the ones `--wrangler` names) and, for
each, plans:

- **D1**: finds or creates `<db>-preprod`. If `env.preprod.d1_databases` holds a placeholder
  for it, `--apply` writes the id there and nowhere else. If the config has no `env.preprod`
  yet, `--apply` prints the id for the pull request that adds it.
- **R2**: finds or creates `<bucket>-preprod` for each bucket the config binds.
- **Workers**: each `<worker>-preprod` that Cloudflare does not report is created as an inert
  placeholder, and the run waits until Cloudflare reports it, so that the app's first pre-prod
  deploy does not create it. A deployed Worker is left exactly as it is, and one that still
  serves the placeholder is waited for again
  ([Workers exist before their first deploy](#workers-exist-before-their-first-deploy)).
- **GitHub**: the `preprod` environment; `CLOUDFLARE_API_TOKEN` (this app's own pre-prod deploy
  token, [never the live one](#the-pre-prod-tokens)) and `CLOUDFLARE_ACCOUNT_ID`; for an app
  with a database, the `preprod-data` environment with the data token, the account id and
  `PREPROD_OWNER_EMAIL`; `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` when the keychain
  holds the service token. With `--access-vars`, `ACCESS_AUD` (the whole-host app's) and
  `ACCESS_TEAM_DOMAIN`, in `preprod` only. For an app whose `preprod/contact-columns.json`
  declares a contact column or a free-text column, `PREPROD_OWNER_EMAIL`: the one address a seed leaves as it is
  ([Contact columns](#contact-columns-no-address-but-the-owners-in-the-copy)). Its value comes
  from the config file: `ownerEmail` when the file has it, else `allowedEmails` when that list
  holds exactly one address. With several addresses and no `ownerEmail` the plan is a conflict
  that names the key; the tool does not pick one. The plan line says which of the two it comes
  from and never the address, and `--apply` sends it to `gh` on stdin. A secret that is already
  set is left alone: to change it, set it by hand
  (`gh secret set PREPROD_OWNER_EMAIL --env preprod-data --repo <owner/name>`, and the same with
  `--env preprod`). A repo with a
  database and no declaration for it gets a `!` line saying that `check-env`, `seed` and
  `migrate --env preprod` refuse it.
- **Worker secrets**: those the app lists in `preprod/secrets.json`, set in the same run that
  creates the Worker.
- **Branch restriction**: the GitHub environments `preprod`, `production` and, for an app with
  a database, `preprod-data` are set to take
  jobs from the `main` branch only (a custom branch policy with the one entry `main`). Each holds
  a Cloudflare token, so without it a workflow file on any branch could name the environment and
  deploy. `--apply` restricts `preprod` and `preprod-data` before it sets anything in them, so a
  run that stops later leaves neither open with a token in it. An environment that already takes jobs from `main` only is left alone. One that has
  reviewers or a wait timer, or lists other branches, is not changed: the plan shows a `!` and
  it is set by hand in the repo's Settings → Environments (GitHub's API page does not say
  whether the call that sets the policy keeps reviewers, and the tool removes no entry).
  The live `bootstrap` restricts `production` too, so an app that is set up for live before it
  has a pre-prod twin is not left open in between.
- **Switch store**: `<repo>-flags-preprod`, when the clone has a `flags.json`
  ([Feature switches](#the-stores)).

It creates no Access app and no route. The plan reads the deploy token's value, to ask
Cloudflare about the Workers with it; without that token the plan is a conflict. The
whole-host sign-in app must already exist and be
sound, or the plan is a conflict that names `bootstrap-site`. `--public`, `--public-path`,
`--path` and `--d1` are refused with `--env preprod`: there is no sign-in shape to choose and no
name to give. Every name in the plan ends in `-preprod`.

`preprod/secrets.json`, in the app's repo, lists each pre-prod Worker's secrets by the config
that deploys it:

```json
{ "backend/wrangler.jsonc": { "KEY_ENCRYPTION_KEY": "generate", "ADMIN_EMAILS": "allowed-emails", "PROVIDER_KEY": "owner" } }
```

| mark | value |
|---|---|
| `"generate"` | 32 random bytes, base64 |
| `"allowed-emails"` | the config's `allowedEmails`, comma-separated |
| `"owner"` | a value only the owner has: reported with the `wrangler secret put` line, never set |

A secret is set through the Workers API with the deploy token, and a secret needs a Worker to
hold it. The Workers step comes first in the same run, so by the time the secrets are set the
Worker exists and Cloudflare reports it: a new app's secrets are set before its first deploy,
by one `--apply`, with the same call an existing Worker always got. The plan line for such a
secret ends in `(once the Workers step above has created it)`. An `"owner"` secret can be set
with `wrangler secret put` as soon as that run is done. A secret that is already set is left
alone, and that holds here too: a secret is set on a Worker whose secrets cannot be listed
only when this run itself created that Worker, which is how it knows there is none. For a
Worker that exists but that Cloudflare does not report everywhere yet, and for one that
somebody else created between the plan and the apply, the line says the secret is left alone
and to run again. No value is ever read from, or copied from, the live Worker. By Cloudflare's API
reference, setting a secret creates a new version of the Worker; that version carries no commit
tag. So set secrets before the deploy whose commit `verify-deploy` should see, or deploy again
after.

Not shown by any run: that a secret set on the placeholder is still there after the app's
first deploy over it. It rests on wrangler's source, which keeps a Worker's secrets on every
deploy. The call that sets a secret is also not one of the three reads the Workers step
waits on, so it could still meet Cloudflare's lag right after a create; the run then stops
with that error, and running it again sets the secret.

<a id="the-pre-prod-tokens"></a>
#### The pre-prod tokens

Pre-prod does not deploy with the live deploy token. There are two kinds of token, both
account-owned tokens made by hand in the Cloudflare dashboard. The tool makes none; once a year
[`keys renew`](#keys-renew) rolls them.

| token | may | keychain account (service `portfolio-app`) | GitHub |
|---|---|---|---|
| `preprod-<app>`, one for each app | Editor on that app's `-preprod` Workers; `Access: Apps and Policies` Read; on the site's zone `Zone` Read and `Workers Routes` Read | `cloudflare-preprod-token-<repo name>` | `preprod`, `CLOUDFLARE_API_TOKEN` |
| `preprod-data`, one for all apps | `D1` Edit and `Account Analytics` Read, on the account | `cloudflare-preprod-data-token` | `preprod-data`, `CLOUDFLARE_API_TOKEN` |

The repo `site-themes` holds the app `site-shell`: its token is named `preprod-site-shell` and
its keychain account is `cloudflare-preprod-token-site-themes`. An app whose pre-prod deploy job
still copies and migrates the database itself (the Election Atlas, until its job is split)
needs `D1` Edit and `Account Analytics` Read on its own token too.

Give every one of these tokens, the data token included, the same end date, about a year ahead.
They are renewed together once a year; a token made in between gets the end date the others have.

```sh
security add-generic-password -U -s portfolio-app -a cloudflare-preprod-token-<repo name> -w
```

What `bootstrap --env preprod` does with them:

- **An app's token in the keychain is one not yet handed over.** It is set as `preprod`'s
  `CLOUDFLARE_API_TOKEN`, over a secret that is already there (an app set up by an earlier
  version of the tool holds the live deploy token there), and the keychain entry is then
  deleted, so that a later run cannot put an outdated value over a renewed one. With no entry
  the secret is left as it is. GitHub shows no secret, so the tool cannot say which token a set
  secret holds.
- **The data token stays in the keychain**, because every app with a database needs the same one.
  It is set as `preprod-data`'s `CLOUDFLARE_API_TOKEN`, also over a secret that is already there,
  and the plan line says so. An outdated entry would therefore be set over a newer secret.
  [`keys renew`](#keys-renew) rewrites the entry; after rolling the token by hand, paste the new
  one or delete the entry. With no entry the secret is left as it is.
- **With no token there is a `!` line, not a conflict**, and the rest of the run goes on: a
  token names the app's `-preprod` Workers, which this same run may be the one to create. Make
  the token, paste it, run the command again.
- **The live deploy token is never set.** A keychain entry that holds the setup token, the live
  deploy token or the other pre-prod kind is a conflict, and nothing is applied.

A per-app token holds no key-value permission, so `flags record-check` is refused with it: record
the check from the fleet's machine, not as a step of the pre-prod deploy job.

The job that uses the data token declares `environment: preprod-data` and runs before the deploy
job (`needs:`). It checks out the commit and runs `seed` and `migrate --env preprod` as actions
at a pinned version: no install of the app, no build, none of the app's scripts. It adds no
`preprod` deployment record, so the release gate reads the same record as before; if it fails,
the deploy job does not run.

### Workers exist before their first deploy

**The fault.** Cloudflare's Workers API does not always report a Worker it has just created.
`wrangler deploy` creates a missing Worker by uploading it, asks about it again within a
second, and treats the answer *"This Worker does not exist on your account"* (HTTP 404, error
10007) as fatal: it does not ask twice. On time-track's first pre-prod deploy that answer came
half a second after Cloudflare had acknowledged the upload, the deploy step failed, and the
pre-prod database had already been migrated. Every app's first deploy to an environment
creates its Workers there, so every one was exposed to it. Running the job again passed, which
is not a fix.

**The rule.** A deploy job never creates a Worker. Two things hold it:

1. **`bootstrap` creates the Workers and waits**, on the owner's machine, where waiting is safe
   and nothing has been migrated. `bootstrap --env preprod` does it for each `<worker>-preprod`,
   `bootstrap` without `--env` for each live Worker.
2. **`check-workers` refuses**, in the deploy job, to go on when Cloudflare does not report a
   Worker the job is about to deploy. In production it runs before `migrate`. In pre-prod the
   `preprod-data` job has migrated the database before the deploy job starts, and the data token
   cannot read Workers; that order is accepted, because the pre-prod database is a disposable copy.

**What `--apply` does for a Worker that is not there.**

- It uploads a placeholder through the script upload call
  (`PUT /accounts/{id}/workers/scripts/{name}`): one ES module that answers 404 to everything
  and makes no request of its own, with no binding, no secret, no cron and no route. Its
  version carries the message `portfolio-app placeholder: created by bootstrap, replaced by
  the app's first deploy`, which `status` prints. It is never made with the newer call that
  creates a Worker without a script (`POST …/workers/workers`): by the investigation of the
  failed deploy, wrangler 4.152.0 crashes on a Worker that has no script.
- It turns workers.dev and preview addresses off on it
  (`POST …/workers/scripts/{name}/subdomain` with both `false`), at once and, if Cloudflare
  answers that write with "does not exist", again once the reads agree. It refuses to go on if
  Cloudflare's answer does not say both are off. This does not depend on which run created the
  Worker: on any Worker that still serves the placeholder, a run turns them off when they are
  not.
- It reads the three endpoints `wrangler deploy` asks about a Worker, in rounds, every
  3 seconds: `workers/services/{name}` (wrangler's read before the upload; the Worker counts
  only when the answer has a script), `workers/workers/{name}` (its read right after the
  upload) and `workers/scripts/{name}/subdomain` (which wrangler writes after every upload,
  and reads only as a fallback on a first deploy). The Worker counts as reported after
  **5 rounds in a row** in which all three found it, because the answers can alternate for a
  while. A not-found answer, or a request Cloudflare fails to answer, starts the count again,
  and so does a Worker of which Cloudflare does not say yet what it serves.
- It gives up after **5 minutes** (300 s, or 101 rounds, whichever comes first) with exit 1,
  saying what each endpoint last answered. Nothing after the Workers step has run by then: no
  GitHub secret and no Worker secret is set in a pre-prod run. Run the same command again: a
  Worker Cloudflare reports anywhere gets no second upload, and one that still serves the
  placeholder gets the whole wait again, even if one round of answers finds it everywhere.
- **No wait is without end.** Each of these stops it, whatever Cloudflare answers and when it
  does not answer at all:

  | bound | where | what it stops |
  |---|---|---|
  | 300 s on the clock since the wait began, looked at after every round | `WORKER_WAIT.timeoutMs` | answers that never settle: alternating, always not found, always an error |
  | 101 rounds, as many as fit in that time plus one | counted in `waitForWorker` | the same, should the clock stand still |
  | 10 s for each request, until its whole answer is read, then it is cancelled and counted as not answered | `WORKER_WAIT.requestTimeoutMs` | a request Cloudflare never answers, or whose answer stalls half way |
  | 30 s for the upload, until its whole answer is read, then it is cancelled and the run fails | `WORKER_WAIT.uploadTimeoutMs` | an upload Cloudflare never answers, or answers only in part; run again, which looks before it uploads |
  | 5 rounds for each Worker | `check-workers` | the guard: it never waits for a Worker, it refuses at the first round that misses one |

  A round is at most nine requests, so in the worst case, every request unanswered, a wait
  ends within the 300 s plus one round of 90 s. A connection that drops while an answer is
  read counts as not answered too, whatever status the answer began with. An error that is not
  worth asking again (a refused token, a malformed answer) stops the run at once. The plan's reads have the same
  10 s for each request. The tests named `NO WAIT WITHOUT END` in `test/workers.test.mjs` run
  the wait against each of those answers, for ever, and against no answer.
- It prints what it measured, which is the only record of how long the lag lasts:

  ```
    + created Worker "time-track-backend-preprod" as an inert placeholder; waiting until Cloudflare reports it
    ✓ Cloudflare reports Worker "time-track-backend-preprod" on all three endpoints a deploy asks: 5 rounds in a row, 27.0 s after the upload was acknowledged (10 rounds asked); not-found answers on the way: 7 (workers/services/<name> 2, workers/workers/<name> 3, workers/scripts/<name>/subdomain 1, the write that turns workers.dev off 1), the last 12.0 s in
    + workers.dev and previews are off on Worker "time-track-backend-preprod"
  ```

  (That block is from a test with a scripted lag. No run against Cloudflare has printed one
  yet.)

**A Worker that exists is never uploaded to.** The upload call replaces a Worker of the same
name, with its code and bindings, and Cloudflare's API reference documents no create-only form
of it. So the decision rests on reads:

| what Cloudflare says about the name | plan | `--apply` |
|---|---|---|
| all three endpoints report it, and it serves a real deploy | `✓ exists … left exactly as it is` | nothing: no wait, no upload, no setting, not even the workers.dev one |
| all three endpoints report it, and it still serves the placeholder | `✓ exists and still serves the placeholder` | uploads nothing; waits for the 5 rounds in a row; turns workers.dev and previews off if they are not |
| all three endpoints report it, but there is no deployment of it, or the list of its versions is answered "no such Worker", or holds fewer than 100 without the version it serves (or the one a secret change was made on) | `! exists, but Cloudflare reports no deployment of the Worker yet, or its list of versions does not yet hold the version the Worker serves` | uploads nothing and writes no setting; waits until the tool can tell, for the 5 minutes at most, then as in the row that applies |
| it exists, and the version it serves is not among 100 listed and cannot be read by its id, or was made by a secret change with nothing else before it in those 100 | `✗` with the reason and what to do: a conflict, exit 2 | nothing: no wait, no upload, no setting, and nothing else of the run either |
| no endpoint reports it, and the account's list of Workers does not name it | `+ create …` | looks again, all four, immediately before the upload; uploads only if they still say no; then waits |
| some endpoints report it, or only the list names it | `! exists, but Cloudflare does not report it everywhere yet` | uploads nothing; waits until all three report it; then turns workers.dev and previews off only on a placeholder |
| a read fails (a server error, a refused token) | the run stops, or a conflict | nothing |

**A placeholder or a real deploy.** One rule decides, for the table above and for the
`--public` route step. The tool reads which version the Worker serves (`…/deployments`) and its
versions (`…/versions`). A version whose message is the placeholder's is the placeholder. A
version made by a secret change (`workers/triggered_by` is `secret`) may not keep that message,
so it counts as what the version before it was. Any other version is a real deploy, and in a
gradual deployment one such version is enough.

Cloudflare's answers may not say yet, because these reads can lag behind a create too: it
reports no deployment, or answers the list of versions with "no such Worker", or lists fewer
than 100 versions, which is all of them, without the one that serves or without the one a
secret change was made on. Then the Worker does not count as deployed, no setting of it is
written, and `--apply` waits, within the bounds above, until the answers agree.

Cloudflare lists a Worker's 100 newest versions. When it lists 100, there may be older ones. A
Worker that serves an older one (rolled back a long way) is read by that version's id, and is
then a real deploy or the placeholder like any other. What is left is a serving version that
cannot be told apart: it is not among the 100 and Cloudflare does not return it by id, or it
was made by a secret change and the versions before it are beyond the list. Waiting does not
change that answer, so the tool does not wait: the plan shows a `✗` that says the Worker's
serving version could not be found among the versions Cloudflare lists, that the tool therefore
cannot tell a placeholder from a real deploy, and that nothing is written. It exits 2 before
anything is applied. What to do: if the app is deployed there, deploy it again, after which its
newest version serves and is listed, and run bootstrap again; if you do not know what the
Worker serves, look at its deployments in the Cloudflare dashboard first. If the same thing
turns up during a wait (the Worker changed after the plan), the wait stops at once with the
same text.

`test/workers.test.mjs` holds the tests named `NEVER OVERWRITE`: a deployed Worker, one that
appears between the plan and the apply, one reported in one place only, one named by the list
alone, a last look that fails, and whole runs of both bootstraps. The fake account's upload
replaces a Worker as Cloudflare's does, and one test shows that it does, so an upload to an
existing Worker would fail them.

What reads cannot rule out: a Worker that someone else creates in the moment between the last
look and the upload, or one created so recently that none of the four reads reports it yet.
The upload would replace it. In practice that is a first deploy racing a bootstrap of the same
new app, which `check-workers` makes impossible in the order this section sets (bootstrap
first; the job refuses until it has run).

**`check-workers`: the guard.**

```sh
portfolio-app check-workers --env <preprod|production> [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
```

It is a command and action of its own (`actions/check-workers`), a step of the
deploy job: in production **before `migrate`**, in pre-prod before the deploy, after the
`preprod-data` job has migrated. It is not part of `check-env` or `check-access`: `check-env` reads files and
GitHub settings and is given no Cloudflare token, on purpose, and `check-access` answers a
different question (who may sign in) with a different permission, so a job that fails on one
says which thing is wrong. It asks the same three endpoints, 5 rounds in a row and 3 seconds
apart as the bootstrap's wait does, for each Worker the job deploys in that environment, and:

- exits 0 when all three report every Worker in every round;
- exits 1 at the first round in which one does not, naming the Worker, the endpoints, and the
  command that creates it, with `--repo` filled in (the action passes the job's own repo):

  ```
  ✗ Worker "time-track-backend-preprod" is not reported by Cloudflare on workers/services/<name>, workers/workers/<name>, workers/scripts/<name>/subdomain
  preprod: refusing, before anything is deployed. A deploy must not be what creates a Worker: …
  Create it from the owner's machine, which waits until Cloudflare reports it, then run this job again:
    portfolio-app bootstrap --env preprod --repo owner/time-track --clone <dir> --apply
  ```

- exits 1 as well when Cloudflare refuses the token or fails to answer: it does not guess.

It sends `GET`s only and never creates anything. One good round is not evidence, because the
answers can alternate, so a passing check takes about 12 seconds for each Worker. It does not
wait for a Worker that is missing: bootstrap has done that waiting, and a Worker reported in
some places only is exactly the state a deploy must not start in.

**The token.** Every call of the Workers step is made with the live deploy token. `check-workers`
asks with the token of the job's environment, the one the deploy itself asks with, so its answer
is the one the deploy will get. By Cloudflare's API reference the reads of `workers/workers/{name}` and
`workers/scripts/{name}/subdomain` need *Workers Scripts Read*, which *Workers Scripts Edit*
includes; the upload and the workers.dev write need *Workers Scripts Edit*. The reference does
not document `workers/services/{name}` at all, so its permission is not stated anywhere.
**This file does not list the deploy token's permissions**, so that it has them is not
confirmed from documentation. What supports it, short of that: by wrangler's source every
deploy reads `workers/services/{name}` and `workers/workers/{name}` and writes
`…/scripts/{name}/subdomain` with that token, and the apps' deploys pass; `verify-deploy` and
`status` read Worker deployments and versions with it in CI. The one request no deploy is known
to have sent with it is the `GET` of `…/scripts/{name}/subdomain`, which the reference puts
under *Workers Scripts Read*. A token that lacks a permission gets a `✗` that names it, in the
plan and in the guard.

**What no run has shown yet.** Nothing here has been sent to Cloudflare. Until an app's real
first deploy over a placeholder:

- that Cloudflare accepts the placeholder upload, and the workers.dev write, from the deploy
  token;
- that a Python Worker, deployed through `pywrangler`, deploys cleanly over a JavaScript
  placeholder;
- that wrangler's notice for such a Worker does not stop a CI deploy. Over a Worker last
  changed through the API, wrangler 4.177.0 prints *"You are about to upload a Worker that was
  last updated via the script API"* and asks for confirmation. Its source answers that
  confirmation with yes when it is not interactive, and aborts with exit 1 only under
  `--strict`. No deploy line in the workflows of time-track, election-atlas, site-themes,
  quiz-app, graph-notes or ai-chat-archive passes `--strict` (read 2026-12-29; scripts called
  from those workflows were not read). An app must not add it to a first deploy;
- that the first deploy takes the path wrangler uses for a Worker that exists. For such a
  Worker wrangler uploads a new version and then deploys it
  (`POST …/scripts/{name}/versions`), where a first deploy used to be one `PUT`. By the
  source, later deploys of the apps take that path already; a first deploy never has;
- how long Cloudflare's lag lasts. The wait's 5 rounds and 5 minutes are a choice, not a
  measurement: the one observed fault was half a second after the upload.

### `check-env`: a pre-prod deploy cannot touch a live resource

```sh
portfolio-app check-env [--domain <host>] [--clone <dir>] [--wrangler <path>…] [--path /<prefix>…]
                        [--allow-cron "<expr>"…] [--allowed-destination <email>…]
                        [--repo <owner/name>] [--files-only]
```

Wrangler copies some keys from the top level of a config into an environment that does not
state them (`routes`, `triggers`, `workers_dev`, `preview_urls` among them) and copies no
binding and no var. An `env.preprod` that states nothing therefore deploys a Worker named
`<name>-preprod` that takes over the live routes and runs the live cron
(`test/fixtures/wrangler-resolved.json` is wrangler's own reading of such a config). `check-env`
reads the config file itself, needs no Cloudflare token, and refuses unless:

| rule | `env.preprod` must |
|---|---|
| C1 | exist |
| C2 | state `routes`; each on `preprod.<domain>`, in the same zone, with a path the Worker has live; one for every live path. Only `site-shell` may hold the bare hostname, as a Custom Domain. The singular `route` is refused. |
| C3 | state `"workers_dev": false` and `"preview_urls": false` |
| C4 | state `triggers`; a cron listed there must be one of the live crons and be named with `--allow-cron` |
| C5 | restate every binding and var of the top level under the same names: D1 `<db>-preprod` with an id that is neither a placeholder nor a live id of any config in the repo and the same `migrations_dir`; R2 `<bucket>-preprod`; service `<service>-preprod`; and bind nothing the top level does not |
| C6 | hold no var or `define` value naming the live hostname (`HOME_ORIGIN` excepted: the shell's link home) |
| C7 | give any `send_email` binding `destination_address` or `allowed_destination_addresses`, within `--allowed-destination` (default: the config's `allowedEmails`) |
| C8 | (the top level) name no `-preprod` resource |
| C9 | bind no key-value store but `FLAGS`, the app's switch store: once, with a real id (32 hex characters, not a placeholder, no `preview_id`) that is not the live `FLAGS` id of any config in the repo. The top level is held to the same, and every config of a repo binds the same store in each environment. |

Two more refusals keep the rules honest. An environment may not set its own `name` or
`account_id`. And a key the check has no rule for is refused by name, at the top level and in
the environment: queues, Durable Objects, a key-value store other than `FLAGS` and the rest get
a rule when an app first uses them, not a silent pass. `test/check-env.test.mjs` holds the check's key lists against the
config schema of two wrangler releases.

**Every database says which of its columns hold a person's email address.** A seed copies live
rows into pre-prod, so `check-env` also refuses a repo whose configs bind a D1 database unless
`preprod/contact-columns.json` has an entry for it: the list of its contact columns, its
free-text columns and its columns declared as not an address, or an empty list for a database that stores no address
([Contact columns](#contact-columns-no-address-but-the-owners-in-the-copy)). The tool cannot
know whether an app stores addresses, so a missing file or a missing entry is never read as
"none": only the explicit empty list passes. This reads files only and runs with `--files-only`
too. A repo that binds no database needs no file.

For a Worker whose live routes are attached outside its config (a `--public` app), pass each
live prefix as `--path`; the pre-prod routes are then checked against `<prefix>*`. A TOML config
is refused: the tool reads JSON with comments only.

**The GitHub environments take jobs from `main` only.** With `--repo <owner/name>`,
`check-env` also asks GitHub (through `gh`, so it needs `GH_TOKEN` or a logged-in `gh`) how the
environments `preprod`, `production` and, when a config binds a database, `preprod-data` are
restricted, and exits 1 unless each has a custom
branch policy with exactly one entry, the branch `main`. An environment that does not exist,
takes jobs from any branch, from every protected branch, from any other or further branch or
tag, or that cannot be read, fails. The `check-env` action passes the job's own repository and
token by default, so an app's pull-request job checks it without being told; `files-only:
"true"` (`--files-only`) reads the files of the checkout alone. Without `--repo` the command reads files only
and says the environments were not read. For a public repo both readings answer with no token
at all (tried against `election-atlas` on 2026-12-29), so any job's token can make them. Not
verified: that a job's default `GITHUB_TOKEN` may read them in a private repository whose
workflow grants `contents: read` alone. GitHub's page says "Anyone with read access to the
repository can use this endpoint"; if a job is refused, the check fails and says the
environment could not be read.

### `check-access --env`: the sign-in layout, asked of the API

A deploy job runs it before its first deploy step. It reads the account's Access apps and
policies with the token of the job's environment instead of requesting pages, because Cloudflare has answered
GitHub's runners with a bare 403 on gated paths, which says nothing either way.

```sh
portfolio-app check-access --env preprod
portfolio-app check-access --env production --path /quiz --protected-path /quiz/play --public-path /quiz/view --public-path '/quiz/_next/*'
portfolio-app check-access --env production --path /elections --public
```

`preprod` passes when exactly one app holds the bare pre-prod hostname and nothing else, it is
attached to the reusable sign-in policy, it has no Bypass policy and no second Allow policy,
any Service Auth policy on it admits only the token `preprod-checks`, and no other app holds a
path on that host. It also reports whether that token expires. The deploy token cannot see the
account's service tokens (Cloudflare answers it with an empty list), so in a deploy job the
check passes a Service Auth policy that admits one single token and nothing else, and prints
that which token it is was not checked; `bootstrap-site --env preprod` checks that.

`production` keeps each app's layout as it is and applies three rules to it: every
`--protected-path` resolves (the way Access resolves: an exact destination first, then the
longest) to an app that asks for sign-in; every `--public-path` destination resolves to some
app; and an app with a Bypass policy that reaches the app's path holds nothing but the
`--public-path` destinations. With `--public`, no Access app may reach the path at all.
Without `--protected-path`, the app's path and a probe under it are the protected paths. It takes
one `--path`; an app with two live prefixes runs it once for each.

### `check-bindings`: what the pre-prod Workers are wired to

```sh
portfolio-app check-bindings [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
```

A token that may deploy a pre-prod Worker may deploy it wired to **any** database, bucket or
settings store of the account: Cloudflare asks for no permission on the resource that is bound.
`check-env` reads the config a job is about to deploy, so it says nothing about a deploy made
outside a job with the raw token. `check-bindings` asks Cloudflare about each config's
`-preprod` Worker, reading its settings and every version it is serving, and refuses:

- a D1, R2, service or `FLAGS` binding that is not the pre-prod twin of the live config's binding
  of the same name (the database `<db>-preprod` by the id Cloudflare gives that name, the bucket
  `<bucket>-preprod`, the Worker `<service>-preprod`, the store `<repo>-flags-preprod`);
- a `send_email` binding with no destination limit, or with a destination `env.preprod` does not
  state;
- any kind of binding it has no rule for (`plain_text`, `json`, `secret_text`, `secret_key`,
  `assets` and `version_metadata` reach no resource and pass);
- a workers.dev address or preview addresses that are on;
- a route or Custom Domain that is not on `preprod.<zone>`;
- a Worker that does not exist.

It only reads, with the live deploy token (`CLOUDFLARE_API_TOKEN`, or the keychain); a read
Cloudflare refuses is a failure. `release-gate` runs it, so a release is refused while a pre-prod
Worker of the app reaches further. Run it for each app daily from the fleet's machine, on a clone
at the commit pre-prod runs.

It is detection, not prevention: somebody holding a raw pre-prod token can read or change live
data through a wired Worker until a run notices, and can put the binding back before one does.
It looks at the Workers the clone's configs name and at no other.

### `audit-read`: what the pre-prod tokens called

```sh
portfolio-app audit-read [--d1-key <token name>…]
```

Reads the account's token list and its audit log for the last 48 hours. A call is matched to a
token by the token's id (`actor.token.id`), because real records often carry no name. That takes
`Account API Tokens Read` and `Audit Logs Read` on the account. **The live deploy token cannot
do it** (Cloudflare refused it the token list on 2026-12-30): use a read-only token of its own,
given in `CLOUDFLARE_API_TOKEN` for this command only. If the dashboard does not offer
`Audit Logs Read`, Cloudflare's API reference also accepts `Account Settings Read`. It
reports every call a token named `preprod-…` made that no deploy job makes, with the caller's
address, refused calls included. `preprod-data` may call the D1 paths and `/graphql`.
`preprod-<app>` may call its own `<app>…-preprod` Workers, read the Access apps, policies and
service tokens, and read the zones and a zone's routes. `--d1-key preprod-election-atlas` lets
that one call D1 too. The data token's writes to a live database are not told apart from its
normal D1 calls. One call more is excused, so that [`keys renew`](#keys-renew) does not turn the
run red: `GET /accounts/{id}/tokens/verify` by a `preprod-…` token within 15 minutes after the
log shows a successful (200) roll of that same token (`PUT …/tokens/<its id>/value`), from the
same address as the roll. Any other verify is reported. A call by an API token the log gives no id for also fails the run. A token that
is not in the account's list and that the record does not name (a user's own, or one deleted
since) is counted and not checked. If the account's list holds no token named `preprod-…`, the
run fails and says that nothing was checked, so it is red until the first pre-prod token exists.
Exit 0 only when at least one pre-prod token was recognised and there is nothing to report. It
prints addresses: run it on the fleet's machine, not in a public job.

The rule is the strictest that the plan allows. Which calls wrangler makes with a per-Worker
token has not been seen; the first real deploys will show whether the rule needs more.

### `migrate` and `seed`: the D1 step

```sh
portfolio-app migrate --env <preprod|production> [--clone <dir>] [--wrangler <path>…]
portfolio-app seed --env preprod [--clone <dir>] [--wrangler <path>…]
```

Both run `npx wrangler@4.152.0`, the same version for every app, with the job's
`CLOUDFLARE_API_TOKEN` (on the owner's machine the live deploy token) in the child's environment. In pre-prod, before anything else, they read each target database by its
id through the Cloudflare API and refuse unless its name is the derived `<db>-preprod`: a
wrong id pasted into `env.preprod` stops there, not at a dropped table.

`migrate`, for each database a config binds:

1. compares the migration files with the database's migrations table;
2. in `preprod`, if one is pending, seeds that database first, so the migration is rehearsed on a copy
   of today's prod at prod's schema level;
3. prints the D1 Time Travel bookmark (the point to restore to; not for a pre-prod copy that
   still [lacks a declared contact column](#contact-columns-no-address-but-the-owners-in-the-copy)) and runs
   `wrangler d1 migrations apply`;
4. in `preprod`, [proves the declared contact columns](#contact-columns-no-address-but-the-owners-in-the-copy)
   after the migrations, redacts the free-text columns and scans every other column for an email
   address, also when a migration failed, since one before it may have been applied; if any of these fails, the database
   is emptied. A failed migration empties it without that proof when the seed did not find a
   declared contact column;
5. runs `PRAGMA foreign_key_check` and fails if it returns a row, saying that the migration
   was applied and is not rolled back. The check runs when nothing was pending too, so
   re-running a failed job does not pass over the violation;
6. prints which tables' row counts the migration changed: their names, with `(new)` or
   `(dropped)` where that applies, and never a count
   ([What `seed` and `migrate` print](#what-seed-and-migrate-print-no-figure-about-the-data)).

`wrangler d1 migrations apply` reports the commands it ran and no rows read or written, so the
tables whose row count changed are what a pre-prod run gives as a forecast of the same migration
on prod. For the counts themselves, query the database on your own machine.

`seed` replaces each pre-prod database with a copy of prod: export prod, reorder the dump, drop
every table and view of the twin, import the dump, replace other people's email addresses in the
app's contact columns and prove it
([below](#contact-columns-no-address-but-the-owners-in-the-copy)), check the copy, run
`preprod/after-seed.sql` from the app's repo if there is one, redact the addresses inside the
declared free-text columns, scan every other column for an email address, prove the contact
columns again if either of the two ran, delete the dump. The dump carries
prod's migrations table, so afterwards the twin is at exactly prod's schema level. If the
import, the contact columns, the check, `after-seed.sql` or the scan fails, the twin is emptied again, so
pre-prod never keeps a copy whose stored keys and addresses were not cleared; the next `migrate`
or `seed` fills it.

Before either command copies anything in pre-prod it reads `preprod/contact-columns.json` and
refuses a repo with a database and no entry for it, and, when a contact column or a free-text column is declared, a run the
owner's address did not reach. `migrate --env preprod` refuses then whether or not a migration
is pending, so the refusal does not wait for the day one is. `migrate --env production` reads
neither.

The export writes each table's `CREATE TABLE` followed by its rows, in the order the tables
were created, and D1 refuses a row whose foreign key names a table that does not exist yet
(`no such table: main.<table>`). A database in which a referenced table was created after a
table that references it, as any migration that adds such a table does, therefore exports to a
dump D1 cannot import. So before the import `seed` moves statements, without changing one:

1. every `CREATE TABLE`, then every `CREATE UNIQUE INDEX` (a foreign key may point at columns
   that are unique only through one, and a row is refused until it exists);
2. each table's rows, a referenced table's before the rows of a table that references it;
3. the rest as the export wrote it, after every row: `sqlite_sequence`, the other indexes,
   triggers (so none fires on a copied row), views.

Parents first is what lets the copy load without leaning on the `PRAGMA defer_foreign_keys`
the export starts with. Two kinds of rows still need it: those of tables that reference each
other in a cycle, and a row that references a later row of its own table. The twin's tables
are dropped in the matching order, a table only after every table that references it.

The check after the import: the twin has as many tables as the dump creates, each has as many
rows as the dump inserts, and `PRAGMA foreign_key_check` returns nothing. It runs before
`after-seed.sql`, which may delete rows. The dump is read into memory to be reordered, so a
database whose dump does not fit in a string (about half a gigabyte) cannot be seeded this way.

`after-seed.sql` runs at prod's schema level, before any pending migration, so it may name only
tables and columns prod already has. Statements for a new table or column go in once the
migration that adds it has been released to prod, and before the next seed; statements for a
dropped one come out at the same point. Otherwise the file fails, and with it every pre-prod
deploy that has a migration pending. An app whose prod database is still empty has no
`after-seed.sql` until its first release.

`seed` refuses any target that is not the derived twin of its source
with a database id of its own, and keeps the dump, which holds real rows, outside the checkout.

#### What `seed` and `migrate` print: no figure about the data

Three of the apps' repos are public, so the log of every deploy job of theirs is public. The rule
for those logs is the owner's: they carry no figure about the data. No row count, no value, no
row, no statement text. `seed` and `migrate` keep it themselves, in every environment, on
success and on every failure, so an app needs no filter over what they print.

**The comparison of counts is one line.** After the import `seed` compares the twin with the
dump, table for table, and prints

```
"demo-preprod": copying prod into it
  counts match: yes
seeded "demo-preprod" from a copy of prod: no foreign-key violation
```

or `  counts match: no`, and then fails and empties the twin:
`the copy in "demo-preprod" does not have the export's tables and rows`. Neither number is
printed, nor which table differs, nor how many tables there are. The line is printed where the
comparison is made, once for each database copied, by `seed` and by the seed inside
`migrate --env preprod` alike. A run that fails before the comparison (the export, the import)
prints no such line: nothing was compared.

**What else they print**: names (databases, tables, columns, migration files), yes/no lines for
the contact columns, the columns declared as not an address and the scan, and the Time Travel bookmark. No line counts anything, the
migrations included: `migrate` says `migrations pending`, names the files it applies, and ends with
`preprod: migrations applied` or `preprod: no migration to apply`. A foreign-key violation is reported
with the tables it is in, not with how many rows. After a migration, `migrate` prints
`row counts changed in: notes (new), users`, or `no table`: which tables, never by how much.

**Nothing of wrangler's output is passed on as it is.** Every wrangler process runs with its
stdout and stderr captured, so its own lines (`Executed 51022 queries … rows read, … rows
written`, the size of the database, a progress table) never reach the job's output. When a
wrangler command fails, the tool prints one thing of what it said:
the error reason with its SQLite or D1 code, such as
`[ERROR] no such table: main.country: SQLITE_ERROR`, and for a failed migration the file that
failed, `[ERROR] Migration 0007_notes.sql failed`. In a reason:

- statement text is never printed: everything from the first `VALUES (` to the end of the output
  is dropped before the reason is looked for, and whatever the reason has in quotes is shown as
  `"…"` (SQLite quotes the statement there, as in `near "…": syntax error`);
- of a failed CHECK constraint only the name shows: `CHECK constraint failed: age_is_positive`.
  For one with no name SQLite gives the constraint's expression instead, which is shown as `…`;
- every word that starts with a digit is shown as `#`, since D1 may say which row, at what
  offset, of what size or after how long: `at row # of # (# MB)`. The code that ends the reason
  stays: `[code: 7500]` is D1's name for a kind of error;
- anything around an `@` is shown as `…`;
- the deploy token, the account id and the owner's address are masked. Table and column names
  still show.

If there is no such reason, the tool prints only that the output is withheld, and so it does
whenever a query that drops, counts or checks the copy fails. A failed migration is treated the
same, in pre-prod and in live: up to `v5.0.0` the end of its output was printed as wrangler
wrote it.

The places where the tool reads what wrangler printed, each checked for this, are all in
`lib/data.mjs`: the export of the live database; the import of the dump; the file that replaces
the contact columns; `preprod/after-seed.sql`; the file of the redaction and the scan;
`d1 migrations apply`; and every `d1 execute --json` query (the pending migrations, the tables
and their columns, the counts, the foreign-key check, the proofs, the scan's answer, the drops).
The first six go through the reason reader above. A `--json` answer is parsed, and of a failed
one the same reason reader is all that is printed. Neither command writes to the job summary,
sets a step output or prints an annotation.

**Where the row counts are: nowhere.** The counts would be useful to the owner, so the
question was whether a job can put them somewhere only the owner can read. On a public repo it
cannot. Read in GitHub's documentation on 2026-12-29:

| place | who can read it |
|---|---|
| the log of a step, the job summary, annotations | everyone who can read the repo, which for a public repo is everyone with a GitHub account: "You must be logged in to a GitHub account to view workflow run information, including for public repositories". The summary is "shown on the workflow run summary page"; the pages read name no narrower audience for it or for annotations |
| an artifact | the same: "Read access to the repository is required" to download one, and "Anyone with read access to the repository can use" the artifacts API |
| a cache | any workflow of the repo, and a pull request from a fork: it "can also restore caches created in the base branch, including base branches of forked repositories" |
| a step output or job output | the documentation describes no page and no API that shows one, to the owner or to anyone else: it is there for the later steps and jobs of the same run. So it is not a place the owner could read the counts from, and a later step that prints or uploads it puts it in one of the rows above |
| a file on the runner | a GitHub-hosted runner is "a new virtual machine" for each job, and the documentation describes no way to read its disk once the job has ended |

So nothing a job can write to is both private and still readable afterwards (the pages read
describe no store that only a repo's admins can read), and no private place was
invented: no upload to another service, no encrypted artifact. **The tool writes the counts
nowhere, in CI or anywhere else**, and has no option that prints them. A person who wants the
figures queries the database directly on their own machine, for example:

```sh
npx wrangler@4.152.0 d1 execute <database> --remote --command 'SELECT count(*) FROM "<table>"'
```

Not verified: what GitHub shows of a step output when debug logging is turned on for a run. The
tool sets none, so nothing depends on it.

To see the whole of wrangler's output, repeat the step on your own machine, in an empty directory outside any
checkout that holds a copy of the app's `wrangler.jsonc`, and delete the directory afterwards: it
holds real rows. `<tool>` is the absolute path of this skill's `scripts` directory.

```sh
npx wrangler@4.152.0 d1 export <live database> --remote --output dump.sql
node --input-type=module -e 'import { readFileSync, writeFileSync } from "node:fs";
  import { orderDump } from "<tool>/lib/dump.mjs";
  writeFileSync("dump.sql", orderDump(readFileSync("dump.sql", "utf8")).sql);'
npx wrangler@4.152.0 d1 execute <live database> --local --file dump.sql
npx wrangler@4.152.0 d1 execute <live database> --local --file <checkout>/preprod/after-seed.sql
```

`--local` keeps the last two away from Cloudflare, so they show an error in the SQL, not one that
only the remote service gives. For a failed migration, add
`npx wrangler@4.152.0 d1 migrations apply <live database> --local` after the import: it runs
the pending files on the copy and prints what `migrate` withholds.

#### Contact columns: no address but the owner's in the copy

Some of the apps store other people's email addresses (time-track's users, quiz-app's takers),
and a seed copies them. The owner's rule for every app is: in a pre-prod copy, every stored
address of a person other than the owner is replaced by `user-<id>@preprod.invalid`, and the
owner's own stays, so the owner signed in on pre-prod sees their own data. `.invalid` is a reserved name (RFC 2606): no
mail can be delivered to it. An address inside free text, a note or a chat message, becomes
`redacted@preprod.invalid` and the text around it stays. A column whose values hold an `@` and are not addresses, a label
that joins a model's name to the URL its calls go to, stays as copied and is held to a declared
[shape](#the-shape-not-an-address). Names, times and every other column stay as copied, and every
table keeps live's row count, so a migration is still rehearsed on the same rows.

**The declaration** is `preprod/contact-columns.json` in the app's repo. It sits beside
`preprod/after-seed.sql` and `preprod/secrets.json` because that is where the tool already reads
what an app says about its pre-prod copy, and because a file in the checkout is the one thing
`check-env` in a pull request (no token), the seed on a runner and `bootstrap` on the owner's
machine can all read. It maps each live database name to its list:

```json
{ "time-track": [
  { "table": "users", "column": "email", "id": "id" },
  { "table": "notes", "column": "body", "freeText": "what a person typed into a note, which may quote an address" },
  { "table": "calls", "column": "endpoint", "notAddress": "a model's name, an @ and the URL it is called at", "pattern": "*@https://*" }
] }
```

An entry is one of three kinds, and a column has at most one entry:

| entry | what the seed does with the column |
|---|---|
| `table`, `column`, `id` | a **contact column**: it stores an address. Every value but the owner's is replaced, and that is proved. `id` is the column of the same table the placeholder is built from: the row's primary key. It must be unique wherever `column` is, and must be neither a contact column nor a free-text column itself |
| `table`, `column`, `freeText` | a column of **free text**, in which a person may have written an address: a note, a chat message. Every address inside the text but the owner's is [replaced in place](#the-redaction-free-text) by `redacted@preprod.invalid`, and the [scan](#the-scan-every-other-column) then looks at the column like any other. `freeText` is the reason, in words, on one line; an entry without one is refused. Not for a column that is `UNIQUE`, where two rows would get the same placeholder, nor for a [generated column](#the-scan-every-other-column) |
| `table`, `column`, `notAddress`, `pattern` | a column whose values hold an `@` and are **not addresses**: `<model>@https://host/path`. Nothing in it is changed. The scan holds every value that is not NULL to its [shape](#the-shape-not-an-address): it matches `pattern` in full and does not read as a mailbox, or the seed fails. `notAddress` is the reason, in words, on one line; `pattern` is a `GLOB` that must itself spell out a URL scheme directly after its last `@`, and a value holds as many `@` as its pattern does. An entry without a reason, without a pattern or with a loose one is refused |

An app that stores no address writes the empty list, `{ "election-atlas": [] }`. A database with
no entry is refused by `check-env`, `seed` and `migrate --env preprod`; an entry that is none of
the kinds or two at once, one with a key of none, a column named twice, or a file that is not this shape
is refused too. The file is JSON with comments. `check-env` prints each free-text column with
its reason, and each column declared as not an address with its pattern and its reason, so the
pull request that declares a column shows why. A contact column or a free-text column needs the owner's
address, which stays: a seed without it is refused. A file whose only entries are of the third
kind needs it no more than an empty list does.

**The rewrite** runs straight after the import, before the copy is checked and before
`after-seed.sql`, inside the same failure envelope: if it fails, the twin is emptied. For each
contact column:

- a value that equals the owner's address stays exactly as stored;
- every other value becomes `user-<id>@preprod.invalid`, from that row's `id` column;
- NULL and a value that is empty once trimmed hold no address and stay as they are.

The owner's address is trimmed and lower-cased; a stored value counts as the owner's when
`lower(trim(value))` equals it, which is how the apps store addresses. SQLite's `lower` folds
ASCII letters only and its `trim` removes spaces only, so any other spelling of the owner's
address is replaced like anyone else's. Placeholders are distinct where the `id` is, so a
`UNIQUE` constraint on the column keeps holding; an `id` that is not unique fails the rewrite on
such a column, and the seed with it. A trigger on a declared table would fire on the rewrite and
change rows the copy must keep, so the triggers of those tables are dropped for the rewrite and
created again, word for word, by the same file.

**The proof** follows at once, and it is strict. For each contact column the seed asks the twin for the values
that are not their own row's placeholder and compares them with the owner's address: the count
of values that are neither must be 0, or the seed fails and the twin is emptied. When there is an
`after-seed.sql` or a free-text entry, the proof runs once more after the scan, so a statement there that stores another
address in a declared contact column, a test user's for example, fails the seed too: such a row must use
its own placeholder. The log gets
one line for each column, from the last proof, and nothing else about it, no count, no value, no
statement:

```
"demo-preprod": copying prod into it
  counts match: yes
seeded "demo-preprod" from a copy of prod: no foreign-key violation
  contact columns: users.email: placeholders verified: yes
  contact columns: invites.sent_to: placeholders verified: yes
```

A failed proof reads `contact columns: users.email: placeholders verified: no; "demo-preprod"
was emptied again, …`. An app with the empty list gets
`contact columns: none declared for "<db>" in preprod/contact-columns.json`, so a log shows that
the copy was left as copied because the app said so.

<a id="the-scan-every-other-column"></a>
**The scan: every other column.** The list of contact columns is the app's, and a list can be
wrong: a column nobody thought of, a JSON value that carries a contact, a column a migration
filled. So after `after-seed.sql`, and after the [redaction](#the-redaction-free-text) of the
free-text columns, a seed reads every other column of
the copy and looks for a value shaped like an email address. One that is neither the owner's
address nor a placeholder fails the seed and the twin is emptied. No column is excused, so after
a seed no column holds an address the scan can see but the owner's and placeholders; what an app
chooses is how a column is cleaned:

```
preprod/contact-columns.json does not name notes.body, users.backup_email, and in "demo-preprod"
a value there is shaped like an email address that is neither the owner's nor a placeholder:
declare each in preprod/contact-columns.json, as a contact column ({ "table", "column", "id" })
so that the whole value is replaced, or, when it is free text in which people may have written an
address, as { "table", "column", "freeText": "<the reason>" } so that the addresses inside it
are, or, when its values hold an at sign and are not addresses (a model's name joined to a URL),
as { "table", "column", "notAddress": "<the reason>", "pattern": "<their shape>" } so that the
copy keeps them and each is held to that shape; "demo-preprod" was emptied again, …
```

It names every such column of the database at once, table and column and nothing else: no
value, no row, no statement, and not how many. A seed that finds nothing prints `contact
columns: every other column scanned: no email address found but the owner's and placeholders`. So an empty list is checked too:
it is the app saying it stores no address, and the scan is what holds it to that.

*What "shaped like an email address" means.* A value is looked at when SQLite stores it as
text, and it is lower-cased first. It is a finding when either holds:

- **inside the value**: somewhere in it there is an `@` with a letter, a digit or one of
  `._%+-` directly before it, a letter or a digit directly after it, and later a `.` directly
  followed by two letters. That is `ada@example.com` in a sentence, in a JSON value, in a URL
  (`https://ada@files.example.com/…`);
- **the whole value**, without the spaces, tabs and line ends around it, is
  `something@something.xx`: one `@`, something before it, after it a `.` with at least two
  characters behind, and no space, tab, line end, `/` or `"` inside (so compact JSON such as
  `{"handle":"@ada","site":"x.com"}` is not one). This sees an address written in
  any script, which the first rule, made of Latin letters, does not.

D1 has no regular expressions, so both are `GLOB` patterns, and they are wider than an address
in one way: the first cannot say that the dot belongs to the `@`, so `see x@y, then a.bc` is a
finding. They are narrower than "has an `@`" on purpose: `thanks @ada`, `https://example.com/@ada`,
`RAM KUMAR @ PAPPU`, `admin@localhost` and `FIRST@ALIAS.Y` are not findings (election-atlas's
published candidate lists write an alias in the last three forms). A file name such as
`logo@2x.png` is one. A finding that is no address is answered like any other: the column is
declared, and what looked like an address becomes a placeholder. The one kind of value that is
kept is a label of the form `<model>@https://host/path`, in a column declared as
[not an address](#the-shape-not-an-address).

The owner's address and placeholders are no finding wherever they stand, as a whole value or
inside longer text, so `{"email":"<the owner's>"}` in a settings column needs no entry. Before
the patterns run, each occurrence of the owner's address and each `@preprod.invalid` is taken
out of the value. An occurrence with more of an address around it belongs to someone else and
is a finding: more before the owner's (`xowner@…`), or more after either
(`…@example.com.au`, `…@preprod.invalid.example.com`). Straight after a JSON escape (`\n`, `\t`,
`\u00e9`) the owner's own address counts as somebody else's too, since the escape's last
character reads as part of the address: an undeclared column that holds it there fails the
seed. In the scan, then, a placeholder is any
address at `preprod.invalid`, whatever stands before the `@`; only in a contact column can the
tool tie `user-<id>` to its row, and that strict proof is unchanged. The domain is reserved, so
no person has an address there.

*Which columns.* Every column of every table of the app, whatever type it declares. In SQLite
a declared type is an affinity, not a rule: a column declared `INTEGER` or `BLOB` stores
`ada@example.com` as text all the same, so no table is left out for having "no text column".
Two kinds of column cannot hold text, a rowid alias (`INTEGER PRIMARY KEY`) and a column of a
`STRICT` table declared `INT`, `INTEGER`, `REAL` or `BLOB`; the scan does not single them out,
it asks each value what it is stored as (`typeof(value) = 'text'`) and they never match. What
follows from that rule:

| what | how the scan treats it |
|---|---|
| a table `WITHOUT ROWID` | scanned like any other; the scan uses no rowid |
| a generated column | scanned: it is a column, and one that joins two other columns around an `@` holds an address neither of them does. It cannot be changed, so it cannot be declared a contact column or free text: such an entry that names one fails the seed before anything is replaced, and so does one whose column a migration makes a generated one. When it holds an address, the message says to change the columns it is computed from in `preprod/after-seed.sql`, which runs before the scan. Declaring those columns helps only when one of them holds the whole address by itself: a column that holds half of one (a name or a host, no `@`) has nothing a free-text entry can find, and a contact-column entry for one half leaves the other half in the generated value |
| a value stored as a `BLOB` | not looked at, whatever its bytes spell: it is not text |
| a view | not scanned: it stores nothing, and what it shows is in a table that is |
| a virtual table (FTS5) | scanned where its text is stored: in the ordinary tables it keeps beside it, under their own names (`notes_fts_content.c0`). A seed never meets one, since D1 refuses to export a database that has one; a migration can make one |
| SQLite's and Cloudflare's own tables (`sqlite_…`, `_cf_…`) | not scanned: the copy does not carry them |
| a declared contact column | not scanned: it has the strict proof |
| a column declared as not an address | read in the same pass, and held to its [shape](#the-shape-not-an-address) in place of the two patterns: every value of it would be a finding to them |

The log gets the one line above for all these columns, and one more for each column declared as
not an address ([The shape](#the-shape-not-an-address)): not which free-text column held an
address, and not how many, on a public repo or a private one. The tool cannot tell them apart in a way that lasts. GitHub gives a run
no variable for it, and a private repository that is made public shows the logs of its earlier
runs to everyone ("Actions history and logs will be visible to everyone", GitHub's page on
repository visibility, read 2026-12-29). A free-text entry whose column the copy does not have
gets a line that says so, with the table and the column.

*How it runs.* One statement reads a table's rows once, for up to 32 of its columns; a wider
table takes several statements, each of which reads its rows again. The limit is there because
D1 refuses a wider statement: wrangler 4.152.0's local D1 ran the scan of 74 columns in one, and
refused 75 (`out of memory: SQLITE_NOMEM`) and 100 (`Expression tree is too large (maximum depth
100)`). The statements name the owner's address, so, like the rewrite, they are a file of their own outside
the checkout that is deleted as soon as wrangler has run it. A file's answer cannot be read
back from wrangler, so the file writes it into a table of the twin,
`_portfolio_app_contact_scan`, one row for each statement with the table's name, the part of it
that was scanned and a `0` or `1` for each column; the next query reads that table and drops it, and names no address. An answer
that lacks a table, a part or a column fails the seed: no answer is never read as "no address".

*When it runs.* At the end of every seed, the redaction directly before it; and after the migrations in `migrate --env preprod`,
with the two proofs below, so a migration that writes an address into a column nobody declared
fails the run. When a declared contact column is still to come with a pending migration, the seed's own
scan waits for that migration too, because until then the addresses are in the copy under a name
the file does not have; `migrate` prints `the other columns are scanned after the migration`.

*The owner's address in the scan.* A run that declares no contact column and no free-text column does not need the
owner's address, and bootstrap sets no secret for it. If the address reaches the run all the
same, the scan uses it. If it does not, the owner's own address counts as anyone's, and the
message says so. A column that holds an address, even if only the owner's today, is a contact
column: declare it.

*What a scan reads on D1.* Every row of every table, once (once for every 32 columns begun): a scan cannot read less and still
have looked at every value. D1's free plan allows 5,000,000 rows read and 100,000 rows written a
day, and counts a row read for each row a query scans (Cloudflare's pricing page, read
2026-12-29). For election-atlas, the largest database: 106,439 rows in 24 tables and 166
columns, counted on 2026-12-29 in a local SQLite file built from its three migrations and the
data commit it pins, with its own import script; the live database was not read and may hold
more. One scan is then about 106,000 rows read, 2.1% of the day's allowance, and it writes one
row for each table. Free-text entries add one more read of every row of each table that has a
free-text column (for every eight such columns begun), and one row written for each row that held
an address. A pre-prod deploy that seeds once scans once. One with a pending migration
whose workflow also has a `seed` step scans three times, 6.4%: the step's seed, the seed inside
`migrate`, and after the migrations. On that local file the scan's statements took a third of a
second and found nothing. Not measured: what D1 itself reports for these statements.

<a id="the-redaction-free-text"></a>
**The redaction: free text.** Directly before each scan, in the same file, every address inside
the declared free-text columns is replaced by `redacted@preprod.invalid`, and the rest of the
text stays:

| before | after |
|---|---|
| `ask ada@example.com, not me` | `ask redacted@preprod.invalid, not me` |
| `{"email":"ada@example.com","n":1}` | `{"email":"redacted@preprod.invalid","n":1}` |
| `https://ada@files.example.com/a` | `https://redacted@preprod.invalid/a` |
| `https://example.com/@ada/post` | the same |

The owner's address stays, in any case of letters, unless more of an address is around it or it
stands straight after a JSON escape (the limits below); a placeholder stays unless more of an
address follows it. JSON stays valid JSON, an address straight after an escape such as `\n` or `\u00e9`
included. Only a row the scan would find is written, so a second run writes nothing. A
value the scan still finds afterwards becomes the placeholder whole: one that as a whole is an
address in another script, for example.

SQLite has no regular expressions, so one `UPDATE` for each table (for up to eight of its
free-text columns) walks each value with a recursive query, one `@` at a time. Its limits:

- **What the scan cannot see is not redacted either**: an address stored as a `BLOB`, or one in
  another script inside longer text.
- **It takes more than addresses.** In a value the scan finds, every `@` with an address
  character before it and a letter or digit after it is replaced, with the run of address
  characters around it: `logo@2x.png` and `react@18.2.0` become the placeholder too.
- **The owner's address straight after a JSON escape is lost.** After `\n`, `\t` or `\u00e9` it
  counts as somebody else's, as in the scan, and becomes the placeholder. The tool cannot tell
  it from an address that begins with the escape's last character.
- **One long value with many `@` is slow.** The cost of a value grows with the number of `@` in it
  times its length ([measured](#redaction-cost)). Only values the scan finds are walked. A run past
  a time limit of a remote D1 would fail the seed and empty the twin; what that limit is was not
  verified.
- **It fires the app's triggers on the twin**, as any `UPDATE` does; only the rewrite of the contact
  columns puts triggers aside. A trigger that stamps a row stamps the redacted ones. One that writes the old
  text somewhere else does not get an address past the seed: the scan runs after the redaction
  and the proof of the contact columns after the scan, so the seed fails and the twin is emptied.

<a id="the-shape-not-an-address"></a>
**The shape: a column that holds an `@` and no address.** quiz-app labels a model endpoint as
the model's name joined by an `@` to the URL its calls go to, `<model>@https://host/path`, in
a ledger column that is NULL for older rows and in a primary key. Every such value is a finding
to the scan: a letter before the `@`, a letter after it and, later, the dot of the URL's host
and two letters. Neither other kind of entry is true of it: a contact column would turn the
label into `user-<id>@preprod.invalid`, and free text would redact a key the app groups on (and
cannot be declared for a `UNIQUE` column at all). So the column is declared for what it is,
with the shape its values have and the reason:

```json
{ "table": "evaluation_calls", "column": "endpoint",
  "notAddress": "a model's name, an @ and the URL its calls go to", "pattern": "*@https://*/v1/messages" }
```

The copy keeps the column exactly as copied, and the entry excuses nothing: in the same pass
that scans the other columns, every value of it is held to the rule below, and one value that
breaks it fails the seed and empties the twin, as an address in an undeclared column does.

*The pattern* is a `GLOB`, compared by SQLite with the whole value and with the case of its
letters. D1 has no regular expressions; `GLOB` is built in and is what the scan's own patterns
are, and `LIKE` would ignore the case of letters and read `_`, which names are full of, as "any
character". Of `GLOB` a pattern takes `*` (any text, or none), `?` (one character) and
characters that stand for themselves. `check-env`, `seed` and `migrate --env preprod` refuse,
before anything is copied:

| refused | why |
|---|---|
| a pattern that is not a line of text, or is empty | there is nothing to compare with |
| one longer than 50 bytes | D1 refuses a longer `GLOB` pattern |
| one that holds `[`: `[@https://]*`, `*[a-z]@https://*` | a character class. The first holds the text `@https://` and requires one character of a set; the tool reads what a pattern requires from its text, so it takes no class |
| one made of `*` and `?` alone: `*`, `**`, `?*` | it names no character of a value, and `*` matches any text |
| one whose last `@` has no URL scheme and `://` spelt out directly after it: `*@*`, `*@*.*`, `*@*@*`, `*@*://*`, `*@http?://*`, `*@example.com://*`, `*https://*`, `*@https://*@*` | it does not itself require what makes a value no address. The one such feature the tool knows is a scheme directly after the last `@`: a letter, then letters, digits, `+` or `-`, with no `*` or `?` in it and no dot, so that `@example.com://` is none |

`*@https://*` is the loosest pattern for a label with one `@`; `*@https://*/v1/messages` and
`opus-*@https://api.example.com/v1/messages` say more. A model's name that holds an `@` of its
own is admitted only by a pattern that spells that `@` too, before the last one:
`*@*@https://*` takes `name@20240620@https://host.example/path`, and `*@https://*` does not.

*The rule for a value.* NULL passes. Any other value passes only when all five hold:

1. **it is text**: a number or a `BLOB` fails, whatever it spells;
2. **it matches the pattern in full**: an empty string, a label of another form
   (`provider:model`), another scheme, the scheme in upper case or text behind the pattern's end
   fails;
3. **it holds exactly as many `@` as the pattern spells.** `*` would match an `@` too, so this
   rule is the tool's: an `@` in the name is there because the declaration says so;
4. **it does not read as a mailbox.** This rule is the tool's, and no pattern changes it. It is
   made on the text after the value's *last* `@`: in a mailbox a host name stands there, and
   here the scheme the pattern spells out must stand there, directly. Anything else after the
   last `@` is read as a mailbox's host, so nothing behind the scheme can hold an `@`;
5. **the text before the last `@` holds no `@` with a dot anywhere after it.** This rule is the
   tool's too. A model's name may hold an `@`; what may be a mailbox may not stand where the name
   does. It is stricter than the [scan's own patterns](#the-scan-every-other-column), which want
   two characters behind the dot, and it has no exception: the owner's address and a placeholder
   fail there as well.

| value | with `*@https://*` | with `*@*@https://*` |
|---|---|---|
| `model@https://host.example/path` | passes | fails, rule 3 |
| `name@20240620@https://host.example/path` | fails, rule 3 | passes |
| `a@b.c@https://x`, `a@b.co@https://x` | fail, rule 3 | fail, rule 5 |
| `ada@example.com@https://host.example/path`, `name@1.50@https://host.example/path` | fail, rule 3 | fail, rule 5 |
| the owner's address or a placeholder, then `@https://x` | fails, rule 3 | fails, rule 5 |

And with `*@https://*` alone:

| value | passes | by |
|---|---|---|
| `ask ada@example.com, then model@https://host.example/path` | no | rule 3 |
| `user@host.tld`, `USER@HOST.TLD`, `用户@例子.中国`, `user@localhost` | no | rules 2 and 4: no scheme after the last `@` |
| `user@host.tld/path`, `user@host.tld and more` | no | rules 2 and 4: trailing text does not make a host a scheme |
| the owner's own address, a placeholder | no | rules 2 and 4: neither is a model endpoint |
| `model@https://someone@host.tld/path`, `model@https://host.example/path?to=ada@example.com` | no | rules 3 and 4: the last `@` is one too many, and is not followed by the scheme |
| `model@https://host.example/@handle` | no | rules 3 and 4, though it holds no address: the tool cannot tell |
| `MODEL@https://HOST.EXAMPLE/PATH`, `模型@https://例子.中国/路径` | yes | case counts only where the pattern spells letters; the host may be in any script |
| `MODEL@HTTPS://HOST.EXAMPLE/PATH`, `model@http://host.example/path` | no | rules 2 and 4: the scheme is compared as the pattern spells it |
| `provider:model`, the empty string, `42`, a `BLOB` | no | rules 1 and 2 |

A failure names the table and the column and nothing else: no value, no row, not how many, and
not which of the rules:

```
contact columns: evaluation_calls.endpoint: declared shape verified: no:
preprod/contact-columns.json declares it as "notAddress", and in "demo-preprod" a value there
breaks the declared shape: text that matches the pattern in full, with exactly as many at signs
as the pattern spells, the pattern's scheme directly after the last one, and before that one no
at sign with a dot anywhere after it. If the column holds addresses, declare it as a
contact column or as free text instead; if its values have another shape, correct the pattern;
"demo-preprod" was emptied again, …
```

A seed that finds every value as declared prints one line for each such column, with no figure:
`contact columns: evaluation_calls.endpoint: declared shape verified: yes`. An empty table and a
column of NULLs are as declared.

*When it runs, and a column the copy lacks.* The check is part of the scan, so it runs at the end
of every seed and again after the migrations in `migrate --env preprod`, where a migration that
writes an address, or any other value, into such a column fails the run. A declared column that
no table of the copy stores is no error, as for free text: it holds no value that could be an
address. `seed` and `migrate` print `contact columns: <table>.<column>: declared as not an
address, and no table of the copy stores such a column: nothing to verify`. So a pull request
that adds such a column declares it in the same change: the seed prints that line until the
migration has added the column, and the scan after the migrations holds it to its shape. A
misspelt entry does not let the real column through: no entry then names that column, so
the scan stops the copy at its first label. An entry
names a table's own column: a view stores nothing, and a virtual table's text is in the tables
it keeps beside it. A generated column can be declared, since nothing is written to it.

*What it costs, and what it does not do.* Nothing is read twice: the column is in the statement
that scans its table. SQLite has no function for "the last `@`", so the tool takes it from
`rtrim(value, <the value without its @>)`; that compares each character behind the last `@`
with every character of the value, which is nothing for a label and slow for a long text, and
is one more reason this kind is for labels. In the scan's statement such a column takes less
text than a scanned one. Its limits:

- **One pattern admits one number of `@`**, so a column that holds labels both with and without an
  `@` in the name cannot be declared with a single pattern, and a column has one entry.
- **A name that holds an `@` with a dot after it fails**, whatever the pattern: `a@b.c`,
  `name@1.50`, `logo@2x.png` before the last `@`. The app then stores the label another way, or
  clears the column in `preprod/after-seed.sql`.
- **An address with no dot behind its `@` is not told from a name**: under a pattern that
  spells an `@` in the name, `ada@localhost` before the last `@` has no dot and passes.
- **It knows one feature that makes a value no address**, a URL scheme after the `@`. A column
  of `react@18.2.0` or `logo@2x.png` has none and stays free text; another feature gets a rule
  when an app first needs it.
- **The pattern is the app's**, and `*@https://*` says little about the name or the path. Rules
  3, 4 and 5 hold whatever the pattern is; the reason and the pattern are in the pull request and
  in `check-env`'s output for a reviewer to read.

**The owner's address** reaches a run as `PREPROD_OWNER_EMAIL`. In a job it is a secret of the
repo's GitHub environment `preprod-data` (and of `preprod`), which `bootstrap --env preprod --apply` sets
([above](#bootstrap---env-preprod-an-apps-twins)), handed to the step by the `seed` and
`migrate` actions' `preprod-owner-email` input. On the owner's machine, when the variable is
not set, the commands read it from the config file by the same rule `bootstrap` uses. The tool
never prints it and masks it in anything of wrangler's it shows. It is never an argument of a
child process: the rewrite's statements are written to a file in a directory of its own outside
the checkout, readable by the user alone, and deleted as soon as wrangler has run it, as the
dump is, and those of the redaction and the scan to another, handled the same way; the proof's query does not name it at all, and the values that query returns are
compared in memory. Nothing with the address in it is left on the runner, and nothing is
written where a later step could upload or cache it. A `seed` step runs in
the job that declares `environment: preprod-data`, or from the owner's machine. Only an app whose
own `preprod` token has `D1` Edit seeds in its pre-prod deploy job. A job that declares
`environment: production` is not given the secret and is refused.

**A column prod does not have yet.** A seed copies prod's schema, and the declaration is the
repo's, so a declared contact column can be missing from the copy: a pending migration adds it, a pending
migration renames the old column to it, or the declaration is misspelt. In the last two the copy
holds real addresses under another name, and the tool cannot tell the three apart. So:

- **`seed` on its own fails**, whatever is pending, empties the twin and says to run
  `migrate --env preprod`, or how to correct the declaration.
- **`migrate --env preprod` goes on**, because it applies the pending migrations and then replaces
  and proves in the same run. A pull request that adds a column for an address declares it in the
  same change; the first pre-prod deploy prints `…: prod does not have it yet; migrate replaces
  and proves it once the pending migration has added it`, and after the migrations `migrate`
  replaces that column and proves it strictly, as a seed does. While a
  declared contact column is still to come, the scan of the other columns waits for the migration as
  well, anything that fails before that proof (a query, the
  migration, a check) empties the twin, and no Time Travel bookmark is printed: restoring to it
  would bring the unreplaced addresses back. Fix the migration and run `migrate` again, which
  seeds afresh. The twin is emptied too for a declared contact column that was
  found neither by the seed nor after the migrations: a misspelt declaration never passes.

**After the migrations there are the redaction, the scan and two proofs.** `migrate --env preprod` runs them straight after the
migrations, and a failure of any empties the twin:

- **a column the seed did not find** is replaced then, and gets the strict proof of the seed: each
  value is the owner's address or its own row's placeholder;
- **a column the seed replaced and proved** is not rewritten. It is checked without its `id`
  column, which a migration may have renamed: each value is the owner's address or has the form
  `user-<something>@preprod.invalid`. NULL and a value that is empty once trimmed hold no address, as in the seed.
  Any other value was written by a migration and fails the run, `redacted@preprod.invalid` copied
  from a free-text column (`UPDATE users SET email = legacy_email`) included. If
  the column or its table is gone, there is nothing left to check;
- **every other column** is [scanned](#the-scan-every-other-column) as at the end of a seed, the
  free-text columns redacted first, one that a migration added included, so
  an address a migration writes into a column the file does not name fails the run: declare it
  in the pull request that adds the migration;
- **a column declared as not an address** is held to its [shape](#the-shape-not-an-address) by
  that scan.

Each column checked gets the line `after the migration, contact columns: …: placeholders
verified: yes`, and the scan its own line, with the same words in front, as does each column
declared as not an address (`…: declared shape verified: yes`).

**When an entry may go.** An entry stays for as long as live has the column, since every seed
copies it. So a pull request that drops a contact column, or its table, leaves the entry in place,
and `migrate --env preprod` passes. **Remove the entry after the release that drops
the column from live, and not before**: without it, every seed until then copies the real
addresses into pre-prod, and nothing can notice. After that release the entry names a column no
copy has, and the next seed fails until it is removed. A rename is the same: add the new name in
the pull request that renames the column, and remove the old one after the release. An entry whose
`id` column a migration renames keeps the old `id` until the release, and takes the new one after it.
A free-text entry follows the same order, but one whose column the copy lacks fails nothing.
A not-an-address entry follows it too, and fails nothing either when the copy lacks its column;
taken out too early it copies nothing unseen, since the scan then stops the copy at that column.

**What this does not do.**

- It changes the declared columns and nothing else: a contact column's whole value, the addresses
  inside a free-text column. In any other column an address fails the seed, a column declared as
  not an address included: that entry changes nothing and excuses nothing.
- The scan finds what is shaped like an address, by the two patterns above. It does not see an
  address stored as a `BLOB`, one written in another script inside longer text, one with no dot
  and two characters after the `@`, or one that is encoded or split over two columns that no
  generated column joins. It reads names and numbers as what they are: a person's name or phone
  number is not an address, and the rule is about addresses. What it does not see is not
  redacted in a free-text column either. It also takes the owner's address straight after a JSON
  escape for somebody else's.
- In a free-text column, what only looks like an address (`logo@2x.png`, `react@18.2.0`) becomes
  the placeholder too, and the app's triggers fire for each row that is redacted.
- A value that only looks like an address fails a seed until its column is declared, and that
  stops every pre-prod deploy of the app meanwhile. The message names every such column at
  once, so one pull request answers it.
- The rule takes hold at a seed. A twin that was seeded before the app declared its columns
  keeps its old copy until the next seed: run one after the upgrade (`seed` from the owner's
  machine, or the app's pre-prod deploy with its refresh input if its workflow has one).
- Between the import and the rewrite, a few seconds, the twin holds the copied addresses, and a
  deployed pre-prod Worker could read them, as during any seed. When `migrate` rehearses a
  migration that renames a contact column, the old column holds them until that migration and the
  step after it have run, in the same command.
- A person who signs in on pre-prod, or types an address into it, stores a real address there.
  The proofs and the scan run only in a `seed`, or a `migrate` that seeded first, so nothing
  fails for that.
- With the owner's address wrong, the copy has no row of the owner's: every address is replaced,
  the proof passes, and the owner signed in on pre-prod sees an empty account. The seed cannot
  tell that from an owner who has no data.

### `verify-deploy`, `status`, `release-gate`, `rollback`: which commit is running

Every deploy stamps its Worker version with the commit: `wrangler deploy --tag <full sha>
--message <full sha>`. Cloudflare keeps the tag as the version annotation `workers/tag`, and its
deployments list names the version serving traffic. So what is running is read back from
Cloudflare, not taken from a job that says it deployed.

```sh
portfolio-app verify-deploy --env <env> --sha <commit>
portfolio-app status --env <env>
portfolio-app release-gate --repo <owner/name> --sha <commit> [--version vX.Y.Z]
portfolio-app rollback --env <env> --to <commit> [--apply]
portfolio-app rollback --env production --to <commit> --broken "<what broke>" --seen <what showed it> --by <name> [--apply]
```

A Worker whose serving version has no tag reads as "no commit tag" and fails `verify-deploy`
and the gate. That is every Worker on the account until its repo deploys with `--tag`, and
possibly a Worker after a secret is set on it (see the research notes).

`release-gate` passes only when all five hold, each read at that moment: the commit is on the
repo's default branch; GitHub's newest `preprod` deployment record for the commit ended in
`success`; every pre-prod Worker of the app is running the commit; each is wired to pre-prod
alone ([`check-bindings`](#check-bindings-what-the-pre-prod-workers-are-wired-to)); and the version the release is
started with is one the release can be recorded under ([below](#the-gates-version-rule)). The
second rule reads the newest record only, so a deploy workflow's jobs must run one after another
(`needs:`): then a failed job is the newest record, or stops the later ones.

<a id="the-gates-version-rule"></a>
**The version, asked before the deploy.** `--version` (the action's input `version`) is the
version the release is started with. The rule is the one `flags release --env production` and
`release-tag` enforce after the deploy
([A release's version and its tag](#a-releases-version-and-its-tag)), asked by the gate before
anything is deployed. The gate and `flags release` call the same function for the version rule,
so on the same records it gives the same answer in both. The release order is another check,
asked only when `flags release --env production` records the release: it refuses a commit that is
an earlier release than the one recorded as live, which the gate does not look at. The version rule:

| the release is started | live's record | the gate |
|---|---|---|
| with a version | holds the commit under it, or can take it (the commit has no other version there, and the version is higher than every version live recorded) | passes only when pre-prod's record holds the commit under exactly that version now. Otherwise it refuses and prints the command that records it on pre-prod first: `flags release --env preprod --sha <commit> --version vX.Y.Z --by <name>` |
| with a version | holds the commit under another, or holds one as high | refuses, with live's reason. Pre-prod's record is not read |
| without a version | holds no version: an app that records none yet | passes, and says that none was needed. A release without a version is recorded as it always was |
| without a version | holds a version, and holds the commit under one | asks the rule above for that version: the commit keeps it |
| without a version | holds a version, and none for the commit | refuses: once an app is versioned every release has a version. Start the release with the one pre-prod's record holds the commit under |
| with a version that is not `vX.Y.Z` | not read | exit 2, before any request |
| either way | cannot be read, or pre-prod's cannot when a version is given; a record written twice from copies that did not show each other, or whose list of copies stays incomplete, counts as one ([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)) | refuses, and names the record |

An app's first version follows from the first and third rows: until live has recorded a version,
a release started without one passes, also when pre-prod already shows a preview label for the
commit. `flags release --env production` without `--version` accepts the same. So the release
workflow of an app that shows its notes by version makes `version` a required input of its own.

What the gate reads for this, and with what:

- **The stores.** The key `releases` of the app's live switch store, `<repo>-flags`, and, when
  there is a version to check, the same key of its pre-prod store, `<repo>-flags-preprod`
  ([The stores](#the-stores)). With each it lists the names of that record's copies, and reads the
  newest copy when the key answers with an older one
  ([why](#a-read-of-the-store-can-be-behind-a-write)). It finds both stores by name in the
  account's list of key-value stores. For this rule it reads no other key, no database and no
  Worker; the wiring rule also reads each pre-prod Worker's settings, the serving version, its
  workers.dev setting, the account's databases, stores and Custom Domains, and the zones and
  their routes.
- **The credential.** The live deploy token: `cloudflare-api-token`, the `CLOUDFLARE_API_TOKEN`
  secret of the `production` environment the job declares. Pre-prod's jobs do not hold it: they
  have the app's own token and the data token ([The pre-prod tokens](#the-pre-prod-tokens)). Its
  key-value permission is for the account, so it reads pre-prod's store from a job that declares
  `production`. `release-tag` reads the release records with this token too, in that job.
- **No write.** Every request is a `GET`.
- **What the token must be able to read.** For the wiring rule, for every app: `Workers Scripts`
  Read (the Workers, their versions, the Custom Domains), and `Zone` Read and `Workers Routes`
  Read on the site's zone. For an app whose pre-prod Worker is wired to a database, also `D1`
  Read, and for one wired to a switch store, `Workers KV Storage` Read. An Edit permission covers
  the Read of its kind. A read Cloudflare refuses here refuses the release.
- **The version rule and key-value stores.** An app with switches gave the live
  deploy token `Workers KV Storage: Edit` when it got its stores, which covers the reads. An app
  with no switch store needs no key-value permission: when no version is given, no Worker config
  binds `FLAGS` in live and the token is refused the list of stores, the gate takes the app to
  have no release record and passes that rule, saying so. With a version, or with a `FLAGS`
  binding, a refused read refuses the release and names the permission.

What it prints is the commit, the version, each rule with `✓` or `✗` and its reason, and the
verdict. A refusal names the version a record holds for that commit when it is another one. It
prints no count from a store and nothing an app's database holds: it reads no database.

The gate reads at one moment and the recording comes later. A preview label moved on pre-prod
between the two, or a release live recorded in between, is found by `release-tag` and
`flags release`, which ask the rule again.

GitHub makes such a record for any job that declares an environment, whatever the job does. So:

- the job that runs `release-gate` declares `environment: production` (it needs an environment
  for the deploy token). Under `environment: preprod` its own unfinished record would be the
  newest one for the commit, and the gate could never pass;
- no job but the deploy workflow's declares `environment: preprod`. A `seed`, `status` or
  `rollback` job there would add a newer `success` that hides a failed deploy or smoke check.
  Run those from the owner's machine, or in a job that declares `environment: production`, which
  holds the live deploy token. It does not hold `PREPROD_OWNER_EMAIL`: a `seed` of an app
  that declares a contact column or a free-text column runs from the owner's machine, or in the
  deploy workflow's job that declares `environment: preprod-data` and holds the data token. The
  app's own token in `preprod` has no database permission.

**A release needs the owner's word; the gate is not enough.** Since 2026-12-29 a release to
live runs only on the owner's explicit word for that release. `release-gate` passing means the
commit *may* be released; it does not start a release, and nothing in this tool or in an app's
workflows may release because the gate passed. The fleet reports "ready for release" with the
view of [`flags report`](#flags-report-what-the-owner-reads-before-a-release), stops, and runs
`release.yml` only when the owner says so. A release that is broken in live is the exception in
the other direction: it is rolled back at once to the last released version, with
`rollback --env production --to <commit> --broken "…" --seen <…> --by <name> --apply` and no
approval first, and reported to the owner after with the report that command prints
([below](#a-broken-live-release-rollback---broken));
"broken" is the two questions under [Turning a switch](#turning-a-switch). That needs no word
because it only ever returns to a version the owner already approved, and switches off without
turning anything on. Every other `--apply`
needs the owner's approval of its plan, a rollback for any other reason or to any other version
included. And the GitHub environments that hold a Cloudflare token
(`production` the live deploy token, `preprod` the app's own token and, for an app with a
database, `preprod-data` the data token) take jobs from the `main` branch only:
`bootstrap --env preprod` sets them all and the live `bootstrap` sets `production`, `check-env --repo` fails when it is
missing, and it was set by hand on
`election-atlas` and `site-themes` on 2026-12-29 (read back that day: a custom branch policy
with the one entry `main` on all four environments).

`rollback` finds, for each Worker, the version tagged with the commit among the 100 newest (as
far back as Cloudflare lets a rollback reach) and makes it the one serving, in the order of
`--wrangler` (by path when the configs are discovered). If any Worker has no such version it
changes nothing, so an app is never left on two commits. It does not roll back D1, R2 or
secrets; the bookmark `migrate` printed is the restore point for data. Without `--broken` and
`--seen` it touches no switch store and makes no request to one: it is the command it was
before feature switches, for pre-prod and for a rollback the owner asked for.

#### A broken live release: `rollback --broken`

```sh
portfolio-app rollback --env production --to <the last released commit before it> \
    --broken "<what broke>" --seen <the address or check output that showed it> --by <name> [--apply]
```

`--broken` and `--seen` make it the rollback of a broken release. It needs both, `--by`, and
`--env production` (pre-prod is rolled back without them); it takes no `--word`, because it is
the one change to live that runs before the owner is asked. It does three things, in this
order:

1. **The Workers**, exactly as `rollback` does, and under the same rule: if any Worker has no
   version for the commit, nothing is changed. They go first and never wait for the switch
   store, which is read only after they are back.
2. **One write to the app's live switch store**, holding all of:
   - *the switch-offs.* Every switch that is stored as on now and was not stored as on when
     that version was last live goes off. "Was on then" is read from the store's own log: the
     newest entry written while live ran that commit (the 200 newest entries are read). A newer
     entry that was written while live's commit could not be read may be from that time too, so
     a switch that is off in such an entry does not count as on then. A switch that was on then and is on now is left as it is. A switch that was on then and has
     been switched off since stays off: the command never turns anything on. When the log has
     no entry from that version (it was live before the app had a store, or more than 200
     entries ago), nothing is known to have been on then, and every switch stored as on goes
     off; the plan says which case it is;
   - *the log entry*, kind `rollback`: the two commits, what was seen, who, the switches, and
     that a report is owed;
   - *the release record and the release notes.* When the record knows the commit, it is live
     again in the record, the notes of every release recorded after it are withdrawn (as
     [`flags rolled-back`](#the-release-record-and-the-release-notes-page) does), and the lines
     of the switched-off features leave the page. So `flags rolled-back` is not run after this
     command. When the record has never seen the commit, the record is left alone and the
     command says to withdraw the notes one by one with `flags withdraw-note`.
3. **The after-report**, printed after the write and kept with the log entry
   (`flags log --env production --entry <id>` prints it again). Seven lines, in the order the
   owner reads them: when live went from which commit back to which, and the notes no longer
   served; what was seen; what was switched off with it; the commit live runs now and the
   switches on; what was not touched (the app's data, every other switch, pre-prod); what puts
   it back, which needs the owner's word (a new release, then each switch by name); what
   happens next.

```
portfolio-app rollback --env production --to aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa — a BROKEN live release — applying
  + roll Worker "demo" back to version v-a (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa); it is running bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  + Worker "demo" now serves version v-a (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)
Switches (store "demo-flags")
  · live's log last saw aaaaaaa live at entry 2027-01-20T12:00:00Z-03030303: what was stored as on then stays, everything turned on since goes off
  - bill-search: on → off (it was not on when that version was last live)
  = mp-attendance: stays as it is (stored as on when aaaaaaa was last live)
  recorded as 2027-01-20T12:00:00Z-05050505 by first-mate; live was running aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  no longer served: Faster first load.

AFTER-REPORT: owner/demo, live. The owner is owed this now.
1. Rolled back at 2027-01-20 12:00 UTC: live went from bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb back to aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa. Release notes no longer served: Faster first load.
2. What was seen: "MP pages are blank" (https://example.com/demo/mp/)
3. Switched off with it, because it was not on when aaaaaaa was last live: bill-search
4. Live now: commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; switches on: mp-attendance
5. Not touched: the app's data (a database change the release made stays), every other switch, pre-prod.
6. To put it back, which needs the owner's word: a new release (release.yml) of a commit that fixes it; then each switch by name: portfolio-app flags on --env production --flag bill-search --by <name> --word "<the owner's words>"
7. Next: the fix goes to main, then to pre-prod, then back to the owner.
  live now: switches on: mp-attendance. A Worker serves the change within about a minute (it caches what it read).
done
```

The report is printed as soon as the store has taken the write. The command then reads its
write back, which on a real store can take about a minute
([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)), and
only then says what live has on and `done`.

Without `--apply` it prints the Workers and the switches it would change, reads only, and
prints no report. A store that cannot be read is said in the plan and does not hold up the
`--apply`. What it does when something is in the way (exit 1 always means that something is left
to do, and the output says what):

| case | what happens |
|---|---|
| the app has no switch store, and no Worker config binds `FLAGS` in live | the Workers are rolled back and the report is printed with "the app has no switch store"; it is kept nowhere, so send it at once |
| the store cannot be listed or read (the token lacks the permission, an outage, a garbled value, a log entry that cannot be read on the way back to the one that says what was on then, `FLAGS` bound to another store, or bound while no store has the repo's name, as after a rename or with a wrong `--repo`) | exit 1. The Workers are rolled back all the same. No switch is switched off and nothing is recorded; the report says that the switches are unknown, with the error, and is marked as not kept in the log. Once the store can be read, and before any other `flags` command, run the same command again: it finds the Workers back, switches off, records and prints the report. If a log entry cannot be repaired, `flags off … --broken` for each switch that was turned on since, then `flags rolled-back`, do the same without reading the log |
| a Worker refuses while others are already back | exit 1. It names the Workers that are back and those that are not. No switch is touched and no report is printed yet: run the same command again, which does the rest. A plain `rollback` names them the same way |
| which commit live runs cannot be read after the Workers went back | exit 1. The switches go off and the report is printed, with the commit as unknown; the release record is left as it is. Run the same command again to record it |
| the store cannot be read back after the write, or does not show the write within 180 seconds, or shows another write that did not see this one | exit 1, with the report, and `written, but not confirmed`. Check `flags status --env production` and `flags log --env production` |
| the switch states or the release record were written twice from copies that did not show each other | exit 1. The Workers are rolled back all the same. No switch is switched off and nothing is recorded; it names the entry whose write is not in the store and prints the same command with `--lost <entry id>`, which then switches off, records and prints the report |
| the store refuses the write after the Workers went back | exit 1. The Workers stay rolled back. It prints which switches are NOT switched off with the `flags off … --broken` line for them, the `flags rolled-back` line that records the rollback, and the report, marked as not kept in the log |
| run again after it worked | live already runs the commit and nothing is left to switch off: it says so, writes nothing and prints no second report. Only when the store took the first run's write in part does it write those documents again |
| the clone does not have the commit returned to (a shallow checkout) | everything is done all the same; the report then lists the switches *stored* as on and says that which of them live serves could not be read |

Honest limits. A Worker caches what it read from the store for about a minute, so for that long
the older code can still serve a switch this command has switched off. The switch-offs are
decided from what was *stored* as on, so a switch that was stored as on but held off by a
dependency is switched off too. The log is the only memory of what was on under an older
version: an app whose store was changed outside the tool gets the wrong answer. And the command
goes back to the commit it is given; it does not work out which one "the last released version"
is. `flags report` shows it as `Live is running` before a release, and the release record holds
it after. The whole of this section's write and the `rollback` request it sends have run against
the fake account in `test/flags-rollback.test.mjs` only, never against Cloudflare.

### `verify --env preprod`

`portfolio-app verify --env preprod [--path /<prefix>]` requests the root of the pre-prod
hostname and two paths nothing serves (or an app's two probes, with `--path`), signed out, and
exits 0 only when each redirects to `<team>.cloudflareaccess.com`. It takes at most one `--path`
and no `--public-path`.
Run it from the owner's machine; in CI, `check-access` asks the same question of the API.

### The actions: how a deploy job runs the tool

The shared steps are published from this repository as composite actions, one per command a
deploy job runs, so an app's workflow needs no npm install:

```yaml
- uses: akshaydev17-portfolio-apps/my-skills-package/actions/check-env@v2.0.0
  with:
    domain: <the site's hostname>
- uses: akshaydev17-portfolio-apps/my-skills-package/actions/check-access@v2.0.0
  with:
    env: ${{ inputs.environment }}
    domain: <the site's hostname>
    cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    cloudflare-account-id: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

`actions/` holds `check-env`, `check-access`, `check-workers`, `migrate`, `seed`,
`verify-deploy`, `status`, `release-gate`, `release-tag`, `rollback`, `flags-check` and
`flags-record-check`.
In production `check-workers` goes before `migrate`, and before any step of the app's own that
migrates; in pre-prod `migrate` has run in the `preprod-data` job before it
([Workers exist before their first deploy](#workers-exist-before-their-first-deploy)). Each
runs this package's script from the action's own checkout
(`$GITHUB_ACTION_PATH/../../packages/portfolio-app/…`) as `portfolio-app action <command>`,
which reads its flags from `INPUT_*` environment variables: an input is never pasted into a
shell line. An input is named after the flag it sets; a repeatable flag takes one value per
line. The job needs Node 20 or newer; `migrate` and `seed` also download wrangler with `npx`.
`migrate` and `seed` take one input that is not a flag, `preprod-owner-email`
(`${{ secrets.PREPROD_OWNER_EMAIL }}`, in the job that declares `environment: preprod-data`
([The pre-prod tokens](#the-pre-prod-tokens)), or in the pre-prod deploy job of an app whose own
token has `D1` Edit): it
reaches the tool as the environment variable `PREPROD_OWNER_EMAIL`, like the two credentials,
and an app that declares no column, contact or free text, leaves it out (given all the same, it lets the scan
tell the owner's address from another person's).
`release-gate` needs `contents: read` and `deployments: read` on the job's token, and takes the
release's `version` ([the gate's version rule](#the-gates-version-rule)): an app that records no
versions leaves it out, and the step goes before the deploy. `check-env`
reads the repo's GitHub environments with the job's token unless `files-only` is `"true"`.
`flags-check` needs a checkout and no token. `rollback` takes `broken`, `seen` and `by` for a
broken live release (all empty: the plain rollback). `flags-record-check` needs a checkout that
holds the commit pre-prod runs, and is a step of the pre-prod deploy job
itself, after its smoke check, only while the `preprod` token may write key-value stores: an app's
own pre-prod token may not, and the check is recorded from the fleet's machine ([The recorded check](#the-recorded-check-before-a-switch-goes-on-in-live)).
`release-tag` is the last step of the release job, after `verify-deploy`: it pushes the
release's tag to the app's repository, so the job's token needs `contents: write` and the
checkout is made with `fetch-depth: 0` (the released commit, `origin/main` and the tags). It
takes `sha` and `version` and always applies
([A release's version and its tag](#a-releases-version-and-its-tag)).
There is no action for `bootstrap`, `bootstrap-site` or `flags restore`, which need the setup
token, none for `verify`, and none for the commands that turn a switch, which must not run in a
job that declares `preprod` or `production`. The one
action that changes a switch is `rollback` with `broken`, which can only switch off.

`@v2.0.0` is a fixed tag: one version of the actions, on one commit. It cannot be moved or
deleted: since 2026-12-29 a repository ruleset refuses both for every version tag, so a version
that turns out wrong is fixed by the next version (RELEASING.md, "Version tags cannot be moved
or deleted"). This repository's release workflow cuts each version when the owner says to cut
it, never by itself on a merge, and nobody tags by hand (RELEASING.md, "Versions of the
portfolio-app actions"). An app names the full version on every `uses:` line,
the same one on each, and never a moving tag such as `@v1` or `@v2`. So an app's tool code
changes only with a change in the app's own repo. Dependabot's `github-actions` updater, turned
on in each app repo, opens that change as a pull request of its own after a new version is cut:
on the app's next daily run, because each app excludes the tool from the 3 days Dependabot
otherwise waits before it offers a new version (RELEASING.md, "Dependabot"). It then goes
through the app's pre-prod and the owner's release word like any other. The version of the
actions is not the `version` in this package's `package.json`.

#### Moving an app from version 1 to version 2

Version 1 is `v1.0.0`, the commit the moving tag `v1` names. An app that still names `@v1`
moves to `@v1.0.0` first, in a change of its own; that changes no behaviour. Feature switches
and the branch restriction are in `v2.0.0`. An app sees neither until its own workflows name
`@v2.0.0`. Before they do:

- **The GitHub environments `preprod` and `production` both exist in the app's repo, and each
  takes jobs from the `main` branch only.** `check-env` from `v2.0.0` on reads them and fails
  otherwise. `bootstrap --env preprod --repo <owner/name> --apply` sets it. To move first and
  restrict later, pass `files-only: "true"` to the `check-env` step.
- **The `check-env` job can read those environments**: `gh` on its PATH (GitHub's own runners
  have it), and a token that may read the repo's environments. The action passes the job's own
  token and repository; `github-token` and `repo` replace them. With `files-only` neither is
  needed.

Nothing else refuses more or needs more than in `v1.0.0`. On one point `check-env` refuses
less: `v1.0.0` refuses every key-value binding, and `v2.0.0` accepts `FLAGS` under rule C9. So an
app moves to `@v2.0.0` before it, or in the same pull request as, it binds a switch store.
`flags-check` exists from `v2.0.0` on; it needs a checkout and no token.
[ADR 0002](docs/adr/0002-fixed-version-tags-for-the-actions.md) records why the versions are
fixed tags.

#### Moving an app from version 2 to version 3

The recorded check, `rollback --broken`, the split in `flags report` and the live `bootstrap`'s
branch restriction come with the first version cut after `v2.0.0`. By RELEASING.md's rule that
is a major version, `v3.0.0`, because a command refuses what it did not refuse before:

- **`flags on --env production` refuses a switch with no recorded check**, and so does
  `--flag` in `flags release` and `flags rolled-back` in live. An app that turns switches from
  the fleet's machine meets this there, with the tool at that version, whatever its workflows
  name. Before the first live turn-on: add the `flags-record-check` step to the pre-prod deploy
  job, or run `flags record-check` from the fleet's machine after the hosted checks pass.
- Nothing an app's workflows already run refuses more or needs more. `rollback` without
  `broken`, `seen` and `by` is unchanged; `release-gate`, `check-env`, `check-access`,
  `migrate`, `seed`, `verify-deploy`, `status` and `flags-check` are unchanged.
- `flags-record-check` exists from that version on. It needs the deploy token with
  `Workers KV Storage: Edit`, the app's pre-prod switch store, and a checkout that holds the
  commit pre-prod runs.
- `bootstrap` without `--env` now restricts `production`. That is run from the owner's machine,
  not from a workflow, and both existing apps are restricted already.

#### Moving an app from version 3 to version 4

Contact columns come with the first version cut after `v3.0.0`. By RELEASING.md's rule that is a
major version, `v4.0.0`, because three commands refuse and need what they did not before:
`check-env` refuses a repo with a database and no `preprod/contact-columns.json` entry for it,
`seed` and `migrate --env preprod` refuse the same, and both need the owner's address when a
column is declared. An app with no D1 database changes nothing. Every other app, in the pull
request that names `@v4.0.0`:

1. **Adds `preprod/contact-columns.json`**: each live database name with its contact columns,
   or with `[]` if it stores no email address
   ([Contact columns](#contact-columns-no-address-but-the-owners-in-the-copy)). time-track:
   `{ "time-track": [{ "table": "users", "column": "email", "id": "id" }] }`.
2. **If it declares a column, passes the secret** to the `migrate` step of the pre-prod deploy
   job, and to a `seed` step if it has one:
   `preprod-owner-email: ${{ secrets.PREPROD_OWNER_EMAIL }}`. No other step needs it, and the
   release job needs nothing: `migrate --env production` does not read it.

And once, from the owner's machine, for an app that declares a column: **re-run
`bootstrap --env preprod --repo <owner/name> --clone <dir>`**, read the plan, and `--apply`. It
sets `PREPROD_OWNER_EMAIL` in the `preprod` environment. If the config's `allowedEmails` holds
more than one address, add `"ownerEmail"` to the config first; the plan says so. Without the
secret the pre-prod deploy fails at `migrate`, before anything is copied.

**An existing twin must be seeded again for the rule to take hold.** The rewrite is part of a
seed. A pre-prod deploy seeds only when a migration is pending, so a twin that already holds a
copy made by an earlier version keeps the copied addresses until the next seed: after the
upgrade, run a seed once (`seed` from the owner's machine, or the app's pre-prod deploy with its
refresh input if its workflow has one). An app whose twin has never been seeded, or is empty, needs no extra step:
its first copy is made under the rule, provided the app is on `v4.0.0` with its declaration and
the secret before that first seed.

#### Moving an app from version 4 to version 5

The scan of every other column, and free-text entries, come with the first version cut after
`v4.0.0`. By RELEASING.md's rule that is a major version, `v5.0.0`, because a command refuses
what it did not refuse before: `seed` and `migrate --env preprod` fail, and empty the twin, when
a column that is not a contact column still holds, after the free text is redacted, a value shaped like an email address that is neither the
owner's nor a placeholder
([The scan](#the-scan-every-other-column)). Two smaller refusals come with it: a
`PREPROD_OWNER_EMAIL` that is given and is not one address is refused also when no
column is declared, and a `freeText` entry without a reason is refused by `check-env`, `seed`
and `migrate --env preprod`.

**An app whose data holds no address outside its contact columns adds nothing**: no file, no
input, no secret. Its `preprod/contact-columns.json` from version 4 is read as before, the
empty list included, and its next seed prints `every other column scanned: no email address
found but the owner's and placeholders`.

An app whose data does hold one finds out at its first seed on `v5.0.0`, which fails, names
every such column at once and leaves the twin empty. In the pull request that names `@v5.0.0`,
or the one after that failure, each named column gets an entry:

1. **a column that stores an address** becomes a contact column, `{ "table", "column", "id" }`.
   If it is the app's first, the app also passes `preprod-owner-email` and the owner re-runs
   `bootstrap --env preprod`, as under
   [version 4](#moving-an-app-from-version-3-to-version-4);
2. **a column of free text**, where a person may have written an address, or whose values only
   look like one, becomes `{ "table", "column", "freeText": "<the reason>" }`: the addresses inside the text
   are replaced by `redacted@preprod.invalid` and the text stays. It needs the owner's address as a
   contact column does, so the input and the secret of the first point go with it. An app that keeps
   what people type (the chat archive's transcripts, a notes app's notes) can declare those
   columns before its first seed on `v5.0.0` and spare itself the failed one.

Nothing needs to be seeded again for the upgrade: the scan is part of every seed from then on,
and a twin copied by version 4 is not looked at until its next seed.

What a scan costs on D1 is under [The scan](#the-scan-every-other-column): one read of every
row for each seed, 2.1% of the free plan's daily allowance for election-atlas, and one more
read of the tables that have a free-text column.

#### Moving an app to the version after v5.0.0

`seed` and `migrate` print no figure about the data from the first version cut after `v5.0.0`
([What `seed` and `migrate` print](#what-seed-and-migrate-print-no-figure-about-the-data)). By
the letter of RELEASING.md's rule that change alone is a patch: the command line gains nothing, no
action input is added, removed or renamed, and no command refuses more or needs more. Printed
lines did change, which that rule does not count. A version that also holds the Workers step is a
major one ([below](#moving-an-app-from-version-5-to-the-next-major-version)). The owner sets the
number when the version is cut. What changes is what the two commands print:

| up to `v5.0.0` | from the version after `v5.0.0` |
|---|---|
| `seeded "<db>" from a copy of prod: 5 table(s), 15 row(s); every table had the export's row count, 0 foreign-key violations` and a line of rows for each table | `counts match: yes`, then `seeded "<db>" from a copy of prod: no foreign-key violation` |
| `<table> has 2 row(s), the export has 3` | `counts match: no`, and the step fails |
| `rows per table, before → after:` with a line for each table that changed, and `12 table(s) unchanged` | `row counts changed in: <tables>` |
| `1 foreign-key violation(s) … (in <tables>)` | `fails the foreign-key check … (in <tables>)` |
| `all 2 migration(s) are applied, 0 foreign-key violations — nothing to do` | `every migration is applied, no foreign-key violation — nothing to do` |
| `2 migration(s) pending — refreshing it from prod first, …` | `migrations pending — refreshing it from prod first, …` |
| `applied 1 migration(s); 0 foreign-key violations` | `migrations applied; no foreign-key violation` |
| `<env>: 1 migration(s) applied`, `<env>: 0 migration(s) applied` | `<env>: migrations applied`, `<env>: no migration to apply` |
| the last lines of a failed migration's output, as wrangler wrote them | the file that failed and wrangler's reason, numbers as `#` |

**An app that reads none of those lines changes nothing**: it names the new version and its
logs lose the counts.

**An app that filters the tool's output takes the filter out.** time-track has one: it is public,
so it runs `seed` and `migrate` through its own `.github/scripts/quiet_d1.py`, which starts the
tool's command line and rewrites its lines, where the other apps use the actions. From the
version after `v5.0.0` the tool itself prints no figure about the data, so in the pull request
that names the new version time-track:

1. replaces the three `run: python3 .github/scripts/quiet_d1.py …` steps of
   `.github/workflows/deploy.yml` (`seed`, `migrate preprod`, `migrate production`) with the
   actions: `uses: …/actions/seed@<the new version>` and `uses: …/actions/migrate@<the new version>` with
   `env: preprod` or `env: production`, each with `cloudflare-api-token`,
   `cloudflare-account-id` and, for the two pre-prod steps, `preprod-owner-email`, which the
   steps now pass as environment variables;
2. deletes `.github/scripts/quiet_d1.py` and `.github/scripts/test_quiet_d1.py`;
3. changes `.github/scripts/test_workflows.py`, which today requires those three `run:` lines,
   to require the actions.

time-track names `v4.0.0` today, so the same pull request also crosses
[version 5](#moving-an-app-from-version-4-to-version-5), the scan. Two things its script did
that the tool does not: it printed a `::error` annotation on `counts match: no` and on
`placeholders verified: no`, where the tool prints the line and fails the step, with no
annotation; and it refused a tool older than `v4.0.0`, which naming the new version makes moot.

Run through that script unchanged, the new output still passes: a line whose shape it does not
know it prints with its numbers as `#`, and it returns the tool's exit code (tried on 2026-12-29
with a copy of the script, not in time-track's CI, and before the lines about migrations lost
their numbers; those were not tried). So the upgrade and the removal can be one pull request or
two.

#### Moving an app from version 5 to the next major version

The Workers step of both bootstraps and `check-workers` come with the first version cut after
`v5.0.1`. By RELEASING.md's rule that is a major version, because a command refuses what it did
not refuse before: `bootstrap`, with and without `--env preprod`, now reads the deploy token's
value when it plans, and asks Cloudflare about the app's Workers with it. On a machine whose
keychain holds no readable deploy token, or whose deploy token Cloudflare refuses for those
reads, the plan is a conflict where the same plan ran before (until now a plan needed that token
only to set a GitHub secret that was not set yet, or to list the secrets of
`preprod/secrets.json`). The version's number is set when it is cut: `v6.0.0` if no other major
change to this package is cut before it. Nothing an app's workflows run refuses or needs
anything it did not before, and no action input is removed or renamed: an app that only changes
its `uses:` lines to the new version behaves exactly as on `v5.0.1`.

What an app adds, in the pull request that names the new version:

1. **The guard, before `migrate`**, in the job that deploys to pre-prod and in the one that
   deploys to live. If the app migrates with a step of its own, the guard goes before that
   step:

   (`v6.0.0` stands for the new version's number, whatever it is when cut.)

   ```yaml
   - uses: akshaydev17-portfolio-apps/my-skills-package/actions/check-workers@v6.0.0
     with:
       env: ${{ inputs.environment }}
       cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
       cloudflare-account-id: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
   ```

   It needs a checkout and Node 20 or newer, like the other actions, and `wrangler` (one path
   per line) when the app names its Worker configs elsewhere. For an app whose Workers exist,
   which is every app that has deployed, it passes and changes nothing.
2. **Nothing else, for an app that is already deployed in both environments.**

And from the owner's machine, for an app that is **not yet deployed** in an environment:
`bootstrap --env preprod --repo <owner/name> --clone <dir>` (or `bootstrap` without `--env` for
live), read the plan, then `--apply`, **before the first deploy there**. That was already the
order; the run now also creates the Workers and waits for them. An app whose bootstrap was run
with an older version and that has not deployed yet runs it once more: the guard refuses the
deploy, before anything is migrated, until it has, and prints the command. An app that lists
`preprod/secrets.json` no longer runs bootstrap a second time after its first deploy: the same
run sets the secrets.

An app must not pass `--strict` to `wrangler deploy` or `pywrangler deploy` on a first deploy
over a placeholder; none does today
([what no run has shown yet](#workers-exist-before-their-first-deploy)).

#### Moving an app from version 6 to the next major version

A release's version, the block from before versions and `release-tag` come with the first
version cut after `v6.0.0`
([The release record and the release-notes page](#the-release-record-and-the-release-notes-page)).
By RELEASING.md's rule that is a major version, because a command refuses what it did not refuse
before: once an environment has recorded a release with a version, `flags release` there refuses
a commit that has no version when no `--version` is given, and on live it refuses a version
that pre-prod does not hold that commit under. The new action (`release-tag`), the new command
(`flags before-notes`) and the new flag (`--version`) would by themselves be a minor. The
version's number is set when it is cut: `v7.0.0` if no other major change is cut before it.

The refusals start only when an environment records its first version, which is a step the
operator takes on the owner's word. Until then nothing refuses or needs anything it did not
before: `flags release` without `--version` records as on `v6.0.0`, the notes are served as the
same document, and no action input is removed or renamed. An app that only changes its `uses:`
lines behaves exactly as on `v6.0.0`.

What an app adds to show its notes by version, in one pull request:

1. **The new provider file**, copied over its own as it is, and the new sha256 wherever the app
   holds the old one (election-atlas: in `backend/src/flags.test.mjs`). The file changed with
   this version, so the hash did.
2. **A page drawn from `provider.releaseNoteBlocks()`**: each block's `heading`, then its
   `notes`, in the order given. The app works out no heading itself.
3. **The `release-tag` step**, last in its release job, with a `version` input on the release
   workflow, `contents: write` on the job and `fetch-depth: 0` on its checkout
   ([the step](#a-releases-version-and-its-tag)).

Then the first versioned release, command by command:
[A first versioned release](#a-first-versioned-release-with-a-block-from-before-versions).
An app that takes the new version and not the new provider file still works: its page shows a
version's lines under the day each was recorded, and shows no line from before versions.

#### Moving an app to the version after v6.0.0: `notAddress`

The third kind of entry in `preprod/contact-columns.json`, for a column whose values hold an
`@` and are not addresses ([The shape](#the-shape-not-an-address)), comes with the first version
cut after `v6.0.0`. By RELEASING.md's rule it would by itself be a minor; that version is a major
one because of the release versions it also brings
([Moving an app from version 6 to the next major version](#moving-an-app-from-version-6-to-the-next-major-version)).
For `notAddress` no action input is removed or renamed, and no command refuses or needs anything
it did not before. A file that was
taken is taken and read as before, a file that was refused for holding `notAddress` or
`pattern` was refused already, and for a column with no such entry the scan sends the statement
it sent before. The rule names "a new action, input or command" as a minor; a new kind of entry
in a file the tool reads is that kind of change, an addition that asks nothing of an app that
does not use it. Printed lines changed in one place, which the rule does not count: the scan's
message for an undeclared column now names the third kind of entry beside the other two. The
owner sets the number when the version is cut.

**An app with no such column changes nothing**: it names the new version or stays where it is.

An app whose seed stops at a column of labels of the form `<model>@https://host/path`, as
quiz-app's first pre-prod copy did, names the new version and, in the same pull request, declares
each such column:

```json
{ "table": "evaluation_calls", "column": "endpoint",
  "notAddress": "<why its values hold an @ and are not addresses>", "pattern": "*@https://*/v1/messages" }
```

and the same for a second column that holds the label (quiz-app's table keyed by it). No input,
no secret and no bootstrap run goes with it. On an older version the entry is refused as a
misspelt contact column, so the entry and the new version go in together.

#### Moving an app from version 7 to the next major version

`release-gate` takes the version a release is started with and refuses, before the deploy, what
`release-tag` and `flags release --env production` refused only after it
([the gate's version rule](#the-gates-version-rule)). **By RELEASING.md's rule that is a major
version**, for the gate's part: a command refuses what it did not refuse before. The new input
(`version`) alone would be a minor. What `release-gate` passed on `v7.0.0` and now refuses:

- a release started without a version, once live's record holds one;
- a release whose live release record cannot be read: Cloudflare's key-value API does not
  answer, a Worker config binds `FLAGS` in live to a store that is not `<repo>-flags`, or the
  deploy token of an app whose Workers bind `FLAGS` may not read key-value stores.

`flags report` asks the same rule, so its `release gate:` line refuses in these cases too, and
names the version when the gate passes under one.

No app has recorded a version in live when this is written, so no release that passed is known
to be refused. The version's number is set when it is cut.

**An app that records no versions changes its `uses:` lines and nothing else.** Its gate makes
one or two more reads (the list of key-value stores and, if the app has a live switch store, its
`releases` key) and passes the new rule with "no version was given, and none is needed". No
input is removed or renamed, no secret, permission or bootstrap run is added, and the deploy
token is the one it has.

An app that shows its notes by version adds, in the pull request that names the new version:

```yaml
- uses: akshaydev17-portfolio-apps/my-skills-package/actions/release-gate@<the new version>
  with:
    sha: ${{ inputs.sha }}
    version: ${{ inputs.version }}     # the same input the release-tag step takes
    cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    cloudflare-account-id: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

in the gate step it already has, before the deploy. A check of its own that the version is well
formed can go: the gate exits 2 on a malformed one before any request. `release-tag` stays as
it is, last in the job.

#### Moving an app from version 8 to the next major version

No command reads a document of a switch store from its key alone any more, and none says it is
done before it has read its own write back
([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)). The
first use of `v8.0.0` on a real store showed why: `flags release`, four seconds after `flags
before-notes`, wrote the release record back without the lines the first had recorded.

**By RELEASING.md's rule that is a major version**: commands refuse, and exit 1, where they did
not before. The new option (`--lost`) alone would be a minor, and the read of the newest copy
alone a patch. What `v8.0.0` let through and this version does not:

- a command that writes, when the store does not show its write within 180 seconds: it now
  ends with `written, but not confirmed` and exits 1. On `v8.0.0` only a command that turned a
  switch read anything back, once and at once, and the others said they were done on the
  store's word that it had taken the request;
- a command that writes, when the store shows, while it waits, another write that did not see
  this one: it names that entry, ends with `written, but not confirmed` and exits 1;
- every command that writes or decides from a document that was written twice from copies that
  did not show each other, `release-gate` and `release-tag` included, until one is run with
  `--lost`;
- the same commands, when the store's list of a document's copies is still incomplete after 180
  seconds: run them again in a few minutes, or with `--lost` when that does not help. An
  emergency switch-off in live and `rollback --broken` go on without it.

The version's number is set when it is cut.

**What an app changes: its `uses:` lines, and nothing else.** No input is removed, renamed or
added, no secret or permission is added (the copies are read and written with the calls and the
deploy token the tool already used: a value, the names under a prefix, the bulk write), and no
store is migrated: the first write of each document by this version starts its copies. What the
app's jobs will notice:

- `flags-record-check`, the last step of the pre-prod deploy job, and `rollback` with `broken`
  read their write back. On a store that answers as the Election Atlas's did that is about a
  minute more for the step, three at most, and the step fails when the store does not show the
  write by then. The check or the rollback is recorded all the same; run the job again, or read
  `flags log`.
- `release-gate` makes one more request for each release record it reads (the names of its
  copies), and lists them again, for up to three minutes for each opening of a store, while that
  list is incomplete.
- a step that meets two writes that did not see each other fails and names the entry. The
  answer, `--lost`, is given from the fleet's machine.

**Move every writer of a store together.** The app's `uses:` lines write to its stores
(`flags-record-check`, `rollback` with `broken`); so does the tool on the fleet's machine, which
turns the switches and records the releases. An older version reads the keys alone, so while one
of the two is still older, leave a minute between a command of one and a command of the other,
and expect this version to wait up to three minutes and say that a key "was last written by an
older version of the tool".

**The Election Atlas's pre-prod store** was written by `v8.0.0`, and its record was put right by
hand on 2026-12-29 by running `flags before-notes` again. Nothing has to be done to the store
beforehand. As far as this change was told, no live store has recorded a version or a line from
before versions.

**A store written by `v8.0.0` with two commands run seconds apart may have lost lines, and this
version does not look for them: compare `flags log --env <env>` with `flags notes --env <env>`
by eye, and record again what the log holds and the notes do not.**

#### Moving an app from version 9 to the next major version

Pre-prod gets its own Cloudflare tokens ([The pre-prod tokens](#the-pre-prod-tokens)), and the
tool looks at what the pre-prod Workers are wired to.

**This version delivers only the tool's part of that plan:** the keys (which token `bootstrap`
puts where), the `preprod-data` environment, the binding check and the audit read. Rolling the
keys once a year, before their shared end date, is [`keys renew`](#keys-renew); the reminder and
the leak check are [`key-watch`](#key-watch-mail-about-pre-prod-keys-and-the-settings-backup). The
split of the Election Atlas's deploy job is a separate task and is not in it. Rewinding a
database is Cloudflare's own D1 Time Travel.

**By RELEASING.md's rule that is a major version**: `release-gate` also refuses a pre-prod Worker
that reaches beyond pre-prod, and `check-env --repo` refuses an app with a database whose
`preprod-data` environment does not exist or takes jobs from another branch than `main`.
`bootstrap --env preprod` sets another secret than before. `check-bindings` and `audit-read` are
new commands. The live deploy token in `production` must be able to make the gate's new reads
([what the gate reads](#the-gates-version-rule)). `audit-read` needs a read-only token of its own
with `Account API Tokens Read` and `Audit Logs Read`
([`audit-read`](#audit-read-what-the-pre-prod-tokens-called)). The version's number is set when it is cut.

What an app does, in this order:

1. **Before its pull request that moves the `uses:` lines:** run `bootstrap --env preprod
   --apply` with this version. It creates and restricts `preprod-data`; without it the pull
   request's `check-env` fails.
2. **To switch to its own tokens:** paste them into the keychain, run the same command, and in
   the same change move the database steps (`seed`, `migrate`, and any token check of D1) from
   the deploy job into a job that declares `environment: preprod-data`, and remove a
   `flags-record-check` step from the deploy job. A per-app token has no database permission, so
   the old workflow fails with it. An app whose deploy job keeps its database steps needs `D1`
   Edit on its own token. `check-workers` stays in the deploy job, so in pre-prod it now runs after
   the database is migrated; in production it stays before `migrate`.

`PREPROD_OWNER_EMAIL` is set in both environments: the job that copies reads it from
`preprod-data`, and a workflow that still seeds in its deploy job reads it from `preprod`.

**Not shown by any run:** nothing here reached Cloudflare or GitHub. The tests run against
stand-ins whose answers follow Cloudflare's API schema, read 2026-12-30. Only a real run can
show: that a Worker's settings and versions list its bindings as read here, and that the live
deploy token may read them and the zones; that an account-owned token's audit records carry its
id as a user-owned token's do, and give the path in the form matched; that the read-only token
may read the token list and the log; which calls a pre-prod deploy makes
with a per-Worker token; that the data token is enough for `seed` and `migrate`; and that a
per-app token is enough for a deploy.

<a id="keys-renew"></a>
### `keys renew`: the yearly roll of the pre-prod keys

```sh
portfolio-app keys renew [--config <file>] [--keys <file>]
```

Run once a year, by the owner, in a terminal on their own computer. `gh` must be logged in.

1. In the dashboard, make an account token `key-maker`: Entire Account, **Account API Tokens:
   Edit** and nothing else; end date **tomorrow**; **Client IP address filtering**: allow this
   computer's address.
2. Run the command and paste its value at the prompt. Nothing is shown.

**What this key can do.** Cloudflare does not document what a key that manages keys may give
another key. Take it that it can make one with any permission you have, live's included, for as
long as it lasts. There is no standing key of this kind: the command deletes it at the end.

It reads which repos hold which key from the key watch's settings file,
`~/.config/portfolio-app/key-watch.json` (or `--keys`), outside any repo. Only these fields:

```json
{
  "githubOwner": "<account that holds the app repos>",
  "keys": {
    "preprod-<app>": { "repos": ["<repo>"], "environment": "preprod" },
    "preprod-data": { "repos": ["<repo>", "<repo>"], "environment": "preprod-data" }
  }
}
```

In order:

- **Before the key is asked for:** every listed repo has its environment and `gh` can list its
  secrets; a repo with a `preprod-data` environment is listed under `preprod-data`; no repo is listed under
  two of the other keys.
- **Before any roll:** the pasted key manages keys and nothing else, ends by tomorrow and is
  limited to an address; every account key named `preprod-…` is in the file, has a name no other
  has, and is not disabled. It prints which permission groups the pasted key may select.
  That is Cloudflare's own flag on each group, not a trial.
- **For each key,** `preprod-site-shell` first and `preprod-data` last: set the end date (the
  date is a year after the one the keys have now; when that is not about a year ahead, a year from
  today), roll, ask the new value to verify itself, check that the end date took and that the
  permissions, resources and conditions are what they were, then write it to GitHub over `gh`'s
  standard input. The data token also goes into its keychain entry, if there is one; an app's
  unused keychain entry is deleted. The first key that does not prove out, or cannot be written,
  stops the run: the keys after it are not touched.
- **At the end, however it ended:** the pasted key is deleted, and the run says so if that failed.
  A key that is not a key-making key is refused and left alone. A key that could not be checked
  (Cloudflare failed other than by refusing it) is not deleted either, nor is a pasted value that is
  malformed or that Cloudflare refuses (a `key-maker` whose address filter does not match, say): the
  run says to delete it. A run stopped with Ctrl-C or by
  closing the terminal after the paste does not delete it: delete it in the dashboard.

A run that did not finish is run again with a new `key-maker`. Keys already renewed are rolled
again, which does no harm. Between a key's roll and its write to GitHub, that app's pre-prod
deploys fail. No key other than a `preprod-` one is changed. A pre-prod deploy that is running
during the roll fails: run it again.

Exit 0 only when every key was renewed and the pasted key is deleted.

**Not shown by any run:** nothing here reached Cloudflare or GitHub. Only the first real renewal
can show: that a key with `Account API Tokens` Edit alone may set the date of and roll keys that
hold permissions it lacks; that a change of date and a roll are accepted in the form sent, and a
roll keeps the date and the permissions; that the records list the policies as read here; that a
new value verifies within 30 seconds, from the same address as the roll; and that the roll and
the verify appear in the audit log as the key watch reads them.

## The backup of the switch stores

A key that may write the key-value stores can delete one, the tool's own copies under
`versions/` with it. So each switch store is also copied, once a day, somewhere such a key does
not reach.

`bootstrap-site --env preprod --apply` sets it up, with the setup token, on the owner's machine:

- a **private bucket** `site-settings-backup`, with a bucket lock under which no object can be
  deleted or overwritten for 90 days, and a lifecycle rule that deletes objects after 400;
- a **Worker** `site-settings-backup` that **holds no API key**: its bindings, the bucket and
  every store of the account named `<repo>-flags` or `<repo>-flags-preprod`, are its whole
  access. It runs daily (cron `23 3 * * *`, UTC) and has no fetch handler, no route and no
  workers.dev or preview address.

The plan is a conflict, and nothing is applied, if the bucket is public, if a lifecycle rule
would delete its objects before 400 days, if a Worker of that name exists that the tool did not
make, or if the setup token is refused. Rules the bucket already has are kept. A re-run uploads
the Worker again when its code or the account's stores have changed. A `bootstrap` that creates
a store does that itself, so a new app needs no step of its own; with no backup Worker yet, its
plan says so and names `bootstrap-site`.

**What a snapshot is.** One object for each store and run, `<store>.<YYYY-MM-DDTHHMMSSZ>.json`,
with every key and its value as text. A run makes at most 1,000 operations on the stores and the
bucket (Cloudflare's published figure for one invocation), one read for each key. A store it
could not read whole is written as `….partial.json`, marked `complete: false`, and the
invocation **fails**; `restore` does not take such a snapshot. The documents are read first,
then the log, then the copies. A store only grows, so a later version must read in bulk or copy
only new keys before the stores together hold about 900.

**The backup Worker itself tells nobody that a run failed or did not happen.** Cloudflare
records the failed invocation and the Worker's log lines;
[`key-watch`](#key-watch-mail-about-pre-prod-keys-and-the-settings-backup), once deployed, mails
when a store's newest complete snapshot is too old; `flags restore` without `--apply` shows the
newest snapshot of the day you ask for.

### `flags restore`: a store as a snapshot has it

```sh
portfolio-app flags restore --env production --from 2027-01-19                     # plan
portfolio-app flags restore --env production --from 2027-01-19 --by <name> --word "<the owner's words>" --apply
```

The plan reads the newest complete snapshot of that day and says which keys differ and **every
switch that goes on or off**, as `flags on` does. When the commit the environment runs cannot be
read, it names them as they are stored and says so. It writes nothing. `--apply` needs `--by`,
and in production `--word`.

The whole command works with the **setup token**, on the owner's machine: it reads the bucket,
reads and writes the store, and creates one that is gone. The deploy token gets no R2
permission: every app's CI holds it, and that permission covers every bucket of the account.

- The switch states, the release record, the release notes and recorded checks are written **as
  a new write** with the snapshot's content, on top of the copies the store has. Putting the old
  values back as they were would not hold: every command reads the newest copy under
  `versions/`, and the next one would write that back over the restored key.
- Log entries and copies that are missing or changed go back as they were. Nothing is deleted:
  keys newer than the snapshot stay.
- The run adds one log entry of kind `restore`, with the switches that went on or off, then
  waits up to three minutes for the store to show what it wrote.

**What it brings back is the whole state of that moment.** A switch that was on then is on
again, with no recorded pre-prod check asked for, and releases, notes and checks recorded after
the snapshot are no longer in the documents: record again what still holds.

**A store that was deleted** is created again under the same name. It gets a new id: every
Worker config of the app needs that id and a release, and until then its Workers read every
switch as off and the notes as empty. Then run `bootstrap-site` again, so that the backup copies
the new store. The run prints both.

## `key-watch`: mail about pre-prod keys and the settings backup

```sh
portfolio-app key-watch [--config <settings file>] [--apply]
```

Two Workers of their own, both without a route or a `workers.dev` address, and neither bound to
any database, bucket or store:

- `site-key-watch` runs on a timer (`30 1,5,9,13,17,21 * * *`), reads, decides and mails;
- `site-key-watch-render` is a Python Worker that lays one mail out with Jinja
  (`scripts/watch/render/templates`). It holds no secret. If it fails, the mail goes as plain text
  lines.

**`portfolio-app keys renew` ([below](#keys-renew)) has to be released before this watch is
deployed**: the yearly renewal mail tells the owner to run it. Both read the same settings file,
`~/.config/portfolio-app/key-watch.json`, and the mail quotes the `githubOwner` and `keys` that
file needs, for a computer that does not have it.

| Mail | When |
|---|---|
| A pre-prod key was used outside a real run | every run, so within about 4-5 hours of the use |
| Yearly renewal is due | the 05:30 UTC run: 5 and 2 days before the end date, on the day, then every 3 days until the date moves |
| The settings backup is out of date | the 05:30 UTC run, while a store's newest complete snapshot is more than 26 hours old, or it has none |
| The key watch is broken | any run in which a check could not be made |

Rolls are not reported. A roll in the log only excuses the verify that follows it.

The backup check judges every store in `stores` and every other store that has a snapshot in the
bucket. After removing a store on purpose, add its name to `retired` and deploy again: its old
snapshots stay in the bucket, and the watch says nothing more about it.

### What the leak check accepts

It judges 8 hours of the account's audit log, ending 30 minutes before the run, so each
record is judged twice and a finding can be mailed twice. It also reads the 15 minutes before
those 8 hours, only to find a roll that accounts for a verify. A call by a `preprod-` key is accepted
only if it was made while a job of that key's GitHub environment ran in one of its repos, from
an address in GitHub's published Actions ranges, from one address for each job, and is a call
`audit-read`'s rule allows. A `tokens/verify` is accepted inside such a job, or within 15
minutes after the log shows that key rolled, from the same address.
An API-token call the log gives no token id for, or a token list with no `preprod-` key, is
mailed as a broken watch.

**A very busy day.** One run makes at most 1,000 calls of its own; Workers Paid allows 10,000
subrequests an invocation by default. It asks GitHub only about the environments whose key made a
call, and only about the deployments that could cover those calls:
one call for each repo's list, one for each such deployment and one for each job. It keeps back
two calls for each mail that may be due. When the calls of one run pass 1,000, it does not call
the unread calls clean: it mails "The key watch is broken", with each key, how many of its calls
could not be checked and the first one's time. Compare those with the repo's runs yourself; later
runs that read the same calls may reach the limit again. An alert that needs no run, for an
address that is not GitHub's or a call no deploy job makes, is still sent.

**What it cannot see:** refused calls (two refused reads made on 2026-12-30 were not in the log
9 minutes later); a pre-prod Worker wired to live data, which reads it with no API call; use
from inside a real job, or a run started by somebody who took over the repo; what data was
read; and its own silence, if a run never starts.

### One-time setup

The account needs the Workers Paid plan: a run may make more than the 50 subrequests Workers Free
allows an invocation.

1. Two account-owned tokens, with no end date and nothing else on them:

   | Name | Permission |
   |---|---|
   | `key-watch` | Entire Account: Account API Tokens **Read**; Audit Logs **Read** (if the screen does not offer it: Account Settings **Read**, which reads more) |
   | `backup-watch` | Bucket `site-settings-backup` only: Workers R2 Storage Bucket Item **Read** |

2. A GitHub fine-grained token with access to public repositories only and no permission added.
3. The three values in the keychain, service `portfolio-app`: `cloudflare-key-watch-token`,
   `cloudflare-backup-watch-token`, `github-key-watch-token`.
4. The recipient verified as an Email Routing destination address, and a sender address on a
   domain of the account that has Cloudflare email.
5. `~/.config/portfolio-app/key-watch.json`, outside any repo:

   ```json
   {
     "recipient": "<the one address>",
     "sender": "<key-watch at your domain>",
     "githubOwner": "<account that holds the app repos>",
     "keys": {
       "preprod-<app>": { "repos": ["<repo>"], "environment": "preprod" },
       "preprod-data": { "repos": ["<repo>", "<repo>"], "environment": "preprod-data" }
     },
     "stores": ["<app>-flags", "<app>-flags-preprod"],
     "retired": []
   }
   ```

   A key whose own job reads or writes a database takes `"d1": true`. A `preprod-` token the file
   does not name has every call reported. A new store or key is added here and deployed again.
6. `portfolio-app key-watch`, then with `--apply`. It uses the setup token, `uv` and `npx`.

**Not shown by any run against Cloudflare or GitHub:** that the setup token may upload these two
Workers; that account-owned tokens' audit records carry `actor.token.id` and an address as
user-owned ones do; that a roll is logged as `PUT …/tokens/<id>/value`; that the backup key's
S3 credentials list the bucket; and that the mail is delivered. The tests use stand-ins, and the
two Workers have run together only in wrangler's local runtime.

## Feature switches

Code for an unfinished feature is merged to `main` behind a switch that is off, so `main` stays
releasable while the feature is built, judged in pre-prod, tuned, or scratched. A switch is
turned on in pre-prod freely and in live only on the owner's word, after it passed its checks on
pre-prod switched on. The part that is the same for
every app is here: the file that declares switches, the check an app's CI runs, the two stores,
the commands that turn a switch, the recorded check a live turn-on needs, the view the owner
reads before a release, the release record
behind each app's public release-notes page, and the reader an app's Worker uses.
[ADR 0001](docs/adr/0001-feature-switches.md) records the decision.

A dependency is held in three places, so no single mistake puts half a feature live: at merge
(`flags check` refuses an unknown dependency or a cycle), at the flip (a switch does not go on
while what it needs is off) and at every read (the reader serves a switch as off while what it
needs is off, whatever the store says).

### `flags.json`: the declaration

One file at the root of the app's repo:

```json
{
  "version": 1,
  "flags": {
    "mp-attendance": {
      "description": "Each MP's attendance figures on their page.",
      "release_note": "MP pages now show attendance figures.",
      "default": "off",
      "depends_on": [],
      "added": "2026-12-30",
      "pr": "https://github.com/<owner>/<repo>/pull/41",
      "look_at": "/elections/india/mp/"
    },
    "mp-attendance-chart": {
      "description": "Those figures as a chart.",
      "release_note": "Attendance is also drawn as a chart.",
      "default": "off",
      "depends_on": ["mp-attendance"],
      "added": "2026-12-30",
      "pr": "https://github.com/<owner>/<repo>/pull/42"
    }
  },
  "retired": [
    { "name": "old-banner", "settled": "on", "removed": "2027-01-20", "pr": "https://github.com/<owner>/<repo>/pull/50" }
  ]
}
```

| field | what it is |
|---|---|
| the key | the switch's name: lower-case letters, digits and single hyphens. Never used twice (see `retired`). |
| `description` | one sentence for the owner and reviewers: what the feature visibly changes. Public in a public repo. |
| `release_note` | one sentence for visitors. It is what the app's release-notes page shows once the switch is on in live, and not before. |
| `default` | always `"off"`. A switch is turned on in an environment's store, never in this file, so a merge cannot turn anything on. |
| `depends_on` | the switches that must be on for this one to be on. Empty when it stands alone. |
| `added`, `pr` | the date and the pull request that added it. |
| `look_at` | optional: a path under the site where the feature shows. The release view turns it into a pre-prod address. |
| `retired` | every switch that was removed: `settled` is `"on"` (the switch went, the feature stayed) or `"scratched"` (the feature was removed). |

Any other field is refused. A sentence is one line of plain words, at most 200 characters,
without `<` or `>`.

### `flags check`: the merge check

```sh
portfolio-app flags check [--clone <dir>]
```

```yaml
- uses: akshaydev17-portfolio-apps/my-skills-package/actions/flags-check@v2.0.0
```

It needs no token. It exits 1 on:

- a file that is not JSON, a malformed entry, an unknown field, a `default` other than `"off"`;
- a dependency on a switch the file does not declare, or on a retired one; a dependency cycle;
- a name that is both a switch and retired;
- a switch the code reads but the file does not declare (a retired one included);
- a declared switch that nothing reads;
- a read whose default is written as `true`.

**How it knows what the code reads, and what it cannot know.** It searches the text of the
tracked source files (`git ls-files`: `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`, `.py`,
`.vue`, `.svelte`, `.astro`; not tests, not `node_modules`, `dist`, `build`, and not the reader
itself) for a call of the OpenFeature boolean evaluation whose first argument is a string
literal: `getBooleanValue("name", …)`, `getBooleanDetails("name", …)`, and in Python
`get_boolean_value("name", …)`, `get_boolean_details("name", …)`. It does not run or parse the
code, so:

- a call inside a comment or a string counts as a read;
- a name built at run time (a variable, `` `mp-${kind}` ``, `"mp-" + kind`) cannot be seen. Such
  a call is listed with a `·` and does not itself fail the check, but the switch it reads counts
  as read by nothing. Write switch names as literals;
- a read through an app's own wrapper is not seen: call the OpenFeature method where the switch
  is read;
- markup that depends on a switch is seen only through the code that reads the switch.

A repo with no `flags.json` passes, unless its code already reads a switch. The job must run in a checkout: when the tracked files cannot be
listed, the check fails instead of passing blind.

### The stores

Each app has one Workers KV namespace for each environment, named from the repo, never chosen:

| | live | pre-prod |
|---|---|---|
| store | `<repo>-flags` | `<repo>-flags-preprod` |
| binding in every Worker of the app that reads switches | `FLAGS`, at the top level | `FLAGS`, in `env.preprod` |

```sh
portfolio-app bootstrap --flags-only --repo <owner/name> --clone <dir> [--apply]                 # live
portfolio-app bootstrap --env preprod --flags-only --repo <owner/name> --clone <dir> [--apply]   # pre-prod
```

The plan reads only. It lists the store (found, or to be created), whether each token can use
it, each Worker config's binding, and whether [the backup](#the-backup-of-the-switch-stores)
copies the store (`--apply` adds it to the backup Worker, if there is one). A config that holds `REPLACE_AFTER_kv_create` (live) or
`REPLACE_AFTER_kv_create_preprod` (pre-prod) as the id gets the real id written over it by
`--apply`; a config with no binding yet is told the line to add. A config bound to some other
store is a conflict. `--flags-only` does this step and nothing else, so it can be run on an app
that is already live without re-planning its Access apps. A full `bootstrap`, with or without
`--env preprod`, includes the step when the clone has a `flags.json`, and is unchanged otherwise.

**The permission, and which token.** A store needs `Workers KV Storage: Edit` on the token that
touches it, and the plan says so by name:

- the **setup token** (keychain account `cloudflare-setup-token`) creates the store. Without the
  permission the plan shows a `✗`, exits 2 and creates nothing. `flags restore` works with it too;
- the **deploy token** (keychain account `cloudflare-deploy-token`, and the
  `CLOUDFLARE_API_TOKEN` secret of the GitHub environment `production`) turns switches, `rollback --broken` included, and deploys the
  Workers that bind the store. The plan shows a `!` when it cannot even list stores. A token
  that may read but not write passes the plan: that is found at the first flip, which then
  names the permission and the token again.

`check-env` rule C9 holds the binding (see the table above): the only key-value binding is
`FLAGS`; pre-prod restates it with a real id that is not the live id of any config in the repo;
every config of the repo uses the same store in each environment. The flip commands check once
more, against the account: they find the store by its derived name and refuse when a config
binds `FLAGS` in that environment to any other id.

What a store holds:

| key | what | who reads it |
|---|---|---|
| `state` | `{ "version": 1, "flags": { "<name>": { "on": true, "since": "<time>", "entry": "<log id>" } }, "updated": "<time>" }` | the Workers, through the reader; the tool |
| `release-notes` | the document behind the release-notes page: each line with its day and, for a release that has a version, that version and its day; once there is a first version, that version and the lines from before versions | the Workers, through the reader; the tool |
| `releases` | the release record: every release in the order it was first recorded, its version if it has one, its notes (a withdrawn one with when and why), which release is live, and the lines from before versions | the tool; the Workers, through the reader, which gives out one version number from it ([the "Live" mark](#the-live-mark)) |
| `log/<time>-<id>` | one entry for each flip, recorded check, release, rollback, withdrawn note, set of lines from before versions, restore from a snapshot and rewrite of what the store did not show whole, written once | the tool |
| `checks/<commit>` | pre-prod's store only: the checks recorded for that commit, each with when, by whom, which checks, the run's address and the switches that were on | the tool, before a switch goes on in live and in `flags report` |
| `versions/<key>/<entry>~<after>` | a copy of `state`, `release-notes`, `releases` or `checks/<commit>` as log entry `<entry>` wrote it, written once ([below](#a-read-of-the-store-can-be-behind-a-write)) | the tool, at every read of that document |
| `versions/<key>/<entry>~lost~<by>` | that the write of `<entry>` to that document is not in it, or that its copy was never listed, and that the command of entry `<by>` went on knowing so (`--lost`, or an emergency) | the tool |

The store is not the app's database and not part of a Worker version. A database restore, a
re-seed of pre-prod and a rollback of a Worker leave every switch and the whole log as they were;
what [`rollback --broken`](#a-broken-live-release-rollback---broken) switches off is a write of
its own, after the Workers are back.
Nothing is ever deleted from a store: a retired switch's entry stays, so a rollback to code that
still reads it finds it as it was.

#### A read of the store can be behind a write

Workers KV is eventually consistent, and the tool reads and writes it through Cloudflare's API,
from the fleet's machine and from deploy jobs. A read of a key can answer with what the key held
before its last write, a key that did not exist yet included: for a minute by default, and with
no upper limit stated ([Research notes](#what-a-read-of-the-store-may-be-read-2026-12-30)).
On 2026-12-29 that happened on the Election Atlas's pre-prod store. `flags release`, run four
seconds after `flags before-notes`, read the release record as it was before, and wrote it back
without the lines the first command had recorded. The log kept both entries; the record and the
page lost the block.

Four documents are read, changed and written back: `state`, `release-notes`, `releases` and
`checks/<commit>`. No command reads one of them from its key alone.

**A copy that is written once.** A key that is written once, and was never read before, has no
older value to answer with. So each write of a document goes, in the same request as its log
entry, to two keys that hold the same JSON:

| key | |
|---|---|
| `<key>` | overwritten, as before: what the Workers and the page read. It now carries `"entry"`, the id of the log entry it was written with, and `"after"`, the entry whose copy it was written from (`null` for the first) |
| `versions/<key>/<entry>~<after>` | written once: a copy of the document as that entry wrote it. `<after>` is `0` for the first |

A command reads the key and the names under `versions/<key>/`, one list request. The newest
copy is the one no other copy names as its `<after>`. That is decided by what each write saw,
never by a clock, so two machines whose clocks differ cannot put the copies in the wrong order.
When the key carries that entry's id the key is used. When it answers with an older document,
or with none, the copy is read instead. So a command run seconds after another, a job step run
right after another step wrote, and a command run again after a refusal all work from the last
write, whatever the key answers.

**A write is seen before it is called done.** After its write a command reads it back: the log
entry, each key (which must carry the entry's id) and each copy's name in the list. It asks
again every 5 seconds for at most 180, and only then prints its closing line:

```
  recorded as 2027-01-20T12:00:00Z-01010101 by first-mate; pre-prod was running bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  written. Waiting for the store to show it, up to 180 seconds: a read can answer with what a key held before the write, for about a minute
  the store shows it, after 60 seconds
done
```

When the store still does not show it, the command says which keys, ends with `written, but not
confirmed` and exits 1. The write was taken; the next command reads it from its copy, and a
command run again finds what is already recorded and adds nothing twice.

The list it reads for that can also show another write that did not see this one (below). The
command then names that entry, prints it, ends with `written, but not confirmed` and exits 1 at
once: the store does not hold both.

**A write the store took in part.** The bulk write is not promised to be taken whole. When
Cloudflare names keys it did not take, the command says which and exits 1. A copy may then hold
a write that the key the Workers read does not. `flags status`, `notes` and `report` say so on
a `!` line. **Run the same command again.** Every command that writes takes along each document
it decided from that the store does not show whole, and one that finds nothing else to change
writes those alone, with a log entry of kind `rewrite`. It says `done` when the key holds the
newest write. The same happens when the key is only late, as right after a command that was cut
off.

**On a store that
answers as that one did, every command that writes takes about a minute longer**: it read the
keys before it wrote them, so they answer with the older document until that reading runs out.
An emergency switch-off and `rollback --broken` print the report the owner is owed before they
wait.

**Two writes that did not see each other.** A copy that was written a moment ago can be missing
from the list too. The tool has seen that nowhere, and Cloudflare promises nothing either way
for a list made through the API. A list that lacks a copy another copy was written from is
incomplete, and says nothing about which copy is the newest: the tool lists again for up to 180
seconds, then says that the list is incomplete, and a command that decides from the document
refuses. That is never called a lost write. Run the command again in a few minutes.

A copy that the store refused twice is never listed, and then waiting does not help. No such gap
stops a store for good:

- `flags off --broken` in live and `rollback --broken` never refuse for a gap. After the wait
  they go on from the write the key carries, and say so on a `!` line;
- every other command that refuses names the missing entry. With `--lost <that entry>` it goes on
  from the write the key carries. `release-gate` and `release-tag` take it too. They write
  nothing, so they do not record the answer, and in a job they have no such input: run a command
  that writes that document with it, from the fleet's machine, and the gate passes after it;
- `release-notes` stop nothing: they are worked out again.

When an older version of the tool has written the key since, the key carries no entry id: the
message says that, the command goes on from what the key holds, and every newest copy is named as
one whose write may not be in it. When the key is absent, the message says so and the command
goes on from the latest copy that is listed.

The write that follows records it. The log entry holds `unsure`, the missing entry and any other
newest copy that may have been written before it, and each gets a `~lost~` name, so no later
command meets the gap. Only the copy the write itself is made from needs no such name. **Read the entries it names with `flags log --entry <id>`**: whether the
store holds what they wrote is not known. A command in one environment that reads the other's
store goes past a gap there with `--lost` too, and cannot record that there.

For a write to be lost it needs both the key's answer and the list to be behind at the
place the second command runs: another machine, within about a minute of the first command's
write, before the first command has returned. The second command then writes from a copy that
does not show the first, and the document has two newest copies. Every later command sees that
from the names, for as long as it is not answered:

| command | what it does |
|---|---|
| `flags on`, `off` (an emergency switch-off included), `release`, `rolled-back`, `before-notes`, `withdraw-note`, `record-check`; `release-gate` and `release-tag`, which decide from the release record | refuses, exit 1, and writes nothing. It names the entry whose write the store holds and the one whose write is not in it; a command that writes also prints that one as `flags log --entry` does |
| `rollback --broken` | rolls the Workers back all the same, switches nothing off, exits 1, and prints the same command again with `--lost` added |
| `flags status`, `notes`, `report` | show the store as it is, with a `!` line on stderr that says so |
| any of them, for `release-notes` | goes on: that document is worked out again from the states and the record at every write, and the next write answers it. A `!` line says so |
| `flags on` and `off`, for the release record | go on: a flip takes only the lines of the notes from the record and never writes it |

```
portfolio-app: live's switch states (the store's "state") were written twice from copies that did not show each other, so not every write is in them. The store holds what log entry 2027-01-20T12:00:04Z-06060606 wrote. Not in it: what 2027-01-20T12:00:00Z-05050505 wrote. Read it below, then run the command that records again what still holds, with --lost 2027-01-20T12:00:00Z-05050505: it goes on from the store as it is, and that entry is not asked about again. Nothing was written
  2027-01-20T12:00:00Z-05050505  emergency-off  by first-mate
      mp-attendance: on → off
      broken: "MP pages are blank"  seen: smoke.py
      live was running aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

`--lost <entry id>` (repeat it for more than one) is the answer. The command goes on from the
store as it is, its log entry holds `lost`, and with its copy it writes
`versions/<key>/<lost entry>~lost~<entry>`, so that entry is not asked about again. It does so
for every document the command decided from, also when the command has nothing else to change.
For a lost write it answers for the store the command writes and for no other: a loss in pre-prod's record is
answered by a command with `--env preprod`. The tool
does not merge the two writes: the operator reads what the lost entry recorded and runs again,
with `--lost`, the command that records what still holds. In the example that is the
switch-off: `flags off --env production --flag mp-attendance --by <name> --broken "…" --seen …
--lost 2027-01-20T12:00:00Z-05050505`. For lines from before versions it is `flags before-notes`
with the same lines. `--lost` is an option of the command line and not an input of an action: a
job step that meets two such writes fails, and the answer is given from the fleet's machine.

**A store written before the tool kept copies** (by `v8.0.0` or earlier) has none. Its keys are
read as they are, and the first write of each document by this version starts its copies; no
store is migrated. Its release record is not compared with its log.

**Every writer of a store must be on this version.** An older version reads the keys alone and
writes them back with no entry id and no copy, so it can still write from an older answer. When
this version finds a key with no entry id in a store that has copies, it cannot tell an older
answer from a write by an older version. It waits, for up to 180 seconds in all for the
documents one command reads, not for each; if the key still has
none it goes by the key, and says so on a `!` line. Move the fleet machine's tool and the app's
`uses:` lines to this version together ([Moving an app from version 8](#moving-an-app-from-version-8-to-the-next-major-version)).

Honest limits:

- Whether a list made through the API can be behind a write, and for how long, is not
  documented and was not measured. The read-back and the names are there because it may be.
- Two commands on two machines within the same minute can still both write. That is found
  afterwards and refused; it is not prevented. Workers KV has no write that is refused when the
  key changed in between.
- A write that was lost before a store had copies is not found. The log and `flags notes` are
  compared by eye ([Moving an app from version 8](#moving-an-app-from-version-8-to-the-next-major-version)).
- A copy is never deleted, like everything else in a store: each write of a document adds one
  key, and the names of a document's copies are listed whole at every read, 1,000 to a request.
- The Workers still read the keys `state`, `release-notes` and `releases`. How long they take to serve a
  write is unchanged: [The reader](#the-reader-an-openfeature-provider).
- What the tests show, and what only a real store can: [below](#what-is-not-built-yet).

### The reader: an OpenFeature provider

App code asks whether a switch is on through the [OpenFeature](https://openfeature.dev/)
interface, and never reads the store itself, so a managed provider can replace this one later
without a change to the app. The provider is one file with no imports,
[`skills/portfolio-app/reader/flags-provider.mjs`](skills/portfolio-app/reader/flags-provider.mjs):
copy it into the app as it is. An app holds the sha256 of its copy in a test of its own
(election-atlas does, in `backend/src/flags.test.mjs`), so a copy that was edited fails the
app's CI; no command here copies the file or compares a copy. The same file serves the app's
release-notes page, through `releaseNotes()` and `releaseNoteBlocks()`
([What the page serves](#what-the-page-serves)), so an app that takes a new version of it takes
both, and changes the hash it holds in the same pull request.

```js
import { OpenFeature } from "@openfeature/server-sdk";
import declared from "../flags.json";
import { createFlagsProvider } from "./flags-provider.mjs";

let client;
const flags = (env) => {
  if (!client) {
    OpenFeature.setProvider(createFlagsProvider({ declared, store: env.FLAGS }));
    client = OpenFeature.getClient();
  }
  return client;
};

export default {
  async fetch(request, env) {
    if (await flags(env).getBooleanValue("mp-attendance", false)) { /* the new side */ }
    /* the old side */
  },
};
```

What a read answers, every time:

| situation | the switch reads as | `reason` |
|---|---|---|
| declared by this build, stored as on, everything it depends on on | **on** | `STATIC` (`CACHED` when this running copy read the store in the last 5 seconds) |
| stored as off, or not stored at all | off | `STATIC` |
| stored as on, a switch it depends on is off | off; `flagMetadata.cause` is `dependency`, `heldBy` names what is off | `STATIC` |
| not declared by this build's `flags.json` (the store is ahead of the code, or the name is misspelt) | off | `STATIC` |
| a dependency cycle (which `flags check` refuses) | off | `STATIC` |
| the store cannot be reached, or holds something that is not the state document | **the last state this running copy read**; all off if it has read none | `STALE`, or `DEFAULT` |
| no `FLAGS` binding | off | `DEFAULT` |
| a switch asked for as a string, number or object | the caller's default, with OpenFeature's `TYPE_MISMATCH` | `ERROR` |

The caller's default never decides a boolean read: the provider returns a value, not an error,
in every case above, so `getBooleanValue("x", true)` is still off when x is off. An outage can
make a newly turned-on feature disappear until the store answers again. It cannot bring back a
feature this copy has seen switched off, and it never uses a saved copy of old states, which
could undo an emergency switch-off. Each outage logs one line.

**How long a flip takes to show.** The reader asks KV for `state` with `cacheTtl: 30` (the
shortest KV allows) and reuses its own reading for 5 seconds. Cloudflare's documentation, as the
design read it on 2026-12-29, says a write shows "usually immediately" where it lands and
elsewhere within "up to 60 seconds" or the `cacheTtl`, and in general "up to 60 seconds or
more". Plan on a minute or two. It was not measured on a deployed Worker, and the local KV does
not model the delay.

**Probed before it was built on (2026-12-29).** `@openfeature/server-sdk` 1.23.0 with
`@openfeature/core` 1.12.0, behind this provider, ran in workerd under `npx wrangler@4.152.0 dev
--local` with a local KV namespace: nothing stored, a dependency held off, both on, a wrong
type, an undeclared name, an unreadable state and a missing binding each answered as the table
says. The SDK imports `async_hooks` and `node:events`, so the Worker sets `"compatibility_flags":
["nodejs_compat"]`: with compatibility date 2024-01-01 and no flag the build failed on
`async_hooks`; with 2026-10-10 it ran with and without the flag. What it costs in the bundle, by
wrangler's `Total Upload` line for the same Worker with and without the SDK:

| | plain | `--minify` |
|---|---|---|
| with the SDK | 53.28 KiB, gzip 11.39 KiB | 25.77 KiB, gzip 7.67 KiB |
| the provider called directly | 7.76 KiB, gzip 2.80 KiB | 3.98 KiB, gzip 1.90 KiB |
| the SDK's share | about 45.5 KiB, gzip 8.6 KiB | about 21.8 KiB, gzip 5.8 KiB |

Not shown by the probe: a deployed Worker; KV's edge caching (the local one does not model it);
a Worker built by OpenNext; a store call that throws (covered by a unit test with a fake store).
`test/flags-provider.test.mjs` runs the provider behind the real SDK in CI, under Node.

**A Python Worker** follows the same contract through the OpenFeature Python SDK
(`openfeature-sdk`): a provider whose boolean resolution reads the one key `state` from the
`FLAGS` binding as JSON with a cache of 30 seconds, treats only `"on": true` as on, serves a
switch as off unless this build's `flags.json` declares it and every switch it depends on reads
as on, returns a value and never an error for a boolean read, and on a store it cannot read
serves the last state that running copy read, else all off. It is not implemented here, and
whether `openfeature-sdk` loads in a Python Worker was not tried: the first app that needs it
writes it, with the table above as its tests.

**A page.** A switch that changes what a page shows is read in the Worker that serves the page
or its data; the reader has no browser half. Nothing here adds a route: an app reads a switch
inside the paths it already serves.

### Turning a switch

```sh
portfolio-app flags status --env <env>
portfolio-app flags on  --env <env> --flag <name>… --by <name> [--word "<the owner's words>"]
portfolio-app flags off --env <env> --flag <name>… --by <name>
                        [--word "<the owner's words>" | --broken "<what broke>" --seen <what showed it>]
                        [--with-dependants]
portfolio-app flags log --env <env> [--entry <id>]
```

They run in a clone of the app, read the deploy token as `status` does
([`flags restore`](#flags-restore-a-store-as-a-snapshot-has-it) alone reads the setup token), and
take `--repo` when the clone has no GitHub origin. `--by` (or `PORTFOLIO_APP_OPERATOR`) is the operator's name; an
email address is refused.

| command | environment | it requires | besides the write |
|---|---|---|---|
| on or off | pre-prod | nothing but `--by` | records who and when |
| **on** | live | `--word`, the owner's words for it, quoted; every switch it depends on is on, or named in the same command; every other switch that would go on with it is named too; the commit live runs declares the switch; **a check recorded on pre-prod for the commit live runs, made while that switch was on there** ([below](#the-recorded-check-before-a-switch-goes-on-in-live)) | records the words, who, when, the commit live was running and the recorded check it relied on |
| **off**, ordinary | live | `--word` | refuses while a switch that depends on it is stored as on, unless that one is named too or `--with-dependants` is passed |
| **off**, emergency | live | `--broken` and `--seen`, no word | switches off every switch that depends on it in the same write; marks a report as owed; prints the after-report |

- `--broken` and `--seen` are refused for `on`. There is no way to turn a switch on in live
  without typing the owner's words. One sentence from the owner may cover a release and several
  switches; every switch is named, and the same words are recorded against each command.
- A dependency that is off is never turned on for the caller. On live every switch that goes on
  is one the owner named. That is judged by what is served, before and after: a switch that is
  stored as on but held off by a dependency would come back on with that dependency, so the
  command refuses until it is named too, or switched off. The word it once had does not carry
  over. On pre-prod nothing needs naming, and the plan and the log show each one that comes back.
- The plan and the log entry list every switch whose served state changes. "Switches on", in the
  output and the after-report, is what the running commit serves; when that commit or its
  `flags.json` cannot be read, the list is of what is stored as on and says so.
- A switch goes on only when the tool can read which commit the environment runs (every Worker
  on one tagged commit) and that commit's `flags.json` (from the clone: `git fetch` first)
  declares it. A switch-off is never held up by that: it uses the clone's `flags.json` if it must.
- A switch that the running commit removed while keeping its feature (`"settled": "on"`) cannot be
  switched off: the feature is always on in that code. `flags off` refuses and writes nothing. If
  the feature is broken, roll the release back, or release a commit without it.
- Whether something is broken is the owner's two questions: could someone do or see this
  correctly before and cannot now; or has something become visible or been sent that must not
  be. Yes to either: switch it off now and report after. Unfinished-looking, slow or disliked
  is not broken, and waits for the owner's word.
- One command is one write: the log entry, the state and the release notes go to the store in
  one request, each document with a copy that is written once. The command then reads its
  write back, and says `done` only when the store shows it; when it does not within 180
  seconds, the command says which keys, ends with `written, but not confirmed` and exits 1
  ([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)).
  An emergency switch-off prints its report before that wait.

The after-report says, in order: what was switched off and when; what was seen; what else went
off with it; which commit live runs and which switches are on; what was not touched; the exact
command that puts it back, which needs the owner's word; what happens next.
`flags log --env production --entry <id>` prints it again. In an emergency the dependants go off
with the switch. When the running commit's `flags.json` has a faulty entry, a switch-off still
goes through and says so first: a dependant with a faulty entry is not found by it.

Flips are run from the fleet's machine. A job that declares the `preprod` or `production`
environment makes a GitHub deployment record, and the release gate reads the newest one, so a
flip must not run in such a job (the same reason `status` and `rollback` do not, above).

Honest limits. The tool records what the operator typed; it cannot prove the owner said it. Two
operators flipping within the same minute, on two machines, can still overwrite each other's
state. Each log entry is kept, every later command then refuses and names the flip that is not
in the state, and `--lost` goes on once it has been read.

### The recorded check before a switch goes on in live

A switch goes on in live only after it passed its checks on pre-prod, switched on, on the same
commit. The owner's words say *that* it may go on; the record says it was *tried* first. Both
are required, and neither stands in for the other.

```sh
portfolio-app flags record-check --env preprod --sha <commit> --checked "<which checks passed>" \
    --by <name> [--run <address of the run>] [--flag <name>…]
```

It writes, to pre-prod's store and in one request, a log entry of kind `check` and the record
under `checks/<commit>`. A commit can have several records; none is ever removed.

What the tool establishes itself, at that moment, and refuses without:

- pre-prod runs exactly that commit (every pre-prod Worker, read from Cloudflare);
- that commit's `flags.json` is sound;
- which switches pre-prod serves as on (stored on, and not held off by a dependency). That list
  is what the record covers. `--flag` adds a refusal: each named switch must be in that list,
  so a job that meant to check a switch finds out when it was off.

What it takes on the caller's word: that the checks passed, and which ones. The tool runs no
check. `--checked` is one line saying which (`"smoke.py and the page sweep"`), and `--run` the
address of the job that ran them.

```
$ portfolio-app flags record-check --env preprod --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --flag mp-attendance \
      --checked "smoke.py and the page sweep" --run https://github.com/owner/demo/actions/runs/7 --by first-mate
portfolio-app flags record-check --env preprod --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa — owner/demo (store "demo-flags-preprod")
  checked: "smoke.py and the page sweep" (https://github.com/owner/demo/actions/runs/7)
  switches on in pre-prod, and so covered by this check: mp-attendance
  recorded as 2027-01-20T12:00:00Z-01010101 by first-mate; pre-prod was running aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
the check of aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa is recorded
```

The last line comes once the store shows the write, which on a real store can be about a minute
after the line before it; when the store does not show it within 180 seconds the command ends
with `written, but not confirmed` and exits 1
([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)). A
turn-on in live reads the newest copy of the record, so it may follow at once.

**What a live turn-on requires.** For each switch that a command would turn on in live's store
(`flags on --env production`, and a switch named with `--flag` in `flags release` or
`flags rolled-back` in live), there must be a record, in pre-prod's store, for the commit *live
is running*, in whose list that switch is. Without one the command refuses, writes nothing, and
prints the `record-check` line to run:

```
✗ no check is recorded on pre-prod for aaaaaaaa…, the commit live is running: "mp-attendance" goes on in live only
  after it passed its checks on pre-prod, switched on, on that commit. Record that with: portfolio-app flags
  record-check --env preprod --sha aaaaaaaa… --flag mp-attendance --checked "<which checks passed>" --by <name>
```

With one, the plan names it (`✓ mp-attendance: checked on pre-prod on this commit, recorded
<when> by <who>`), and the flip's log entry keeps the record's id. When the switches that were
on at that check are not the ones live will have on, the plan says `· That exact combination was
not checked.` and goes on: the rule is about the switch, and the line is there for the owner.
A record that cannot be read, or a pre-prod store that cannot be found, refuses the turn-on.
A switch-off needs no record, and neither does anything in pre-prod.

**When to record.** A record is for the commit pre-prod runs *now*, and a live turn-on needs
one for the commit live runs. So:

- *in the pre-prod deploy job*, as its last step, after the smoke check passed (the action
  below). That covers the switches that were on in pre-prod during that deploy;
- *from the fleet's machine*, after a switch is turned on in pre-prod and the hosted checks are
  run again against pre-prod with it on: `flags record-check --flag <name>`. This is the usual
  path for a new feature, whose switch is off when its commit is first deployed;
- before pre-prod moves on. Once pre-prod runs a newer commit, no record can be made for the
  older one. A switch that was not checked on the commit live runs then waits for the next
  release: it is checked on that commit in pre-prod and turned on with or after the release.

```yaml
# the last step of the pre-prod deploy job; never a job of its own
- if: inputs.environment == 'preprod'
  uses: akshaydev17-portfolio-apps/my-skills-package/actions/flags-record-check@v3.0.0
  with:
    sha: ${{ inputs.sha }}
    checked: smoke.py
    cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    cloudflare-account-id: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

The step belongs to the deploy job because that job already declares `preprod`: a job of its own
there would add a deployment record that the release gate reads as the commit's newest. If the
step fails, the deploy job fails, and the gate refuses the commit until it is deployed again.
`by` defaults to "pre-prod deploy job" and `run` to the job's own address. Add it only to an app
that has a switch store, and only while its `preprod` environment holds a token that may write
key-value stores: a [per-app pre-prod token](#the-pre-prod-tokens) may not, and the check is then
recorded from the fleet's machine with `flags record-check`.

Honest limits:

- The tool cannot know that the checks passed, or that they exercised the switch. It knows the
  commit, and that the switch was served as on when the record was made.
- A record does not expire. One made before the switch was switched off in live as an emergency
  still counts for the same commit; turning it on again is then held by the owner's word alone.
- The record says which switches were on in pre-prod, not that pre-prod looked like live will.
  The design's hosted checks ask pre-prod for "as live will be" with a per-request override;
  that override is not built ([below](#what-is-not-built-yet)), so a check of a combination
  happens only when pre-prod's own stored states are that combination.
- A feature that goes on with a release without a flip (`WOULD GO ON`) is on as soon as the
  release runs; no record holds the release itself. That is the release gate's rule about a
  recorded check, which is not built. What is held is recording it. When its switch was already stored as on in live,
  `flags release` needs the switch named with `--flag` on the owner's words *and* its record for
  that commit. Without the record, leaving out `--flag` does not help, because the feature is on
  and not named: switch it off in live (`flags off --env production`), then record the release.
  `flags rolled-back` holds a switch that comes back on with older code in the same way. A
  feature whose switch the new commit removed and kept needs the owner's words and no record:
  there is no switch left to check or to switch off. `flags report` says before the release when
  no check is recorded for a switch that would go on.

### `flags report`: what the owner reads before a release

```sh
portfolio-app flags report [--repo <owner/name>] [--clone <dir>]
```

It reads only: the commit each environment runs, the release gate for pre-prod's commit
(all four rules, [the version rule](#the-gates-version-rule) included), the `flags.json` of each commit, both stores, live's log, and the checks recorded for pre-prod's
commit. It prints plain text for the ready-for-release message:

```
owner/demo: what a release would do. Read 2027-01-20 12:00 UTC.

Pre-prod is running   bbbbbbb   deployed 2027-01-20 09:10 UTC
                      release gate: passes
Live is running       aaaaaaa   deployed 2027-01-12 18:02 UTC

A release would move live from aaaaaaa to bbbbbbb. 2 merged changes:
  not behind a switch (goes live with the release): 1
    - open every seat's MP page   (no "Flag:" line)
  behind a switch (shows only where its switch is on): 1
    - add attendance figures behind a switch   [mp-attendance]
  A change counts as behind a switch only when its commit message says so, on a line "Flag: <name>". One with no such line is counted as not behind a switch.

Features behind a switch
  Feature               What a visitor will see                       Pre-prod   Live now   After this release
  bill-search           A search box on each state's bill list.       OFF        -          OFF                  code arrives, stays off
  mp-attendance         Each MP's attendance figures on their page.   ON         OFF        OFF                  code is already live, switched off
  mp-attendance-chart   Those figures as a chart.                     ON         OFF        OFF                  code is already live, switched off

The release turns nothing on. To turn a feature on in live, name it.
  Can be turned on after this release:   mp-attendance; mp-attendance-chart (only together with, or after, mp-attendance)
  Cannot be turned on yet:               bill-search (off in pre-prod, so it has not been judged)
Since the last release:                  no emergency switch-off, no rollback
Candidates for removal (the owner decides; the tool removes nothing): none
Look here (pre-prod):
    mp-attendance: https://preprod.<domain>/elections/india/mp/
```

**The `release gate:` line** is what `release-gate` answers for pre-prod's commit, started with
the version pre-prod's release record holds that commit under, or with none when it holds none.
Both commands ask the same function:

| the app | the line |
|---|---|
| records no versions, on pre-prod or in live | `release gate: passes`, as above |
| pre-prod's record holds a version, but none for this commit, and live records none yet (an app's first version, when a fix put a new commit on pre-prod) | `release gate: passes only without a version.`, then that the commit is not recorded under a version on pre-prod yet, that a release under a version will be refused until it is, and the command that records it |
| pre-prod's record holds the commit under a version live can take | `release gate: passes as v1.1.0`: start the release with that version |
| live records versions, and pre-prod's record holds the commit under none | `release gate: REFUSES (…)`, with the reason and the command that records the version and its notes on pre-prod first |
| any rule of the gate refuses, or a record cannot be read | `release gate: REFUSES (…)`, with each reason |

"After this release" is live's own stored states read against the new commit's `flags.json`. A
release flips no switch, but it can still change what is on, and the view says so with a warning:

- `WOULD GO ON`: the feature is not on in live now and would be after the release. Its switch is
  still stored as on there (live was rolled back past its code, or the new commit drops the
  dependency that held it off), or the new commit removes the switch and keeps the feature. ON
  in live needs the owner's word, so such a release runs only if the owner's words name the
  feature. "The release turns nothing on" is printed only when there is no such row;
- `WOULD GO OFF`: a switch that is on in live gains a dependency that is off there.

A switch whose turn-on would bring a held one back on is listed with that one, because both must
be named. When the clone does not have the commit an environment runs (`git fetch`, then run it
again), or that commit's `flags.json` does not pass `flags check`, the view says so and describes
no release.

**The two lists of merged changes.** The merged changes are the first-parent commits between
the two commits, from the clone. Each is put in one list by its own commit message:

| the commit message has | it counts as |
|---|---|
| a line `Flag: <name>`, or several such lines, each naming one switch the commit to be released declares | behind a switch, shown with the names |
| a line `Flag: none (<why>)` | not behind a switch |
| no `Flag:` line | not behind a switch, marked `(no "Flag:" line)` |
| a `Flag:` line naming something the commit to be released does not declare, or that cannot be read | not behind a switch, with what it says |
| both, in one commit (a squash of several) | not behind a switch: part of it is not |
| a squash's list of several commits, one of them with no `Flag:` line | not behind a switch, marked `(one part is behind <name>, another has no "Flag:" line)` |

The line is exactly `Flag: <name>` or `Flag: none (<why>)`, at the start of a line, one switch a
line. A squash of several commits is GitHub's list of their messages, each starting with `* `;
every entry of that list needs its own line. A message that starts with `* ` is read as such a
list, and so is every further line in it that starts with `* `: write a list inside a commit
message with `-`. Everything the tool cannot be sure of is counted as **not** behind a switch, which is
the list that reaches every visitor with the release. A change behind a switch that is on in
live after the release is marked as showing with it. The list says where a change's *message*
puts it; the tool does not read the diff, so a commit that says `Flag: mp-attendance` and also
changes a page outside the switch is listed as behind it.

**Where the line must be written.** In the message of the commit that lands on `main`. In both
existing apps a squash merge takes its message from the branch's commit messages
(`squash_merge_commit_message: COMMIT_MESSAGES`, read from `election-atlas` and `site-themes` on
2026-12-29; which kind of merge each pull request used was not read), so a `Flag:` line written
only in a pull request's *description* does not reach the squash commit: write it in the message
of every commit of the branch, or have the repo's setting changed to the pull request's title and
description (the owner's, in the repo's settings). Both repos also allow a merge commit. Its
own message is GitHub's "Merge pull request …" with no `Flag:` line, and it is the one commit
the first-parent reading sees, so a change merged that way counts as not behind a switch.
Nothing checks at merge time that a pull request carries the line
([below](#what-is-not-built-yet)).

**Recorded checks.** "Can be turned on after this release" marks a feature with `(no check is
recorded with it on at this commit: flags record-check first)` when pre-prod's store holds no
record for pre-prod's commit with that switch on. A feature the release itself would turn on
(`WOULD GO ON`) gets a line of its own when it has none: record one before the release, or
switch it off in live first.

**Since the last release** counts live's emergency switch-offs and its recorded rollbacks (a
`rollback --broken`, or a `flags rolled-back` after a plain one), each with its date, from the
log entries written after the newest recorded release.

**Candidates for removal** are listed, never acted on: a switch on in live for 14 days without a
switch-off, and a switch off in both places for 30 days. Removing a switch is a pull request
that takes the wrapping out of the code and moves the entry to `retired`, and it happens only
on the owner's word.

### The release record and the release-notes page

After `release.yml` has finished and live runs the commit:

```sh
portfolio-app flags release --env production --sha <commit> --by <name> --word "<the owner's words>" \
    [--version vX.Y.Z] [--note "<one approved line for a change that has no switch>"…] [--flag <name>…]
```

It refuses unless every live Worker runs that commit. It records, in one log entry, the commit,
its version if one is given ([below](#a-releases-version-and-its-tag)),
the approved notes and the switches turned on with the release (each named, each under the
rules of `flags on`), and updates the release notes. What was served under the release recorded
before it is compared with what is served now, so a feature that the release itself turned on in
live (`WOULD GO ON` in the view) must be named with `--flag` too, one whose switch was removed
included; the command refuses until it is, or until it is switched off (or, when its switch was removed, until
the release is rolled back). `--env preprod` does the same for
pre-prod's store without a word, so the owner can read the notes on pre-prod before saying yes.

**After a rollback that did not record itself**, once live runs the older commit. That is a
plain `rollback` (one the owner asked for), or a `rollback --broken` whose store write failed;
a `rollback --broken` that ended with `done` has recorded all of this already:

```sh
portfolio-app flags rolled-back --env production --to <commit> --by <name> \
    [--word "<the owner's words>" [--flag <name>…] | --broken "<what broke>" --seen <what showed it>]
```

It rolls nothing back; it records that an earlier release is live again. The notes recorded for
every release after it are withdrawn: they leave the public document in the same write and stay
in the release record, marked with when and why. They are served again only if the release they
belong to is itself recorded as live again with `flags release`; a new release that contains the
same change gives its note again. "After" is the order in which releases were first recorded, not
git's. A commit the record has never seen is refused, so record the release that is live when an
app gets its store. A switch that goes on because the older code is back must be named, as in a
release, or switched off first; `--flag` needs the owner's words. When the older commit is still
the one recorded as live, because the release that went away was never recorded, there is nothing
to record, and `--flag` is refused: use `flags on`.

**One wrong note** is withdrawn by itself, with a reason, and logged like a flip:

```sh
portfolio-app flags withdraw-note --env <env> --note "<the note, word for word>" --reason "<why>" --by <name>
```

It stays in the record and does not come back when its release is recorded again. Its replacement
is a new `--note` on `flags release` for the commit that is live, approved like any other. A
feature's line is not such a note: it comes from `flags.json` and goes with its switch. A line
from [before versions](#what-came-before-versions) is withdrawn the same way.

#### A release's version and its tag

`--version` gives the release its version: `v`, three plain numbers and two dots, as in
`v1.0.0`. Nothing before or after it, no leading zero, no `-rc.1`. The owner's word for the
release fixes the number; the tool never picks one and never raises one. The release record
keeps it on the release, and the page heads that release's notes with the version and the day
that environment recorded it: `v1.0.0 · 30 December 2026`.

**The rule.** Live's record is the only authority on versions; a version on pre-prod is a preview
label. On live: strict, a commit gets one version once, each higher than the last, never moved.
On pre-prod: a recording is accepted whenever its version is higher than live's highest (or is
exactly the version live already holds for that same commit); pre-prod's own earlier labels never
block it, so a preview may move to a newer commit and a commit may be given a different number,
and the newest recording wins for what the page shows. The tag step and the production recording
key on live only, with one cross-check: pre-prod must be showing that commit under that version
at release time, so the owner released what he read. [`release-gate --version`](#the-gates-version-rule)
asks that same rule before the release is deployed, so a release started with a version pre-prod
does not hold for the commit stops there, with live untouched.

`flags release` refuses these, and writes nothing:

| refused | on | why |
|---|---|---|
| a `--version` that is not `vX.Y.Z` (exit 2, before anything is read) | both | one form, so a version, its tag and its heading are the same text |
| a version that is not higher than every version live has recorded, the versions of releases that were rolled back included, unless live holds it for this same commit | both | a version is given once, and its tag cannot be moved |
| another version for a commit live has recorded under one | both | a release keeps the version it was recorded with. Recorded again on live, with the same `--version` or with none, it is that version still |
| a version pre-prod's record does not hold this commit under now | live | the owner released what he read. Record it on pre-prod first |
| a commit that has no version in that environment's record and no `--version`, with notes or without, once that environment has recorded a version | both | a release also brings features' lines, so every release after the first version has one of its own to put them under |
| a version, when live's record cannot be read; on live, also when pre-prod's cannot | both | the check is the rule. The message names the record. A store that does not exist, and that no Worker config binds, holds no versions |

Until an environment records its first version, none of this applies: a release is recorded
without `--version` as before, and its notes are shown under the day they were recorded.

The two environments keep separate records, so **pre-prod records a version before live does**:
`flags release --env preprod --sha <commit> --version v1.0.0 --note "…"`, when pre-prod runs the
commit, puts the block on pre-prod's page for the owner to read before the release. Each
environment heads the block with the day it recorded the version itself, so pre-prod's page shows
the day of the preview and live's the day the release was recorded.

<a id="a-preview-that-moves"></a>
**A preview that changes.** Until live has recorded the release, pre-prod's label is whatever was
recorded last, with the same command: `flags release --env preprod --sha <commit> --version
vX.Y.Z --note "…"`.

- **A fix: the same version on a new commit.** The label moves. The older commit keeps its place
  in pre-prod's record without a version, and the notes recorded on it under a version are
  withdrawn in the same write and printed. **Give again, with `--note`, every line that still
  holds**: the new commit starts with none.
- **Another number for the same commit**, higher or lower, when the owner's word names one: the
  commit is shown under the new number, its notes go with it, and the old number is gone.
- **The label's day** is the day of its newest recording, a note added later included.
- **A new commit under a new number** leaves the older preview on the page, under its own label.
  Take its lines off with `flags withdraw-note --env preprod`, one by one; a label with no line
  left has no block. The command withdraws a line wherever it stands, so if the new preview has
  the same line, give it again afterwards with `--note`.

Pre-prod sees only what live has *recorded*: once a release has run, record it on live before
pre-prod records another commit.

**The tag.** The app's release workflow creates the tag `vX.Y.Z` on the app's repository, at the
released commit, as its last step:

```sh
portfolio-app release-tag --sha <commit> --version vX.Y.Z [--repo <owner/name>] [--clone <dir>] [--apply]
```

```yaml
release:
  environment: production
  permissions:
    contents: write          # to push the tag, with whatever the job already needs
  steps:
    - uses: actions/checkout@<a full commit sha>
      with:
        fetch-depth: 0       # the released commit, origin/main and the tags
    # … the deploy, then verify-deploy …
    - uses: akshaydev17-portfolio-apps/my-skills-package/actions/release-tag@<the new version>
      with:
        sha: ${{ inputs.sha }}
        version: ${{ inputs.version }}
        cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
        cloudflare-account-id: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

It makes one annotated tag and pushes that one ref, without force. It refuses, and makes no tag,
unless all of these hold:

- every live Worker runs the commit: a release is tagged after it has finished;
- live's release record holds the commit under exactly that version, or could take it: it does not
  hold the commit under another version, and the version is higher than every version live
  recorded;
- pre-prod's release record holds the commit under that version now;
- both records can be read;
- the commit is a commit of `origin/main`;
- the remote has no tag of that name on another commit, and the clone has none that the remote
  lacks.

A tag of that name that already names the same commit is left as it is, and the step passes: a
job run again, or the same commit released again after a rollback, does not fail on its own tag.
In that one point it differs from this repository's `scripts/actions-tag.mjs`, whose approach it
otherwise takes (the remote is asked for its tags, the commit must be on `main`, the tag is
annotated, one ref is pushed without force, and a refused push leaves no tag in the clone):
that script cuts a new version on every run and refuses an existing tag whatever it names. The
step never moves a tag, never deletes one on the remote and never forces a push, so it works in
a repository whose ruleset refuses updates and deletions of tags; creating a tag must be allowed
there. It creates and changes no ruleset: whether an app's repository has one is set outside
this tool. Without `--apply` the command prints what it would do; the action always applies.

**A rollback and versions.** `flags rolled-back` and `rollback --broken` take no version, and
`--version` on `flags rolled-back` is a usage error: a rollback releases nothing new.

- The release that is live again keeps the version it was recorded with, and its block is shown.
- The notes of every later release are withdrawn, as before versions. A version with no line
  left has no block.
- The release that went away keeps its version in the record, and its tag stays where it is: the
  version is taken. In live the fix is a new commit and needs a higher version; `v1.1.0` rolled back is
  followed by `v1.1.1` or `v1.2.0`, never by `v1.1.0` on another commit. If the same commit is
  released again, `flags release` records it as live again under its own version, with or
  without `--version`, and its notes are served again.

**A withdrawn note and versions.** `flags withdraw-note` takes one line away. It never changes a
version and never frees one: a version whose every line was withdrawn has no block, and on live
it is still taken.

#### What came before versions

```sh
portfolio-app flags before-notes --env <env> --note "<one line>"… --by <name> [--word "<the owner's words>"]
```

Lines for what changed before the app had versions. They belong to no release and to no day. The
page shows them as one block, last, headed `Before vX.Y.Z`, where `vX.Y.Z` is the first version
that environment recorded. The heading is worked out from the record and never typed, so it
cannot name a version that did not exist, and it stays the same when later versions are recorded
and when a rollback goes back to or past the first one. On pre-prod, where a version is a preview
label, it is the lowest one the page has a line under, or the one of the commit recorded last, so
an abandoned number does not name the block.

- **In live it needs `--word`**, the owner's words for these lines, like a release's notes. In
  pre-prod it needs none.
- The lines are shown in the order given. A later run adds its lines after the ones already
  there, and a line that is already recorded is skipped.
- After them, in the same block, come the lines the environment holds with no version, by
  themselves: the notes of releases recorded before the first version, and the line of a feature
  that is under no version. They are newest first, and a text that is already in the block is
  not shown twice.
- It takes no `--sha`, `--version`, `--to` or `--flag`: the lines are tied to no commit.
- Each environment has its own: lines recorded on pre-prod are not on live's page.
- `flags log` lists the entry, and `flags withdraw-note` takes one line back, with a reason.

**Before any version is recorded, the lines are recorded and not shown.** There is no true
heading for them yet. They are in the release record and in the log only: the public document
does not hold them, and the provider serves none of them. `flags notes` then lists them on stderr,
each on a `!` line, so the operator sees what is waiting. They appear in the same write as the
first `flags release --version` of that environment.

#### What the page serves

```sh
portfolio-app flags notes --env <env>     # what the page serves
```

When the running commit or its `flags.json` cannot be read, it says so on stderr, because the
page may then differ.

```json
{
  "entries": [
    { "version": "v1.1.0", "date": "2027-01-14", "note": "MP pages now show attendance figures." },
    { "version": "v1.0.0", "date": "2026-12-30", "note": "Added a release notes page." }
  ],
  "before": { "version": "v1.0.0", "notes": ["Every state's bills are listed.", "MP pages open for every seat."] },
  "updated": "2027-01-14T09:00:00Z"
}
```

A line of a release that has a version carries `version`, and its `date` is the day that
environment recorded the version, whenever the line itself was added. Every line that has no
version is in `before`, which is there only when a first version exists and there are lines for
it. While the environment has no version, every line is in `entries` as `{ "date", "note" }`,
with the day it was recorded.

What is in it, and what never is:

- a release's approved `--note` lines, from the day they were recorded, until they are withdrawn;
- for each switch that is **on in live**, its `release_note`, from the day it was turned on. The
  lines are worked out again from the store and the running commit's `flags.json` at every flip
  and every `flags release`, so a feature that was held off, or rolled back, and is on again has
  its line again. When the running commit cannot be read, a switch-off takes away its own lines
  and touches no other;
- a switch that is off in live, or whose code is not yet released, does not appear: not its
  name, not its description, not its note. A switch that is switched off, for any reason, loses
  its line in the same write. `test/flags.test.mjs` and `test/flags-provider.test.mjs` hold this;
- no switch is named in what is served, not even one that is on;
- a retired switch keeps its line while the running commit lists it with the feature kept
  (`"settled": "on"`), and loses it when the feature was scratched. After a rollback to a commit
  that still declares the switch, the switch decides again. `retired` holds no `release_note`,
  so a feature that had no line when its switch was removed gets one only as a `--note`.

**Which version a feature's line is under.** The version of the release that is recorded as live
when its switch goes on: the release that turned it on, or, for a switch turned on between
releases, the one live then. The line stays there through later releases. After a rollback past
that version, a feature that is still on is shown under the version that is live now. When the
release recorded as live has no version (a rollback to one from before versions), the line has none
either, and is in the block `Before vX.Y.Z`. One limit: on pre-prod
the recorded release can be older than the commit pre-prod runs, so a switch turned on there
before `flags release --env preprod` is shown under the older version until that release is
recorded and brings it on.

It is filtered twice: when the tool writes the document, and again when it is served, where a
feature's line is shown only while its switch reads as on in that running copy, or that build
lists it as retired with the feature kept. So a state
changed outside the tool cannot leave a line behind. The lines from before versions are filtered
the same way: the tool writes them only once a first version exists, and the provider serves
them only under a version of the right form.

**The page an app adds.** One route under the app's own path, for example
`/elections/release-notes/`, public like the rest of a public app, served by the app's Worker
from the provider object `createFlagsProvider` returned. It
never reads the log. No site-wide route is added, and the page in pre-prod shows pre-prod's
notes behind pre-prod's sign-in. The page itself is the app's to write; election atlas is first.

Every app draws its page from the same blocks, so the grouping and the headings are the same
everywhere:

```js
const blocks = await provider.releaseNoteBlocks();
// [ { kind: "version", heading: "v1.1.0 · 14 January 2027", version: "v1.1.0", date: "2027-01-14", notes: ["…"] },
//   { kind: "version", heading: "v1.0.0 · 30 December 2026", version: "v1.0.0", date: "2026-12-30", notes: ["…"] },
//   { kind: "before",  heading: "Before v1.0.0",             version: "v1.0.0", date: null,         notes: ["…"] } ]
```

The page writes each `heading` and each note as text, in that order, and works out nothing
itself. A version's heading is the version, a space, a middle dot (U+00B7), a space, and the day
as `D Month YYYY`. Versions come highest first, and the block from before versions is last. An
environment that has no version yet has one block for each day instead, newest first
(`kind: "date"`, headed `20 December 2026`), and never both kinds. `releaseNoteBlocks` is in the provider file, exported, and also a method of the
provider; `releaseNotes()` still returns the document above, for a page that shows `updated`.
An app takes both by copying the provider file, as it does the reader
([The reader](#the-reader-an-openfeature-provider)).

<a id="the-live-mark"></a>
**The "Live" mark.** site-shell's `releaseNotes()` takes an optional `live`, the version
production is running, and marks the newest listed version that is not newer than it
([site-themes README, "The Live mark"](https://github.com/akshaydev17-portfolio-apps/site-themes#the-live-mark)).
The reader works it out:

```js
const live = await provider.liveVersion(env.VERSION?.tag); // "v1.1.0", or null
return env.SHELL.releaseNotes(data, { app, path, live });
```

It looks the commit up in the release record and answers with the newest numbered version at or
below it: the commit's own, else the highest one recorded before it. It answers `null`, and no
version is marked, when:

- no commit is given, or it is not a full sha (a Worker version made without `--tag`);
- the record does not hold the commit: just after a release and before `flags release` records
  it, or a deploy that is never recorded. This holds even when an older, numbered release is
  below it, since the Worker has no git history to tell;
- the commit is recorded without a version and no release recorded before it has one;
- there is no store, it cannot be read, or what it holds is not a release record.

The record's own "live" field is not used: a plain `rollback` moves the Workers and writes
nothing to the store. After one, the older commit is looked up and the mark moves down to its
version. A change to the record shows within a minute or two, as a note does.

**What each app does** (no app does it yet):

1. Copy the new provider file, and change the sha256 it holds in the same pull request.
2. Draw the page with `env.SHELL.releaseNotes()`, if it does not already.
3. Give the Worker that serves the page `"version_metadata": { "binding": "VERSION" }`, at the
   top level and again in `env.preprod` (bindings are not copied there). Its deploy already has
   to tag the version with the commit (`wrangler deploy --tag`).
4. Pass `live` as above. Never pass a version written in the app or taken from the notes.

The quiz's page Worker (`frontend/wrangler.jsonc`) has no `version_metadata` binding, so it
needs step 3; the atlas's has it. In an app with several Workers, the commit is that of the
Worker answering the page: if a release or rollback left them on different commits, the mark
follows that one. Pre-prod's page marks nothing, whatever is passed; site-shell sees to that.

**A store from before versions.** Until the environment records its first version, its notes are
served exactly as they were, each as `{ "date", "note" }`, and drawn under their own day. When
the first version is recorded, those lines move into the block `Before vX.Y.Z` by themselves:
nothing is migrated and nothing is recorded again. To put some of them first, in an order of
your own, record them with `flags before-notes`, word for word: each is still shown once. An app that still has the provider file of an earlier
version reads the new document without error: a version's lines are shown under the day each was
recorded, and the lines from before versions are not shown (tried under Node on 2026-12-30 with
the file as tagged `v6.0.0`).

#### A first versioned release, with a block from before versions

`<commit>` is the commit pre-prod runs and the owner is about to release; it holds the new
provider file, a page drawn from `releaseNoteBlocks()`, and the `release-tag` step. The lines are
the ones the owner approved.

On pre-prod, before the release, with no word:

```sh
portfolio-app flags before-notes --env preprod --by <name> \
    --note "<the first line from before versions>" --note "<the second>"
portfolio-app flags release --env preprod --sha <commit> --version v1.0.0 --by <name> \
    --note "Added a release notes page."
portfolio-app flags notes --env preprod
```

**Each of the first two ends with its closing line only after the store shows its write**, which
on a real store can take about a minute each; run the next when it has (`done`, then `the
release of … is recorded as v1.0.0`). On `v8.0.0` these two commands, run back to back on
2026-12-29, lost the lines of the first: the second read the record as it was before. They may
now be run one straight after the other, and the second works from the first's write even when
the first was cut off
([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)).
Then check, before the owner is asked to read: **`flags notes` must print both the version's
line and `before` with every line given**, and no line that starts with `!`.

- A command that ends with `written, but not confirmed` (exit 1) wrote, and the store did not
  show it within three minutes, or showed another write that did not see it. Run `flags notes`
  and `flags log`, then the same command again if they do not show it or it named another entry. A line that is already recorded is not recorded twice.
- A command that refuses over a write that is "not in" the record names a log entry. Read what
  it prints, and run again the command that recorded it, with `--lost <that entry's id>`: for
  the lines from before versions that is the first command above.

The owner reads pre-prod's page: `v1.0.0 · <today>` with its line, then `Before v1.0.0` with the
others. If the owner wants a fix first, run the second command again for the new commit pre-prod
runs, with the same version and every line that still holds; `before-notes` is not run again. If
the owner's word names another version, run it again for the same commit with that `--version`
([a preview that changes](#a-preview-that-moves)). On the owner's word for the release, with the
version pre-prod now shows for that commit:

```sh
gh workflow run release.yml -f sha=<commit> -f version=v1.0.0     # the app's release workflow; the input names are the app's
```

Its gate step, given the version, refuses before the deploy unless pre-prod's record holds
`<commit>` as `v1.0.0`: then nothing has run, and the fix is the second command above for the
commit and version the owner named, and the workflow again. Its last step, `release-tag`, creates
the tag `v1.0.0` at `<commit>`. Then live's record, with the owner's words:

```sh
portfolio-app flags before-notes --env production --by <name> --word "<the owner's words>" \
    --note "<the first line from before versions>" --note "<the second>"
portfolio-app flags release --env production --sha <commit> --version v1.0.0 --by <name> \
    --word "<the owner's words>" --note "Added a release notes page."
portfolio-app flags notes --env production
```

`before-notes` goes first so that live's page gets both blocks in one write: the lines are in
the record and not on the page until the release is recorded. The same holds here as on
pre-prod: wait for each closing line, then **check that `flags notes --env production` prints
the version's line and `before` with every line the owner approved**, with no `!` line, before
the owner is told that the release notes are live. Every later release is the two `flags
release` lines and the workflow, with the next version.

The rest of this section is for a release that deployed all the same: its workflow gave the gate
no `version`, or pre-prod's label was moved after the gate read it.
If pre-prod's record did not hold the commit under that version, the tag step refuses and the
release itself has still run. Live's `flags release` refuses for the same reason. Record it on
pre-prod first, which needs pre-prod to still run that commit: `flags release --env preprod --sha
<commit> --version vX.Y.Z …`. Then make the tag, by running the job again or from the fleet's
machine with `portfolio-app release-tag --sha <commit> --version vX.Y.Z --repo <owner/name>
--clone <dir>` (read the plan, then `--apply`), and record the release on live.

If pre-prod has moved on to another commit, two things are left. Put pre-prod back on the released
commit (`rollback --env preprod --to <commit> --apply`, while Cloudflare still has that version),
and do the above. Or leave that release without a version: it stays live with no tag and no entry
in live's record, and its notes go with the next release, which is previewed under its version
first. No command records a version on live that pre-prod does not hold.

### What is not built yet

Parts of the approved design that this version leaves out, so nobody relies on them:

- **The release gate's rule about a recorded check.** The design has `release-gate` also require
  a recorded check of pre-prod's commit "as live will be". `release-gate` has its four rules
  about the commit and the Workers and the one about the version, and not this one. The
  record that exists is held at the turn-on, not at the release: a release of code whose
  switches are all off needs none.
- **The per-request override** by which a hosted check asks pre-prod for "as live will be", and
  with it any record of a combination pre-prod was not itself set to. The recorded check does
  not need it: it records what pre-prod's own stored states were.
- **`rollback` with no commit named.** The design lets a broken release be rolled back to "the
  previous version" without naming it. `rollback` takes `--to <commit>` always.
- **A reader for pages and for Python**, and a command that copies the reader into an app or
  checks an app's copy against this one.
- **A check of the `Flag:` line at merge.** `flags report` reads the line from commit messages
  and sorts by it; nothing refuses a pull request that has none, and none is required.
- **A release-notes page for a new app, and the page of each existing app.** The tool gives the
  blocks; each app's page, its new provider file and its `release-tag` step are changes in that
  app's repository, and no app has them yet.
- **A check that a recorded version has its tag.** `release-tag` refuses a tag that does not
  match a record. Nothing looks the other way: `flags release --version` on live does not ask
  whether the tag exists.
- **A tag ruleset on an app's repository.** `release-tag` never moves or deletes a tag itself.
  Only a ruleset stops a person or another tool from doing so, and this tool creates none.

**What only a real release of a real app can show** about versions and tags, because nothing
here reached GitHub or Cloudflare:

- that the job's own token, with `contents: write`, in a job that declares `production`, may
  push a new tag, and that an app's tag ruleset lets a tag be created while it refuses a move.
  The tests push to a bare repository in a temporary directory whose hook refuses a changed or
  deleted tag, as a stand-in;
- that GitHub runs `actions/release-tag` from a `uses:` line at a version tag, with the
  checkout `actions/checkout` leaves (the remote named `origin`, its credentials kept for the
  push, `origin/main` present with `fetch-depth: 0`). The tests run the action's one step
  through a stand-in runner with the network off;
- whether a tag pushed with the job's token starts any workflow of the app that listens for
  tags. GitHub documents that an event made with that token starts no workflow run; that was
  not read again for this change, and not tried;
- the gate's version rule on a runner. The tests run it against the suite's in-memory stores,
  filled by the real `flags release`, with a stand-in token and stubbed answers from GitHub: they
  show which verdict follows from which two records, that it is the verdict live's recording then
  gives, that only `GET`s are made, and which paths are read (the list of stores and, for each
  of the app's two, the key `releases` and the names of its copies). They do not show that the
  `production` environment's real token may list the account's stores and read pre-prod's
  (stated above from how the token is set up, and from `release-tag` needing the same reads; no
  release has run that step either), nor what Cloudflare answers a token without the permission
  (the stand-in answers 403, as the API reference says). The gate now also lists the names of a
  record's copies: that the same token may
  list a store's key names is taken from the permission it holds and was not tried on a runner.
  The action's `version` input is shown to reach the command through the stand-in runner, not
  through GitHub;
- the stores as Cloudflare keeps them, and a deployed Worker serving the new document: the
  tests use the suite's in-memory store, and the provider under Node and behind the OpenFeature
  SDK;
- how the real store answers a read after a write. The suite's store answered every read at
  once, which is why the fault of 2026-12-29 passed every test. `test/flags-stale-read.test.mjs`
  now runs every command that writes against the same store made to answer as Cloudflare
  documents: a read cached where it was made for 60 seconds, a missing key included, and, where
  a test asks for it, a new key that is late in the list, everywhere or at a second place. That
  shows what each command reads, writes, waits for and refuses **given a store that behaves so**:
  that the fault does not recur on it, cut-off first command included; that no command says it
  is done before the store shows its write, or after three minutes without it; that two writes
  which did not see each other are refused by name and answered with `--lost`, or found
  by the second while it waits; that a list with a gap is waited for and not called a loss, and that a
  gap which never closes stops no emergency and is answered once with `--lost`; that
  a write taken in part is finished by the same command. It does not show that the real store
  behaves so. Not known until a store is used: how long a read through the API stays behind
  (seen once, about a minute); whether a list through the API can be behind at all; whether a
  copy's name, which holds `~` and is up to 120 characters long, is taken and listed as written
  (none was written, and the limit on a key's name was not read again for this change); whether
  180 seconds is enough; and what a second machine
  sees. The first commands of this version on a real store, on pre-prod, are that test: read
  what they print, and `flags notes` after them;
- an app's page drawing the blocks, and the hash an app holds for its copy of the provider;
- a deployed Worker with an earlier provider file reading a document this version wrote. Under
  Node, with the file as tagged `v6.0.0`, it served a version's lines under their own days and
  none of the lines from before versions.

## One-time machine setup

### Config file

`~/.config/portfolio-app/config.json` by default; override with `--config <file>`. It must live outside any git work tree, and the script refuses one that
does not. Placeholder values:

```json
{
  "domain": "example.com",
  "accountId": "0123456789abcdef0123456789abcdef",
  "team": "your-team",
  "allowedEmails": ["you@example.com"],
  "ownerEmail": "you@example.com"
}
```

| field | meaning |
|---|---|
| `domain` | the site's hostname; Access destinations are `<domain>/<prefix>` and `<domain>/<prefix>/*` |
| `accountId` | the Cloudflare account id (32 hex characters) |
| `team` | the Zero Trust team name: the `<team>` in `<team>.cloudflareaccess.com` |
| `allowedEmails` | who may sign in; becomes the reusable policy's `include` rules |
| `ownerEmail` | optional: which of `allowedEmails` is the owner's own address, the one a pre-prod copy of an app's data keeps ([Contact columns](#contact-columns-no-address-but-the-owners-in-the-copy)). Needed only when `allowedEmails` holds more than one; with exactly one, that one is the owner's. It must be one of `allowedEmails` |

### Keychain entries

Every entry is read at run time with `security find-generic-password -s portfolio-app -a <account> -w`,
and its value is never written to a file, a log line or the plan output.

| service | account | token | used for |
|---|---|---|---|
| `portfolio-app` | `cloudflare-setup-token` | broad setup token; permissions below | Cloudflare API calls from this machine only |
| `portfolio-app` | `cloudflare-deploy-token` | the narrow deploy token the sub-apps' CI deploys live with | sent to GitHub's `production` environment as `CLOUDFLARE_API_TOKEN`; and, on this machine, the pre-prod commands that read, migrate, set a pre-prod Worker's secrets or roll back, the Workers step of both bootstraps (it asks whether each Worker exists and creates a missing one as a placeholder, which takes `Workers Scripts: Edit`, as every deploy does), and the `flags` commands but `check` and `restore`. For an app with switches it also needs `Workers KV Storage: Edit`: the `flags` commands and `rollback --broken` write the store with it, and it deploys Workers that bind the store. `flags restore` does not use it |
| `portfolio-app` | `cloudflare-preprod-token-<repo name>` | one app's [pre-prod deploy token](#the-pre-prod-tokens), pasted by hand | sent to that repo's `preprod` environment, then deleted by `bootstrap --env preprod --apply` |
| `portfolio-app` | `cloudflare-preprod-data-token` | the [pre-prod data token](#the-pre-prod-tokens), pasted by hand | sent to a repo's `preprod-data` environment as `CLOUDFLARE_API_TOKEN` by every `bootstrap --env preprod --apply`, over the one that is there, and kept: it must hold the current token |
| `portfolio-app` | `cloudflare-key-watch-token`, `cloudflare-backup-watch-token`, `github-key-watch-token` | the [key watch](#one-time-setup)'s three read-only keys | stored as secrets of the `site-key-watch` Worker by `key-watch --apply` |
| `portfolio-app` | `preprod-checks-client-id`, `preprod-checks-client-secret` | the pre-prod service token's two values | written by `bootstrap-site --env preprod --apply`; sent to a repo's `preprod` environment as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` |

The setup token's permissions, as the Cloudflare dashboard names them. Some reads name a missing
permission: when the token may not read an R2 bucket (`--public` or `--env preprod`), the zone,
its Worker routes or the Worker scripts (`--public`), or is refused the service tokens or what the
backup reads: R2, the key-value stores, the Worker scripts (`bootstrap-site`),
the plan shows a `✗` line naming the permission to add. A token missing Access or D1 permission fails the run (exit 1) with Cloudflare's error
instead. Planning only reads, so a token that can read but not edit R2 Storage or Workers Routes
passes the plan and is caught at `--apply`, possibly after D1 or R2 already exist; re-running
after fixing the token resumes safely, since every step only fills in what is missing.

| permission | needed for |
|---|---|
| Account · Access: Apps and Policies · Edit | every run: Access policies and apps (a `--public` run only reads the apps) |
| Account · D1 · Edit | every `bootstrap` run: the D1 database |
| Account · Workers R2 Storage · Edit | `--public` or `--env preprod`, when the clone binds an R2 bucket; `bootstrap-site`, for the backup bucket and its rules; `flags restore`, which reads that bucket |
| Zone · Zone · Read, on the site's zone | `--public`: finding the zone id for the routes |
| Zone · Workers Routes · Edit, on the site's zone | `--public`: listing, creating and replacing (deleting the old pair of) the route |
| Account · Workers Scripts · Read | `--public`: checking the Worker is deployed before routing to it |
| Account · Workers Scripts · Edit | `bootstrap-site`, and a `bootstrap` that creates a switch store once the backup Worker exists: uploading that Worker; `flags restore`, which reads the commit the app's Workers run; `key-watch --apply`, uploading its two Workers |
| Account · Workers KV Storage · Edit | `bootstrap-site`, which lists the stores to back up; `flags restore`, which reads and writes the store and creates one that is gone; `bootstrap --flags-only`, and any `bootstrap` of a repo with a `flags.json`: finding and creating the app's switch store. Without it the plan shows a `✗` naming this permission and this token |
| Account · Access: Service Tokens · Edit | `bootstrap-site --env preprod`: listing and creating the service token. A token that lacks it can pass the plan and be refused at `--apply`: see "Run for real, reported by the operator" under the pre-prod research notes |

Create each once (the `-w` with no value makes `security` prompt for it, so it stays out of
shell history):

```sh
security add-generic-password -s portfolio-app -a cloudflare-setup-token -w
security add-generic-password -s portfolio-app -a cloudflare-deploy-token -w
```

`gh` must be logged in with rights to manage the repo's environments and secrets.

## Research notes (read 2026-10-31)

### Access API: reusable policies, `destinations` vs `self_hosted_domains`

- **AUD tag:** an application record carries a read-only `aud` string ("Audience tag", at most
  64 characters) in the create, list and get answers. Checked against Cloudflare's published
  OpenAPI schema (`cloudflare/api-schemas`, `openapi.json`, read 2026-11-25): the
  `GET /accounts/{account_id}/access/apps` item schema has `aud`. The tests' Cloudflare stand-in
  mints one on create, as the API does; no live account call has confirmed it.
- **Reusable policies** are account-level: `GET`/`POST /accounts/{account_id}/access/policies`
  ("Lists Access reusable policies"). A policy's required fields are `name`, `decision` and
  `include`; an email rule is `{"email": {"email": "…"}}`. List items carry `reusable` and
  `app_count`.
- **Applications:** `GET`/`POST /accounts/{account_id}/access/apps`. An application links a
  reusable policy with `policies: [{ "id", "precedence" }]`, and "reusable and inline policies
  are mutually exclusive". `destinations` ("List of destinations secured by Access. This
  supersedes self_hosted_domains") takes `{ "type": "public", "uri": "<host>/<path>" }` entries
  whose URIs may carry a path and wildcards. If `destinations` is given, `self_hosted_domains` is
  ignored, and `self_hosted_domains` itself was "deprecated in favor of destinations and will be
  supported until November 21, 2025". So bootstrap writes `destinations` only, and reads both
  fields (plus `domain`) when looking for an existing app. The list endpoint filters by `domain`
  / `name` / `exact`, but bootstrap lists all apps and matches destinations client-side, so a
  partial overlap is visible too.
- Sources:
  - [create app](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/)
  - [list apps](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/list/)
  - [create policy](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/policies/methods/create/)
  - [list policies](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/policies/methods/list/)

### Mixed apps: Bypass policies and overlapping apps (read 2026-11-15)

- **Bypass for Everyone:** a reusable policy's `decision` may be `allow`, `deny`, `non_identity`
  or `bypass`. The Everyone rule is `{"everyone": {}}`, "an empty object which matches on all
  users".
- **Order inside one app:** "Bypass and Service Auth policies are evaluated first", then Block
  and Allow.
- **Overlapping apps:** the application-paths page says, in full: "When multiple rules are set
  for a common root path, the more specific rule takes precedence. For example, when setting
  rules for `dashboard.com/eng` and `dashboard.com/eng/exec` separately, the more specific rule
  for `dashboard.com/eng/exec` takes precedence, and no rule is inherited from
  `dashboard.com/eng`. If no separate, specific rule is set for `dashboard.com/eng/exec`, it
  will inherit any rules set for `dashboard.com/eng`." On wildcards: "Using a wildcard in the
  **Path** field does not cover the parent path nor the apex domain", so `example.com/alpha/*`
  does not cover `example.com/alpha`.
- **What the last sentence means for an exact public path:** a Bypass destination without a
  wildcard, such as `<domain>/graph/public`, also applies to `<domain>/graph/public/x`. That
  child also matches the Allow app's `<domain>/graph/*`, and the page does not say which of the
  two is "more specific".
- **Inheritance confirmed on the live account, 2026-11-15.** With a Bypass app holding the exact
  path `graph/public` and the Allow app holding `graph/*`, `graph/public/<anything>` answered
  signed out: the exact Bypass destination won. The tool's child probe caught it and stopped
  `--apply`, as designed. With the owner's approval, `graph/public/*`, `graph/public.txt/*` and
  `graph/manifest.webmanifest/*` were then added to the existing Allow app
  `graph-notes (/graph)`; after that, a child of each exact public path redirected to the Access
  login while the exact paths stayed public. So the more specific `<path>/*` beats the inherited
  exact destination, and the tool now adds that narrowing destination itself for every exact
  public path but the bare prefix and `<prefix>/` (next section), whose children the Allow
  app's own `<prefix>/*` already answers. It still probes a child of each one, in `--apply`
  and in `verify`.
- **Updating an app:** `PUT /accounts/{account_id}/access/apps/{app_id}` replaces the app with
  the body sent; it is not a patch. So the tool reads the app with
  `GET /accounts/{account_id}/access/apps/{app_id}` and sends back all of it, with policies as
  `{ id, precedence }` links and only its destinations changed: the narrowing ones added to the
  Allow app, the newly listed public ones added to the Bypass app, or `<prefix>/` taken out of
  the Bypass app again (step 5 of the mixed app's Access step).
- **Not answered by the docs:**
  - which app applies when two apps hold the same destination. The tool never creates one:
    a listed destination held by any other app is a conflict.
  - whether the apps list always carries policies inline. Bypass detection reads a policy
    inline when it is there and otherwise looks it up by id in the policy list.
- **Confirmed against the live account:** the inheritance above, and that a narrowing
  `<path>/*` on the Allow app beats it (2026-11-15). The rest is from the docs only.
- Sources:
  - [reusable policy create](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/policies/methods/create/)
  - [Access policies, order of execution](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)
  - [application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)
  - [update app](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/update/)

### The trailing-slash path `<prefix>/` (read 2026-11-15)

- **A trailing-slash destination is a path like any other.** The API's public destination is
  `{ "type": "public", "uri" }`, where `uri` is "The public hostname and optional path to
  secure." The application-paths page lists what Access paths do not support, under
  "Unsupported URLs": port numbers, query strings ("Query strings (such as `?foo=bar`) are not
  supported in Access application paths") and anchor links. A trailing `/` is not among them,
  and the only wildcard limits are "At most one wildcard in between each slash in the **Path**".
  Neither page mentions a trailing slash anywhere, so the docs neither forbid `<domain>/<prefix>/`
  nor describe it. The tool maps `/<prefix>/` to exactly that destination.
- **Access does not fold `/x/` into `/x`.** Cloudflare's Gateway docs say "Gateway ignores trailing
  forward slashes (`/`) in URLs", but that is Gateway's URL lists, not Access. On the live account
  (2026-11-15), with the Bypass app holding exactly `time-track` and the Allow app `time-track/*`,
  `/time-track` answered 200 signed out and `/time-track/` redirected to the Access login. If
  Access ignored the slash, both would have answered the same way. The answer shows that
  `time-track/*` covers `/time-track/` and beats the `time-track` that `/time-track/` would
  otherwise inherit.
- **A destination covers its subpaths.** The API's destination override field says "Unlike the
  `uri` in public destinations, override path patterns do not implicitly cover subpaths; to do
  that, use a wildcard", so a public destination's `uri` does implicitly cover them. This matches
  the application-paths page ("If no separate, specific rule is set for `dashboard.com/eng/exec`,
  it will inherit any rules set for `dashboard.com/eng`") and the live inheritance noted above.
  So `<prefix>/` in the Bypass app also applies to `<prefix>/<child>`.
- **Not answered by the docs:** whether `<prefix>/` or the Allow app's `<prefix>/*` is "the more
  specific rule" for `<prefix>/<child>`. The page ranks only a parent against a deeper child
  (`dashboard.com/eng` against `dashboard.com/eng/exec`), and nowhere ranks an exact destination
  against a wildcard one at the same depth. `<prefix>/*` is one character longer, which is how it
  beat the exact `time-track` for `/time-track/`, but the docs never say that length decides. A
  narrowing destination cannot settle it, since `<prefix>/`'s would be `<prefix>/*` itself. So
  the tool relies on its probes. `<prefix>/portfolio-app-verify` and
  `<prefix>/api/portfolio-app-verify` must still redirect after `<prefix>/` is added. If they
  answer signed out, the run that added it takes `<prefix>/` out of the Bypass app again at
  once (step 5 of the mixed app's Access step) and exits 1. It removes that one destination and
  nothing else.
- **Also documented, not used:** a public destination can carry `overrides:
  [{ "behavior": "public", "path_pattern" }]`, "Rules that override how Access handles requests to
  this destination. Each rule can make a matching path public, bypassing Access authentication",
  whose patterns do not cover subpaths. That would make an exact path public on the Allow app
  itself without a Bypass app, but it is a different design from this tool's Bypass app, and the
  guides do not describe it, only the API reference, so it is noted here and not used.
- **Not confirmed against the live account:** whether `<prefix>/` actually wins for
  `<prefix>/` itself, and whether `<prefix>/*` wins for its children. The first `--apply` with
  `/time-track/` will show both, and it takes `time-track/` out again if the children lose.
- Sources:
  - [application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) (Unsupported URLs, Policy inheritance, Limitations)
  - [create app: `destinations[].uri` and `overrides[].path_pattern`](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/)
  - [Gateway lists: URL slashes](https://developers.cloudflare.com/cloudflare-one/reusable-components/lists/), Gateway only

### R2 buckets and Worker routes (read 2026-11-02)

- **R2:** `GET /accounts/{account_id}/r2/buckets/{bucket_name}` returns one bucket;
  `POST /accounts/{account_id}/r2/buckets` with `{ "name" }` creates one and needs
  `Workers R2 Storage Write`. A missing bucket answers 404, which the plan reads as "create".
- **Routes:** `GET`/`POST /zones/{zone_id}/workers/routes`, items `{ id, pattern, script }`,
  and `DELETE /zones/{zone_id}/workers/routes/{route_id}`, needing `Workers Routes Read`/`Write`.
  The zone id comes from `GET /zones?name=<domain>`, which lists only zones the token can read,
  so an empty answer means a missing Zone Read.
- **Routes need a deployed Worker:** the create docs do not say so, but creating a route for a
  missing script is reported (in a Stack Overflow question, not the docs) to fail with
  `10019: workers.api.error.invalid_route_script_missing`.
  So the plan checks `GET /accounts/{account_id}/workers/scripts` first and defers the routes
  until the Worker exists. **Not confirmed against a live account.**
- **Precedence:** when several route patterns match a request, the most specific one wins,
  which is why a broader route such as the home `<domain>/*` is left alone.
- **Query strings (read 2026-11-15):** "Route pattern matching considers the entire request
  URL, including the query parameter string. Since route patterns may not contain query
  parameters, the only way to have a route pattern match URLs with query parameters is to
  terminate it with a wildcard, `*`." Hence the one route `<domain>/<prefix>*`.
- Sources:
  - [create route](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/create/)
  - [list routes](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/list/)
  - [delete route](https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/delete/)
  - [routes: matching behavior](https://developers.cloudflare.com/workers/configuration/routing/routes/)
  - [get bucket](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/get/)
  - [create bucket](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/create/)
  - [Workers errors (10007, Worker not found)](https://developers.cloudflare.com/workers/observability/errors/)

### Wrangler 4 automatic provisioning with `pywrangler deploy` + `d1 migrations apply`

**Conclusion: not confirmed without a live deploy, so step 2 stays as designed.** The source
evidence:

- **Provisioning.** Automatic resource provisioning (open beta, wrangler ≥ 4.45.0) creates a D1
  database on `wrangler deploy` for a binding that has no id, and "resource IDs will be
  automatically written back to your Wrangler config file". It is disabled with
  `--no-x-provision`. Wrangler's provisioning tests include "won't prompt to provision if a D1
  database name belongs to an existing database", i.e. a `database_name` with no id is matched
  by name.
  ([changelog 2025-10-24](https://developers.cloudflare.com/changelog/2025-10-24-automatic-resource-provisioning/),
  [provision.test.ts](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/src/__tests__/provision.test.ts))
- **Remote migrations without an id.** Before wrangler 4.102.0 (2026-06-18), `d1 migrations
  apply --remote` failed on a binding with no `database_id`. Since cloudflare/workers-sdk#14275,
  remote D1 subcommands including `d1 migrations apply --remote` resolve the UUID with
  `GET /accounts/:id/d1/database/:name`. With only a `binding`, they use the name auto-provisioning
  would create, `<worker name>-<binding>`. If that database does not exist yet, the command fails
  and says to run `wrangler deploy` first.
  ([d1/utils.ts](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/src/d1/utils.ts),
  [wrangler@4.102.0](https://github.com/cloudflare/workers-sdk/releases/tag/wrangler%404.102.0))
- **pywrangler.** `pywrangler deploy` syncs Python dependencies and then proxies to
  `npx --yes wrangler deploy`, and it requires wrangler ≥ 4.127.1, so both features above are in
  range. ([pywrangler utils.py](https://github.com/cloudflare/workers-py/blob/main/packages/cli/src/pywrangler/utils.py),
  [cli.py](https://github.com/cloudflare/workers-py/blob/main/packages/cli/src/pywrangler/cli.py))
- **What stays unproven:**
  - an end-to-end CI run on a fresh account;
  - ordering: a deploy job that runs `d1 migrations apply --remote` before the first deploy
    would fail, because the database does not exist until `deploy` creates it;
  - in CI, the id write-back lands in the runner's throwaway checkout, not in the repo.

  If a live trial of "`database_name`, no `database_id`, deploy then migrate" succeeds, step 2
  can shrink to removing the placeholder line instead of creating the database.

### Pre-prod (read, probed and run 2026-12-28)

What the pre-prod commands rest on, and how far each part was taken.

**Read in Cloudflare's documentation.** A service token's `duration` is a Go duration (default
`8760h`) or `forever`; the client secret is shown only in the answer to the create; creating one
needs "Access: Service Tokens Write". A Service Auth policy has the decision `non_identity`, and
a rule naming one token is `service_token` with a `token_id` (the reference describes the rule;
the JSON written here follows that description, not a recorded request). `wrangler deploy
--tag` stores the annotation `workers/tag`, at most 100 bytes; `workers/message` is cut at 1000.
A rollback reaches the 100 most recent versions. The first deployment in the deployments list
is the active one. Setting a Worker secret through the API "creates a new version".

**Read from the account, with the narrow deploy token, GET only.** Access apps and policies,
service tokens (the list reads empty with this token, also once a token exists: seen
2026-12-28), Worker deployments, versions (`?per_page=100` was accepted)
and single versions, secret names, a Worker that does not exist (404, error 10007), D1 by name,
by id and its Time Travel bookmark, an R2 bucket that does not exist (404, error 10006). The
shapes are saved, with every identifying value replaced, in
`test/fixtures/cloudflare-recorded.json`. Two things they showed that shaped the code:

- No deployed Worker carries `workers/tag` today. The only tag on the account was on a
  pull-request preview upload. So `verify-deploy`, the release gate and `rollback` work for an
  app from its first deploy with `--tag`, and read every earlier version as untagged.
- The live sign-in layouts are not all the shape `bootstrap` plans (one app has a Bypass app
  on `<prefix>` and `<prefix>/*` with the Allow app on two narrower paths). So
  `check-access --env production` judges a layout by how its paths resolve, not by comparing
  it with a plan.

**Run with wrangler 4.152.0, locally, no remote call.** `unstable_readConfig` on the two
fixture configs (`test/fixtures/wrangler-resolved.json`): an environment that states nothing
keeps the live routes and cron and loses every binding. The config keys of 4.152.0 and 4.177.0
sorted into inherited and not (`test/fixtures/wrangler-config-keys.json`). And the whole
`migrate` and `seed` flow on a local two-table database, once, during development, with a local
switch that is not part of the tool: a fresh twin with two
migrations pending was seeded from prod at migration 1 and then given only migration 2; a
second `seed` put it back at migration 1, with `preprod/after-seed.sql` applied and the dump
gone. What wrangler printed is in `test/fixtures/wrangler-d1-lab.json`. A compound `SELECT` of 5
terms ran and one of 6 failed with "too many terms in compound SELECT", so tables are counted at
most 5 to a statement. The tests show the order and content of the wrangler commands against a
stub; they do not show that wrangler or D1 behave as the stub does.

On 2026-12-28, after the first real seed of election-atlas failed in CI with wrangler's reason
withheld, the failure was reproduced with the tool at `v1` (677921c) on a local database:
`no such table: main.country: SQLITE_ERROR`, from a dump that writes a table's rows before the
`CREATE TABLE` of a table they reference. Three local databases were then built by
`wrangler d1 migrations apply --local` and exported; the dumps, with what each source held, are
`test/fixtures/wrangler-d1-dumps.json`. With the reordering described under `seed`, `seed` ran
twice on each (the second run drops a full twin first) and each twin was read back through
wrangler: the same tables, rows per table, schema text and `sqlite_sequence` as its source, and
no foreign-key violation. The same held for a local database built from election-atlas's three
real migrations with a few made-up rows in every table (25 tables), on which
`migrate --env preprod` then rehearsed a fourth, made-up migration and left the local "live"
database as it was. The atlas's real rows were not used. `test/preprod-seed-copy.test.mjs` loads
the same dumps in SQLite with foreign keys enforced, in one transaction and statement by
statement; it shows what SQLite does with the SQL, not what a remote D1 import does.

On 2026-12-29, for contact columns, a fourth local database was built the same way: a `UNIQUE`
address column with the owner's row and three other people's, one stored in mixed case; a
nullable address column that is not unique, keyed by a text id; a trigger on the first table
that stamps the row and writes the old address into another table. Its export is
`test/fixtures/wrangler-d1-contacts.json`. With the same local switch as before (every
`--remote` replaced by `--local`; not part of the tool), `seed` ran on it with the real
wrangler: the owner's rows kept their address as stored, every other row held its own
placeholder, NULL and the empty string stayed, no other column changed, the trigger had not
fired and was there again word for word, an `after-seed.sql` that read the addresses saw only
the owner's and placeholders, and neither scratch directory was left. `migrate --env preprod`
then rehearsed a migration that renames the address column, with the declaration naming the new
column: the seed left it to the migration, and the step after the migration replaced and proved
it. The local "live" database was read back unchanged. So locally wrangler answers several
statements in one `--command` with one result set each, in order, an empty one for
`PRAGMA table_info` of a missing column's table included, and runs a file holding
`DROP TRIGGER`, `UPDATE` and `CREATE TRIGGER … BEGIN … END`. `test/preprod-contacts.test.mjs`
runs the same statements in SQLite.

On 2026-12-29, for the scan of every other column, a fifth local database was built the same
way from the contact lab's two migrations and a third: a table of notes, a table whose
`INTEGER` and `BLOB` columns hold text and a real BLOB, a `STRICT` table with an `ANY` column, a
`WITHOUT ROWID` table, a table with a generated column that joins two halves of an address, and
a view. With the same local switch, `seed` ran on it with the real wrangler 4.152.0. With only
the two contact columns declared it failed and named exactly the five columns that held another
person's address (the note, the text in the `INTEGER` column, the `ANY` column, the
`WITHOUT ROWID` table's column, the generated column), not the BLOB, not the JSON value that
held the owner's address and a placeholder, not the view; the twin was empty afterwards. With
those columns declared it passed, and left neither its table nor its file behind (free text was
then only reported, not yet redacted).
`migrate --env preprod` then rehearsed a migration that makes an FTS5 table from the notes and
fills a new column with addresses: the scan after the migration named `notes_fts_content.c0`
and the new column, and the twin, virtual table included, was emptied. So locally wrangler runs
the scan's file (`CREATE TABLE`, `INSERT … SELECT` with `typeof`, `instr`, `lower`, `replace`,
`trim`, `char`, `max`, `coalesce` and `GLOB`), answers `PRAGMA table_xinfo` with a generated
column in it, and exports and imports a table with a generated column. The same statements ran
on a local SQLite file of election-atlas's schema and pinned data (24 tables, 166 columns,
106,439 rows; the longest statement 7,365 bytes): no finding. Of its candidate names 56 hold an
`@`, all as an alias (`NAME @ ALIAS`), two of them with no space around it; under a first draft
of the patterns those two were findings, which is why the patterns ask for two characters after
the dot. A name published as `FIRST@ALIAS.XY` would be a finding, and the app would then declare
`candidacy.candidate` free text, which turns that name into a placeholder in the twin.
`test/preprod-contacts.test.mjs` runs the same statements in SQLite.

For the redaction of free text, its statements ran in SQLite 3.51 and on the local D1 of the real
wrangler 4.152.0. On 250,000 random values, 50,000 of them JSON documents, the scan found nothing
afterwards, a second run wrote nothing, values the scan had not found were unchanged, the owner's
address was kept and every JSON document was still valid. Without the `"` in the scan's
whole-value rule, 2,907 of the JSON documents were read as one address and replaced whole; with
it, none. 20,000 rows of 124 MB of text, 2,000 of them to change, took 2.6 seconds in SQLite;
5,000 rows of 31 MB took 2 seconds through wrangler locally. <a id="redaction-cost"></a>Those are
many small values. For one value the cost grows with the number of `@` in it times its length: in
local SQLite, 100 KB with about 2,000 `@` took 0.25 seconds, 1 MB with about 10,000 took 12, and
1.8 MB with about 20,000 took 46. The statement is about 5,000 bytes
for each column, and compiles with 20 columns under an expression depth of 100 and 25,000
operations; the tool puts at most eight in one. The same local D1 gave the limit of the scan's
statement: 74 columns ran, 75 and 100 were refused.

**Run for real, with every write refused by a harness.** `bootstrap --env preprod` against
election-atlas's main branch printed only `election-atlas-preprod` and
`election-atlas-docs-preprod` and attempted no write; `bootstrap-site`, `check-env`,
`check-access` (both environments), `status`, `verify-deploy`, `release-gate`, the `rollback`
plan and `verify --env preprod` each ran against the real account and repo and attempted none.
Where a command reads the setup token, the harness handed it the deploy token: the setup token
was not read at any point in these runs.

**Run for real, reported by the operator.** The operator ran these on 2026-12-28 with the tool at
tag `v1` (8d6fc54) and reported the results; whoever wrote these notes did not observe them.

- `bootstrap-site --env preprod --apply`, first run: `POST /access/apps` with the bare-hostname
  destination created `preprod (all apps)`. The setup token did not have "Access: Service
  Tokens · Edit" yet. Listing service tokens with it answered 200 with 0 tokens, so the plan
  showed no `✗`; `POST /access/service_tokens` then answered 403 with
  `errors: [{ code: 1010, error: "auth.forbidden" }]` and no `message`, which the tool printed
  as `1010: undefined`. The sign-in app stayed in place.
- The same command after the permission was added picked up from there:
  `POST /access/service_tokens` with `duration: "forever"`, the keychain write of the token's id
  and secret, `POST /access/policies` with `decision: "non_identity"` and a `service_token` rule,
  and `PUT /access/apps/{id}` adding that policy all succeeded. A re-plan printed every item as
  existing, the token with "it never expires", and "nothing to change".
- `bootstrap --env preprod --apply` for site-themes: `gh` created the `preprod` environment and
  set the two deploy secrets, read back by name.
- The `check-env` and `check-access` actions were used from another repo, site-themes. In its CI
  `check-access` refused a sound gate, because the deploy token's list of service tokens is
  empty; the check now allows for that (`test/check-access.test.mjs`).

**Never run for real, as far as is recorded.** The other writes the pre-prod commands make. The
tests show which calls would be sent and in what order, against stubs; they do not show that the
services accept them.

| call | made by |
|---|---|
| `DELETE /access/service_tokens/{id}`, when the keychain write fails | `bootstrap-site --apply` |
| `POST /d1/database`, `POST /r2/buckets` for a `-preprod` name | `bootstrap --env preprod --apply` |
| `gh` setting the `preprod` environment's variables, and its secrets other than the two deploy secrets | `bootstrap --env preprod --apply` |
| `PUT /workers/scripts/{name}/secrets` | `bootstrap --env preprod --apply` |
| `PUT /workers/scripts/{name}` (the placeholder upload, multipart) and `POST /workers/scripts/{name}/subdomain` | the Workers step of `bootstrap --apply`, with and without `--env preprod` |
| `GET /workers/services/{name}`, `GET /workers/workers/{name}`, `GET /workers/scripts/{name}/subdomain` | the Workers step of both bootstraps, and `check-workers`. By its source, wrangler sends the first two on every deploy, and the subdomain `GET` only as a fallback on a first deploy; this tool has sent none of them |
| `POST /workers/scripts/{name}/deployments` | `rollback --apply` |
| every `wrangler d1` command with `--remote` (export, execute, migrations apply) | `migrate`, `seed` |
| `uses: akshaydev17-portfolio-apps/my-skills-package/actions/<x>@<ref>` from another repo for any action but `check-env` and `check-access` | an app's workflow (this repo's CI runs one by local path) |

**Not verified.**

- Whether a bare-hostname destination covers every path on the live host. The host does not
  exist yet.
- What a setup token without "Access: Service Tokens" permission is answered when the account
  does have a service token; the empty list reported above was read before one existed. If it is
  empty then too, as it is for the deploy token, the plan takes the list at its word: it plans to
  create `preprod-checks` even if it exists, and shows a `✗` on an existing
  `portfolio-app preprod-checks` policy. If Cloudflare refuses the read, the plan shows a `✗`
  naming the permission.
- The raw listed shape of a `forever` token (whether it has an `expires_at`): the re-plan's "it
  never expires" fits either. `check-access` treats `duration: "forever"`, or no `expires_at`,
  as never expiring.
- Whether a version made by setting a secret is also deployed at once. If it is, a Worker
  reads as untagged after a secret is set, until its next tagged deploy.
- `wrangler d1` with `--remote` against a Python Worker's config.
- What `wrangler d1 execute --remote --json` prints when D1 refuses a query. The shape the tool
  reads (a generic `error.text`, D1's reason in `error.notes[].text`) is taken from wrangler
  4.152.0's source and was never produced for real. Only the wording of an error message
  depends on it.
- A `PRAGMA foreign_key_check` answer with a violation in it: D1 enforces foreign keys, and
  the lab would not produce one. The row shape read is the one SQLite documents.
- `seed` against a remote database, at all. Everything above about the copy was seen on local
  databases, where wrangler runs an imported file as one batch. For a remote one it uploads
  the file and D1 ingests it; how D1 then runs it is not documented and was not observed. In
  particular:
  - whether a remote export has the shape of a local one (tables with their rows in creation
    order, then indexes, triggers and views). A different shape is reordered by the same rule;
    a dump that is not SQL in this shape at all fails the check after the import;
  - whether the export's leading `PRAGMA defer_foreign_keys=TRUE` holds for the whole imported
    file. D1's documentation says a PRAGMA applies to the current transaction and tells
    importers to order their tables, and a public report
    ([cloudflare/developer-platform#46](https://github.com/cloudflare/developer-platform/issues/46))
    describes a remote import that failed with it and loaded with `PRAGMA foreign_keys = OFF`.
    The tool does not turn foreign keys off: the documentation contradicts itself on whether
    that is possible. If the PRAGMA does not hold, a database with tables that reference each
    other in a cycle, or a row that references a later row of its own table, fails to import
    with `FOREIGN KEY constraint failed`, and the twin is emptied; election-atlas's `source`
    table references itself (`supersedes`);
  - whether the `PRAGMA defer_foreign_keys = on` that leads the statement dropping the twin's
    tables holds for the drops after it. Without it, only tables in a cycle fail to drop;
  - what wrangler prints when a remote import fails. A reason in another form than the two
    `seed` reads (on the `[ERROR]` line, or under it for a refused API call) is withheld;
  - what wrangler prints when a remote migration fails. The two lines `migrate` reads, the file
    (`Migration <file> failed with the following errors:`) and D1's reason after it, are from
    wrangler 4.152.0's source (`d1/migrations/apply`), never produced against a remote database.
    Anything in another form is withheld, so the risk is a failure with too little said, not one
    with too much;
  - `ANALYZE sqlite_schema` and rows for `sqlite_stat1`, which the export writes for a database
    that was ever analyzed (`PRAGMA optimize` does it): a local import takes them.
- Contact columns against a remote database, at all. What only a real pre-prod seed can show:
  - that a remote D1 runs the rewrite's file as the local one does, triggers dropped and created
    again in it, and that wrangler exits with an error when a statement of it fails. If it did
    not, the proof still decides: it is a query, and the values it returns are compared by the
    tool;
  - that `wrangler d1 execute --remote --json` answers several statements with one result set
    each, in the order asked, with an empty one for `PRAGMA table_xinfo` of a table that does not
    exist. The tool refuses when the number of answers is not the number of questions; an answer
    in another order would show as a declared column reported missing;
  - that GitHub gives the step the `preprod` environment's `PREPROD_OWNER_EMAIL` through the
    action's input, and that `bootstrap --env preprod --apply` sets it: `gh secret set` for this
    name was never run;
  - that an app's declaration names every column that holds an address. The tool was run on no
    app's database; time-track's `users.email` is from its builder's notes. From the version
    with the scan on, a seed checks this itself, as far as the patterns see.
- The scan of every other column against a remote database, at all. What only a real pre-prod
  seed can show:
  - that a remote D1 runs the scan's file as the local one does: that it allows the functions
    the statements use and a `GLOB` against a pattern built with `char()`, and that an
    `INSERT … SELECT` over a whole table goes through the import a file is run by;
  - that the table the file leaves, `_portfolio_app_contact_scan`, is there for the query that
    follows, and is dropped by it. If it were not there, the query fails and the seed with it;
  - what D1 counts for it: the rows read of one scan, and whether the reads of a file run by
    import are counted like a query's. The figure in the text is the number of rows in the
    tables, by Cloudflare's definition of a row read; no run reported it;
  - how long the four wrangler calls of a scan take against a remote database.
- The shape check of a column declared as not an address against a remote database, at all.
  Its statements ran in SQLite (the tests) and, on 2026-12-30, on the local D1 of the real
  wrangler 4.152.0: eight tables of made-up labels, one as declared (a plain label, a NULL, a
  name with an `@` of its own, a host in another script) and seven with one more value each (an
  address, an address where the name stands, one as the URL's user, a label with no `@`, an
  empty string, another scheme, an address in another script). The scan's file ran, and its
  answer was `0` for the first table's column and `1` for each of the others, as in SQLite. So
  locally D1 takes `rtrim` with a set of characters, `substr`, and a `GLOB` against an app's
  pattern inside the scan's `INSERT … SELECT`. That run was of an earlier form of the check: the
  rule on the number of `@` and the present rule on the text before the last one (`length`,
  `replace` and a fixed `GLOB`) came after it and ran in SQLite only. Under them that first
  table's name with an `@` of its own needs a pattern that spells it. Not shown: that a remote D1 does, and nothing
  was run against quiz-app's data, live or copied.
- The redaction of free text against a remote database, at all: that a remote D1 runs a recursive
  query inside an `UPDATE` from a file, what it counts for it, and how long it lets it run. If it
  refuses, the seed fails and the twin is emptied.
- That `seed` and `migrate` print no figure on GitHub's own runner. The tests run both as
  processes of their own, through the actions' shell lines, with the variables a runner sets and
  a stand-in for wrangler that prints figures as wrangler does, and read stdout, stderr, the
  summary file and the step-output file; no run on GitHub was made with this version.
- That a copied value equals the source's. The check counts tables and rows and runs the
  foreign-key check; it compares no value. D1's documentation says an exported number passes
  through JavaScript's 52-bit precision, so an integer beyond it would arrive changed.
- A database with a virtual table (FTS5). D1's documentation says the export refuses it, so
  `seed` would stop at the export, before the twin is touched; this was not tried.
- That each app's own `access_check.py` and `check-access --env production` agree: the three
  rules were written from those scripts' intent and pass on the live layout, but were not
  compared with the scripts case by case.

### A Worker that exists before its first deploy (read 2026-12-29; nothing run)

What the Workers step and `check-workers` rest on. All of it was read; none of it was run
against Cloudflare.

**Observed, by the investigation of the failed deploy** (time-track's first pre-prod deploy):
wrangler created `time-track-backend-preprod`, Cloudflare acknowledged the upload, and half a
second later answered *"This Worker does not exist on your account [code: 10007]"* to
wrangler's next request about it. The step failed after the pre-prod database had been
migrated, and passed on a second run. The investigation named the cause (Cloudflare's reads
lagging behind its own create; a known, intermittent upstream fault that the newest wrangler's
fallback does not fully cover) and recommended the two parts built here.

**Read in wrangler's source, version 4.177.0.**

- Before the upload, `GET /accounts/{id}/workers/services/{name}`: the Worker exists when the
  answer has `default_environment.script`; error 10007 or 10090 means it does not. If that
  script's `last_deployed_from` is `api`, wrangler prints *"You are about to upload a Worker
  that was last updated via the script API"* and asks to confirm.
- The confirmation is answered yes when wrangler is not interactive (as in CI) and `--strict`
  is not given; with `--strict` it logs an error and exits 1.
- After the upload, `GET /accounts/{id}/workers/workers/{name}`, for the workers.dev setting.
  It falls back to `GET …/workers/scripts/{name}/subdomain` on a 10007 only when this deploy
  created the Worker. For a Worker that existed there is no fallback, and nothing retries.
- Then `POST …/workers/scripts/{name}/subdomain` with `{ enabled, previews_enabled }`, after
  every upload.
- A Worker that exists, has no Durable Object migration to apply and is a module Worker is
  deployed by uploading a version (`POST …/scripts/{name}/versions`) and then deploying it;
  otherwise by `PUT …/scripts/{name}`. Either way the upload keeps the Worker's secrets
  (`keep_bindings` of `secret_text` and `secret_key`: "Never delete secret bindings when
  deploying").

**Read in Cloudflare's API reference.**

- The script upload is `PUT /accounts/{id}/workers/scripts/{name}`, `multipart/form-data`,
  with a JSON `metadata` part whose `main_module` names the entry file, and one part per
  module; an ES module part is `application/javascript+module`. `compatibility_date` is
  "highly recommended". The metadata takes `annotations` (`workers/message`, `workers/tag`).
- It documents no create-only form of that upload and no precondition on it: it creates the
  Worker or replaces it.
- The upload and the subdomain write accept a token with *Workers Scripts Write*. The reads of
  `workers/workers/{name}` (the id "can be ID or name") and `…/scripts/{name}/subdomain`, and
  the list of scripts, accept *Workers Scripts Read*.
- `workers/services/{name}` is not in the reference.

**Inferred, not read or run.**

- That the annotations of an upload's metadata end up on the version it creates, which is how
  the placeholder is told from a deployed Worker (`status`, the Workers step and the
  `--public` route step). That a secret change is marked `secret` in `workers/triggered_by` is
  read in wrangler's source, which prints that value as "Secret Change".
  wrangler sends `--tag` and `--message` the same way on a first deploy, and `verify-deploy`
  reads the tag back from the version.
- That every endpoint answers a Worker it does not have with HTTP 404. The tool reads any 404
  from these three as "not found", whatever the error code. If one answered another status,
  the plan would stop with that error, and the guard would fail the step: neither would create
  or pass.
- That the subdomain write without wrangler's `Cloudflare-Workers-Script-Api-Date` header
  takes `previews_enabled`. The tool refuses to go on unless the answer says both are off.

**What stays unproven** is listed under
[Workers exist before their first deploy](#workers-exist-before-their-first-deploy).

### What a read of the store may be (read 2026-12-30)

Read after the fault of 2026-12-29 (`flags release` four seconds after `flags before-notes`, on
the Election Atlas's pre-prod store, through the API from one machine). Quotes are Cloudflare's
words on the day they were read, each checked against its page twice.

**What Cloudflare promises for a read after a write: nothing.** From
[How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/):

- "KV achieves high performance by being eventually-consistent."
- "At the Cloudflare global network location at which changes are made, these changes are
  usually immediately visible. However, this is not guaranteed and therefore it is not advised
  to rely on this behaviour."
- "In other global network locations changes may take up to 60 seconds or more to be visible as
  their cached versions of the data time-out." No upper limit is given.
- "Negative lookups indicating that the key does not exist are also cached, so the same delay
  exists noticing a value is created as when a value is changed."
- "KV is not ideal for applications where you need support for atomic operations or where
  values must be read and written in a single transaction." and "If you need stronger
  consistency guarantees, consider using Durable Objects."

From [Read key-value pairs](https://developers.cloudflare.com/kv/api/read-key-value-pairs/):

- "Every KV read result is cached in the global network location it is accessed from, including
  results for keys that do not exist (negative lookups)." "Caching cannot be turned off." "If
  you omit cacheTtl, results are cached for 60 seconds."
- "get() and getWithMetadata() methods may return stale values." "Safely updating the value
  requires a locking mechanism of some kind."

From [Write key-value pairs](https://developers.cloudflare.com/kv/api/write-key-value-pairs/):
"If concurrent writes are made to the same key, the last write will take precedence." The same
page says "Writes are immediately visible to other requests in the same global network
location", without the caveat of the first page; the tool goes by the first.

**The list.** [List keys](https://developers.cloudflare.com/kv/api/list-keys/), about a
Worker's binding: "Changes may take up to 60 seconds (or the value set with cacheTtl of the
get() or getWithMetadata() method) to be reflected on the application calling the method on the
KV namespace."

**Through the API.** All of the above is written about a Worker's binding. The API reference
pages the tool's three calls are on, for
[a value](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/get/),
[the names](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/keys/methods/list/)
and [the bulk write](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/keys/methods/bulk_update/),
say nothing about caching, staleness or how soon a write shows in a read or a list. The bulk
write "reports the number of successful writes and any keys that failed and should be retried";
the page does not say that the request is taken whole or not at all. So for a read through the
API after a write through the API there is no promise to cite, in either direction.

**What was seen, once.** On 2026-12-29 a read through the API, four seconds after a write
through the API from the same machine, answered with the key as it was before the write: for
`releases`, as missing. `flags notes` straight after showed no entries, and a minute later the
second command's document. That is what a read cached where it was made, a missing key included,
for 60 seconds would give. It is one observation; how a list behaved was not looked at.

**What follows for the tool.**

- A read of a key that is overwritten may be an older value, and nothing in the answer says so.
  Waiting does not prove freshness either: no wait is long enough by the documentation.
- A key that is written once, under a name never read before, has no older value. A read of it
  answers with the one value or with nothing.
- There is no write that is refused when the key changed since it was read, so two writers can
  always both write. That can be found afterwards and not prevented.

So the tool keeps a copy of every version of a document under a name used once, reads the
newest copy by its name, reads every write back before it says done, and refuses when the names
show two writes that did not see each other
([A read of the store can be behind a write](#a-read-of-the-store-can-be-behind-a-write)). The
two other ways that were weighed, and why not:

- *Read back after every write, and wait before every read.* It rests on a wait, and the
  documentation gives none that is enough. A command cut off before it saw its write leaves the
  next one with the key alone, and the first is not there to wait. It stays as the second half
  of what was built, not as the whole.
- *Work the record out from the log entries each time.* The entries are written once, so it is
  sound, and it would make a lost write impossible to keep. But the entries were not written to
  be replayed: what a release, a rollback and a moved version did to the record depends on the
  record they found, every store's log back to `v2.0.0` would have to replay to the record it
  has, and a release record would cost a read of every entry at every command. A copy of the
  whole document, written once with each entry, gives the same thing that the replay would be
  for: a version of the document that cannot be read stale.

### Feature switches (read and probed 2026-12-29)

- **Workers KV through the API** (the API reference, read 2026-12-29). `GET` and `POST
  /accounts/{id}/storage/kv/namespaces` list and create a namespace (`{ id, title }`; `per_page`
  up to 1000; a taken title is a 400). `GET …/namespaces/{ns}/values/{key}` returns the raw
  value, not the usual envelope. `PUT …/namespaces/{ns}/bulk` takes `[{ key, value }]`, up to
  10,000 pairs, and answers `{ successful_key_count, unsuccessful_keys }`; the tool writes a
  flip's log entry, state and notes in one such request and fails when any key is listed as
  unsuccessful. `GET …/namespaces/{ns}/keys?prefix=` lists names, 1000 a page, by cursor. The
  page for the value read does not say what a missing key answers; the tool takes a 404 to mean
  "not stored", which is how the API has answered elsewhere and is not verified against this
  account.
- **The permission's name.** The dashboard's token permission is "Workers KV Storage", with
  Read and Edit; the API reference calls the same thing "Workers KV Storage Write". The tool
  prints `Workers KV Storage: Edit`. The namespace list accepts a token with Read, so the plan
  cannot tell Read from Edit on the deploy token.
- **KV limits that matter here** (the limits page): one write a second to the same key, so two
  flips of one app in one second can collide; a value up to 25 MiB; `cacheTtl` at least 30
  seconds. What status a too-fast write gets is not stated there.
- **Nothing was created or written on the account.** No store exists yet; the supervisor
  creates them with the owner's approval. So every key-value answer in the tests is written
  from the reference, not recorded, and these are unverified against the live API: the 404 for
  a missing key, the shape of the bulk answer, and that the deploy token may write once it has
  the permission.
- **GitHub environments** (`gh api`, read-only, on `election-atlas` and `site-themes`,
  2026-12-29): an environment restricted to `main` reads as `deployment_branch_policy:
  { protected_branches: false, custom_branch_policies: true }`, a `protection_rules` entry of
  type `branch_policy`, and `…/deployment-branch-policies` listing one `{ name: "main", type:
  "branch" }`. The calls that set it (`PUT …/environments/{env}`, `POST
  …/deployment-branch-policies`) are from the REST reference and were not run.
- **The OpenFeature SDK in workerd**: see [The reader](#the-reader-an-openfeature-provider).

## Research notes: the settings backup (read 2026-12-30; nothing run)

From Cloudflare's documentation and public API schema. No call was made on the account.

- A Worker invocation may make 1,000 operations to external services, a bulk Workers KV request
  counting as one (Workers KV limits). The Workers limits page gives Workers Paid 10,000
  subrequests by default and Free 50; the Worker keeps to 1,000, and would fail on Free with
  more than about 50 keys.
- A bucket lock prevents deletion and overwriting for its period and takes precedence over a
  lifecycle rule (R2 bucket locks). Removing a lock rule takes the account-wide bucket
  permission. **Not shown:** that a delete or overwrite through a Worker's binding is refused
  like one through the API.
- Lock ages are `maxAgeSeconds`, lifecycle ages `maxAge`, both in seconds (API schema;
  wrangler's `r2 bucket lifecycle` multiplies days by 86,400).
- The upload, the settings read and the schedules accept `Workers Scripts Write`.
- The Worker's code ran once in `workerd` on the owner's machine (`wrangler@4.152.0 dev
  --test-scheduled`, local key-value and bucket, no account): the scheduled handler wrote a
  complete snapshot. That run is what showed an entry module may export only handlers and
  functions.
- Only a real run shows: that the calls are accepted as sent, that the timer fires, that the
  snapshot is read back, and that the lock refuses a delete.
