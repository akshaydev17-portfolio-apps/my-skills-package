# 2. The actions are versioned by fixed tags, cut by the release workflow

Date: 2026-12-29

## Status

Accepted. The owner approved it on 2026-12-29 ("yes please"). It replaces the rule that was in
RELEASING.md until then, "The `v1` and `v2` tags: the portfolio-app actions".

## Context

The app repos run this tool through the actions under `actions/`, straight from this
repository: `uses: akshaydev17-portfolio-apps/my-skills-package/actions/<command>@<ref>`. The
ref decides which commit of the tool an app's deploy and release jobs run.

Until this decision the ref was a moving tag, one for each version of the actions' interface.
`v1` was created by hand and moved by hand after each fix, last to `39c475e`. `v2` was to be
created the same way for feature switches ([ADR 0001](0001-feature-switches.md)) and never was.
`election-atlas` and `site-themes` both named `@v1`.

That rule had three faults.

- **A move reached every app at once, with no change in any of them.** The next workflow run of
  each app ran the new code. Nothing in an app's history showed that its deploy steps had
  changed, and an app could not stay on the code it had passed pre-prod with.
- **A release of an app was not a release of one known thing.** The site's rule is that a commit
  goes to live only after that commit passed pre-prod, on the owner's word. With a moving tag
  the same app commit could run different tool code in pre-prod and at the release.
- **It depended on a person tagging by hand**, with a forced push, on the right commit, after
  checking CI by eye. `v2` not existing a day after its pull request merged is that fault
  showing.

## Decision

1. **One version of the actions is one fixed tag, `v<major>.<minor>.<patch>`**, on a commit of
   `main`. It is never moved or deleted.
2. **The release workflow cuts it.** A dispatch of `release.yml` with the choice
   `portfolio-app-actions` and `patch`, `minor` or `major` counts the next version from the
   highest existing fixed tag and tags the head of `main`. It refuses a tag that exists, a
   commit off `main`, and a commit `ci` did not pass. Nobody tags by hand.
   *Made plain on 2026-12-29: the workflow cuts nothing by itself. A version is cut by a
   dispatch, and the dispatch waits for the owner's word for that version (RELEASING.md,
   "Cutting a version").*
3. **Every app pins the exact version** on every `uses:` line. No app uses a moving tag. A
   moving `v<major>` tag may exist for convenience; the workflow neither creates nor moves one.
4. **Dependabot proposes upgrades.** Each app repo turns on the `github-actions` updater. A new
   version here becomes a pull request there, which goes through that app's pre-prod and the
   owner's release word.
   *Corrected on 2026-12-29: Dependabot offers a new version only once its tag is 3 days old,
   unless the app excludes the dependency from that wait. Each app's Dependabot file excludes
   the tool, and groups every other action into one pull request (RELEASING.md, "Dependabot").*
5. **The actions' version is its own number**, separate from the `version` of the npm package
   in `package.json`. Cutting it publishes nothing to npm.
6. **The first versions**: `v2.0.0` is the first with feature switches. `v1.0.0` is the commit
   the moving `v1` named, so that an app on `@v1` has a fixed version to pin before it moves.
   Both are cut by the workflow.

## Options

**The tag's form.**

- **`vX.Y.Z` (chosen).** A plain tag that `uses:` accepts. Dependabot reads a version from it
  and offers only tags that begin the same way, so the package tags never appear as upgrades.
  Its cost: it is one version line for the whole repository, so no second set of actions here
  could have versions of its own in this form.
- **`<name>/vX.Y.Z`, for each action or for the set.** Dependabot supports it and treats each
  prefix as its own line. Rejected because the nine actions are one tool run from one checkout:
  nine lines would let an app mix versions of a tool that is tested as one. One prefix for the
  set would work and buys nothing until a second set exists; a pin would read
  `actions/check-env@portfolio-app-actions/v2.0.0`.
- **`<package>@X.Y.Z`, the form of the npm package tags.** Rejected: Dependabot does not read a
  version from such a ref (its version class refuses it), and it would tie the actions to the
  package's version when the package is not on npm and the actions are not in it.

**Who creates the tag.**

- **The release workflow (chosen).** The checks run every time, and the run is the record.
- **By hand, as before.** Rejected: see the third fault.
- **Automatically on every merge to `main` that touches the tool.** Rejected: the size of the
  version step is a judgement (does a command now refuse more?), and every merge would open a
  pull request in every app.

**Whether the version follows `package.json`.**

- **Its own number (chosen).** The package has never been published; its first publish is a
  separate step that needs the owner. The existing release job publishes before it tags, so a
  shared version would have blocked every release of the actions on npm.
- **One number for both.** Rejected for that reason, and because the two change for different
  causes: the package when its files change for a plugin host, the actions when what a deploy
  job runs changes.

**What an app names.**

- **The exact version (chosen).**
- **A moving `v<major>` tag, moved by the workflow instead of by hand.** This removes the third
  fault and keeps the first two. An upgrade would still reach every app at once, outside every
  app's pre-prod, and a bad one would break the deploy and release jobs of all of them together.
  Rejected.
- **A full commit sha with the version in a comment.** As fixed as a tag can be, and Dependabot
  keeps such pins current. Not chosen: harder to read and to review, and the tags are held
  fixed by the workflow's refusal. It stays open to any app that wants it; nothing here
  prevents it.

## Consequences

- An app gets a fix to the tool only after a pull request in its own repo. A fix that every app
  needs is one pull request for each app, opened by Dependabot and merged one by one.
- Each app repo needs `.github/dependabot.yml`, and somebody to act on its pull requests. An
  app nobody upgrades stays on old tool code; that is visible in its workflows, where before it
  could not happen and could not be seen either.
- A wrong version cannot be corrected in place. The fix is the next version.
- "Fixed" is held by the workflow, which refuses an existing tag and never forces a push. It is
  not held against a person with push access using git directly. A tag ruleset on `v*.*.*`
  that blocks updates and deletions would hold that too; none is set by this decision.
  *Corrected on 2026-12-29: one is set now, with the owner's approval. The repository ruleset
  "lock version tags" blocks every update and deletion of a `vX.Y.Z` tag and of a package tag,
  for everyone. Creating a tag is not restricted, so the workflow cuts versions as before
  (RELEASING.md, "Version tags cannot be moved or deleted").*
- No tag of the bare form `X.Y.Z` may ever be created in this repository: Dependabot would read
  it as a version of the actions.
- How Dependabot reads the tags was read in its source and documentation, not yet seen in a run
  against this repository (RELEASING.md lists what was read). The first upgrade pull request in
  an app is the check.
  *Corrected on 2026-12-29: that reading missed the 3-day wait. Runs in site-themes on that day
  found `v2.0.0` and held it back as too new; RELEASING.md, "Dependabot", says what was observed.
  A later run that day, with the tool excluded from the wait, offered the upgrade and opened the
  first upgrade pull request, site-themes #21.*
- The moving `v1` stays at `39c475e` until no app names it. After that it can be left or
  deleted; it is not moved again.
