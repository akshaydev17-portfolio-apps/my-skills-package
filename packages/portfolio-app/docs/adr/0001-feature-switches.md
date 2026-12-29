# 1. Feature switches: a key-value store for each app and environment, read through OpenFeature

Date: 2026-12-29

## Status

Accepted. The owner approved the design and answered its seven calls on 2026-12-29.

This is the first decision record in this package, so there was no earlier format to follow.
It uses the Status, Context, Decision, Consequences form, as the design reports do. The
pre-prod pattern has a draft record of its own that was never added to this repository; this
record does not replace it.

## Context

Every app of the site ships by one pattern: a merge to `main` deploys to pre-prod, and a
release moves one commit that passed there to live, on the owner's word. That leaves three
things the owner asked for without an answer.

- A feature seen on pre-prod and found not good enough must be tuned, or scratched and rebuilt,
  without blocking every other change that is waiting to be released behind it.
- Of two features on pre-prod, one may be wanted in live and the other not. The second may
  depend on the first, or the two may be independent. Either case must be handled.
- What changed must be visible: in the message the owner reads before a release, and on a
  public release-notes page of every app, present and future.

A release moves a whole commit, so the release itself cannot choose between features. A value
in a Worker's config changes only with a deploy. A value in the app's database is rewound by a
restore and copied over by the pre-prod seed. A variable set through Cloudflare makes a new
Worker version without a commit tag, which the release gate then refuses.

## Decision

Trunk-based development with feature switches, built once in this tool.

1. **Where a switch lives.** A Workers KV namespace for each app and environment, named from
   the repo: `<repo>-flags` and `<repo>-flags-preprod`, bound in the app's Workers as `FLAGS`.
   It holds the on and off states, a log of every flip and release, the release record, and the
   release notes.
2. **How it is read.** App code asks through the OpenFeature interface. This package supplies
   the provider behind it, one file with no imports that an app copies. Apps never read the
   store directly, so a managed provider can replace this one without a change to app code.
3. **How it is declared.** One `flags.json` in each app names each switch, a sentence for the
   owner, a sentence for visitors, and what it depends on. A switch is off until turned on in a
   store; the file cannot turn anything on. A retired name is kept and never used again.
4. **Dependencies.** A switch cannot be on unless what it depends on is on. That is held at
   merge (`flags check`), at the flip, and at every read.
5. **Who may turn what.** Pre-prod: freely. Live, on: only with the owner's words, each switch
   named; one sentence may name a release and the switches to turn on with it. Live, off, for
   something broken: at once, with what broke and what showed it, taking dependants with it,
   and reported after. Any other switch-off in live: the owner's words.
6. **Removal.** The tool lists candidates. Every removal of a switch needs the owner's word.
   Nothing is removed automatically, from the code or from a store.
7. **What the owner sees.** `flags report` is the text of the ready-for-release message. Every
   app has a public release-notes page under its own path, holding released features and
   approved one-line notes only; a switch that is off in live, or not yet released, never
   appears there by name or description.
8. **Order.** Into this tool first; election atlas is the first app.

Decided against, and why:

- **A hosted flag service.** No paid service, and no third party in the path of every request.
  OpenFeature keeps that door open.
- **Switches in the Worker config or in a variable.** They change only with a deploy, or break
  the commit tag the release gate reads.
- **Switches in the app's database.** A restore or a seed would change what is switched on.
- **Long-lived feature branches.** They hide work from pre-prod until the end, which is the
  opposite of what the owner asked for.
- **Our own reading interface.** It would tie every app to this tool. It was the fallback only
  if the OpenFeature SDK could not run in a Worker; a local run in workerd showed that it does.

## Consequences

- An app carries two versions of a feature while its switch exists, and both must keep working.
  The candidates list is how that is kept short.
- A flip shows within about a minute, not at once, and for that long a page and its API may
  disagree. Code behind a switch must treat "no such thing" as off.
- Both tokens need `Workers KV Storage: Edit`. The plan names the token that lacks it.
- An app's Worker gains the OpenFeature server SDK: about 22 KiB minified, 5.8 KiB gzipped, and
  the `nodejs_compat` compatibility flag.
- The log records what the operator typed. It cannot prove the owner said it, as a release
  cannot today.
- The store is outside the app's database and outside a Worker version, so a restore or a
  rollback changes no switch. The other side of that: a rollback does not switch off what was
  turned on since the version it returns to, nor withdraw that release's notes. Until `rollback`
  does that itself, they are steps the operator takes (`flags off`, `flags rolled-back`).
  *Built on 2026-12-29: `rollback --env production --broken … --seen …` does both, in one write
  after the Workers go back, and prints the report the owner is owed. A rollback without those
  two flags is unchanged and still leaves the steps to the operator.*
- Not built with this decision, and still wanted by the design: a recorded pre-prod check that
  the release gate and a live turn-on would require; the per-request override hosted checks
  would use for it; the reader for pages and for Python Workers. The README lists them.
  *Built on 2026-12-29: the recorded check (`flags record-check`), and a live turn-on that
  refuses without one for that switch on the commit live runs. It records what pre-prod's own
  stored states were when the checks passed; that the checks passed is the caller's statement.
  Still not built: the release gate's use of the record, the per-request override, the two
  readers.*
- `flags report` sorts a release's merged changes into "behind a switch" and "not behind a
  switch" by a `Flag:` line in each commit message, and counts everything it cannot be sure of
  as not behind one. *Added on 2026-12-29. The design expected the line in the pull request's
  description to reach the squash commit; both existing apps squash with the commits' messages
  instead, so the line is written in a commit message (the README says where).*
- `check-env` now reads the `FLAGS` binding and, when given the repo, the branch restriction of
  the two GitHub environments. That is a change to what a published action refuses.
  *Added on 2026-12-29: the live `bootstrap` sets the restriction of `production` too.*
