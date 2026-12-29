# Releasing

One repo, one npm package per skill, independent versions. Nothing publishes on a merge:
a release is a **manual dispatch** of `.github/workflows/release.yml`. The same workflow cuts
the versions of the portfolio-app actions, which are tags and not npm packages
([below](#versions-of-the-portfolio-app-actions)).

**A release is cut on the owner's word.** No merge, schedule or agent dispatches the workflow
by itself: whoever prepares a change says which bump it needs and why, and the dispatch waits
for the owner to say so for that version. A version cannot be taken back once it is cut
([Version tags cannot be moved or deleted](#version-tags-cannot-be-moved-or-deleted)), which is
why.

## One-time setup — a Trusted Publisher per package

For each package under `packages/`, on npmjs.com ([Trusted Publishing](https://docs.npmjs.com/trusted-publishers)):

| Field | Value |
|---|---|
| Repository | `akshaydev17-portfolio-apps/my-skills-package` |
| Workflow filename | `release.yml` |
| Package | e.g. `coursework-author` |
| Allow npm publish | **check it** |

No long-lived token exists anywhere; the workflow exchanges a short-lived OIDC token.

### First publish of a new package

npm lets a Trusted Publisher be registered only for a package that already exists, so a new
package's first version is published by hand, by the repo owner, from a clean checkout of `main`:

```sh
npm login
cd packages/<skill> && npm publish --access public
```

Then register its Trusted Publisher (above). npm marks a new configuration "not yet validated"
until one publish goes through it, so dispatch a release of the package to validate it. Until the
first publish and the registration are both done, the release workflow cannot publish the package:
its publish step fails with a 404, and nothing is committed or tagged.

The hand publish creates no git tag. The first release through the workflow tags its own version;
to tag the hand-published version as well, dispatch once with `version` set to it.

## Releasing a package

1. Actions → **release** → *Run workflow*.
2. Pick the `package`, and a `bump` (`patch` / `minor` / `major`) — or set an explicit
   `version`, which overrides the bump.
3. The workflow computes the next version from the latest `<package>@<semver>` tag
   (falling back to `package.json`), bumps that package's three manifests **and its pin in
   both marketplace catalogues**, publishes, waits for the registry to confirm the version
   is readable, and only then commits + tags + pushes.

Publishing before tagging is deliberate: a failed publish must not consume a version — and
nothing is committed until the registry answers for the version, so a publish that consumed
a version without shipping it cannot be papered over by a tag. The wait is not paranoia: npm
answers 404 for a version it accepted seconds earlier (*"your package is being processed and
may take a few minutes to become available"*), so the workflow polls for up to 12 minutes.

If a run dies after publishing but before its bookkeeping, re-dispatch with an explicit
`version` equal to the published one: the workflow sees it already on the registry, skips the
publish, and finishes the commit + tag.

## Tag convention

`<package>@<semver>` — e.g. `coursework-author@1.0.0`. Per-package tags keep
`git describe --match "$PKG@*"` unambiguous when several packages carry different versions.

The one other kind of tag is `v<major>.<minor>.<patch>`, a version of the portfolio-app actions
(next section). It holds no `@`, so neither kind is read as the other.

### Version tags cannot be moved or deleted

Since 2026-12-29 a repository ruleset, `lock version tags`, holds every version tag where it
was cut. The owner approved it. It is active, has no bypass list, and applies to:

| pattern | the tags it covers |
|---|---|
| `refs/tags/v*.*.*` | the versions of the portfolio-app actions, `v2.0.0` |
| `refs/tags/*@*` | the package tags, `coursework-author@1.0.2` |
| `refs/tags/@*/*@*` | the package tags of a scoped package, of the form `@akshaydev17/portfolio-app@<semver>` (none exists yet) |

Its two rules are **update** and **deletion**: such a tag cannot be moved to another commit,
by a forced push or otherwise, and cannot be deleted. The ruleset names nobody who may bypass
it, so that holds for the owner and for the workflow's own token too. (Read back from GitHub's
API on 2026-12-29: ruleset id 30781347, target `tag`, enforcement `active`, an empty list of
bypass actors, those three patterns and those two rules. Not tried: an actual move or deletion
of a tag, which would be the test.)

What follows from it:

- **A bad version is fixed by a new version.** There is no correcting a tag in place and no
  withdrawing it: fix `main` and cut the next version. Apps move to it through their own pull
  request, as for any version. An app that must not run the bad version stays on, or goes back
  to, the version before it, in its own `uses:` lines.
- **Creating a tag is not restricted.** The ruleset has no creation rule, so the release
  workflow cuts package tags and `vX.Y.Z` tags exactly as before, with the checks described
  below. Its refusal of a tag that already exists is still what stops a second cut of the same
  version; the ruleset is what stops a move or a deletion from outside the workflow.
- **A tag cut by mistake stays.** A wrong number, or the right number on the wrong commit,
  cannot be undone either. That is one more reason a dispatch waits for the owner's word, and
  a reason to read the version and the commit in the dispatch form twice.
- **The moving `v1` is not covered.** It has one number and no dots, so `v*.*.*` does not match
  it. (This is read from the pattern; nobody tried to move it.) It is not moved again all the
  same; see "Apps pin the exact version".

The ruleset is changed or removed in the repository's settings, which takes admin rights on the
repository, and is the owner's decision.

## Versions of the portfolio-app actions

The directories under `actions/` are GitHub actions that run the `portfolio-app` tool from this
repository's own checkout (packages/portfolio-app/README.md, "Pre-prod"). They are not on npm.
An app repo uses them at one exact version:

```yaml
- uses: akshaydev17-portfolio-apps/my-skills-package/actions/<command>@v2.0.0
```

### The tag

One version of the actions is one **fixed** tag, `v<major>.<minor>.<patch>`: `v2.0.0`. It names
a commit of `main`, the release workflow creates it, and it is never moved or deleted. Nobody
creates one by hand.

- **GitHub accepts it.** In `uses: {owner}/{repo}/{path}@{ref}` the ref is a commit sha, a tag or
  a branch, and the part after the repository is a directory inside it. `v2.0.0` is a plain tag,
  of the same kind as the `v1` the apps have used since pre-prod began.
- **It cannot be taken for a package tag.** A package tag is `<package>@<semver>` and always
  holds an `@`; a fixed tag never does. The package release reads only
  `git describe --match "<package>@*"`, which no `v…` tag matches. The actions' release reads
  only tags that are exactly `v`, three numbers and two dots, which no package tag is, and which
  the moving `v1` is not either.
- **Dependabot sees it.** See "Dependabot" below.

The version of the actions is its own number. It is **not** the `version` in
`packages/portfolio-app/package.json`, which is the version of the npm package and changes only
when that package is published. The two are released separately and neither reads the other.
The actions run the tool's scripts from the tagged commit, so a tag fixes the scripts as well as
the files under `actions/`.

Which number to raise: **major** when an action input is removed or renamed, or a command
refuses or needs something it did not before; **minor** for a new action, input or command;
**patch** for a fix that changes neither.

### Cutting a version

A version is cut when the owner says to cut it, never as a side effect of a merge. The change
that needs one says which bump and why in its own report (a command that now refuses more is a
major, by the rule above), and stops there.

1. Actions → **release** → *Run workflow*, on `main`.
2. `package`: **`portfolio-app-actions`**. `bump`: `patch`, `minor` or `major`. Leave `version`
   and `commit` empty.
3. The workflow counts the next version from the highest existing `vX.Y.Z` tag, checks that the
   head of `main` passed `ci`, creates the tag there and pushes that one tag.

It publishes nothing to npm, changes no file and makes no commit: the `release` job, which
publishes packages, does not run for this choice, and the job that tags has no npm permission.
The package choice `@akshaydev17/portfolio-app` is unchanged and still releases the npm package
alone, once its first publish is done.

`version` sets the version instead of counting it, and `commit` (a full sha, with `version`)
tags a commit of `main` other than its head. The first two releases need them:

| What | `package` | `bump` | `version` | `commit` |
|---|---|---|---|---|
| The first version with feature switches | `portfolio-app-actions` | any (ignored) | `2.0.0` | `ee6cdf33bd0f676dabb7846ee27b8cccedd787f5` |
| The commit the moving `v1` names, as a version an app can pin | `portfolio-app-actions` | any (ignored) | `1.0.0` | `39c475ecc4457c8918d89682534ec841cdb868ed` |

They can be run in either order. While no `vX.Y.Z` tag exists there is nothing to count from,
so a dispatch with a bump alone is refused: the first one names its version.

**Unverified risk for these two.** GitHub can reject a push made with the workflow's own token
when it brings in workflow files the token may not write ("refusing to allow a GitHub App to
create or update workflow without `workflows` permission"). Both commits hold versions of
`ci.yml` and `release.yml` that differ from those on `main`. Whether GitHub applies this to a
tag on a commit it already has is not known; no source was found that says. The same workflow
files are also on the branches `fm/pf-flags-tool` (for `ee6cdf3`) and
`fm/pf-preprod-tool-seedorder` (for `39c475e`), which may satisfy the check, so cut both
versions before deleting those branches. A rejected push creates no tag on GitHub.

The workflow refuses, before it creates anything:

- a tag that already exists, on GitHub or in the job's clone, whatever commit was asked for;
- a `version` that is not three plain numbers (`2.0.0`; not `v2.0.0`, not `2.0.0-rc.1`);
- a `commit` without a `version`, a `commit` that is not a full sha, and a commit that is not on
  `main`;
- a commit whose newest `ci` run for its push to `main` did not end in success, or that has no
  finished run;
- a dispatch from a branch other than `main`.

**Right after a package release, a bump alone is refused.** The head of `main` is then the
`chore(release): …` commit that the `release` job pushed with the workflow's own token, and
GitHub starts no `ci` run for such a push, so running it again does not help. Dispatch with
`version` set to the next version, and `commit` set to the full sha of the last commit of `main`
that passed `ci`.

The step that tags cuts exactly the version and commit those checks passed, without force. If the
same tag appeared in between, from a second dispatch, it is refused and no other version is cut.
`scripts/actions-tag.mjs` holds these rules and `scripts/test/actions-tag.test.mjs` runs them in
CI, against a repository in a temporary directory.

What the workflow cannot prevent by itself, somebody with push access moving or deleting a tag
from their own machine, the ruleset `lock version tags` prevents since 2026-12-29
([above](#version-tags-cannot-be-moved-or-deleted)).

A version that turns out wrong is not corrected in place, and cannot be: fix `main` and cut the
next version.

### Apps pin the exact version

Every `uses:` line of an app names the full version, `@v2.0.0`, and every line of one app names
the same one. No app uses a moving tag. So an app runs new tool code only after a change in its
own repo, which goes through that app's pre-prod and, for live, the owner's release word.

A moving `v<major>` tag may exist for convenience, for a workflow outside the portfolio apps.
The workflow does not create or move one. `v1` exists, at `39c475e`, from the time when the
apps used it; it stays there while any app still names it and is not moved again.

### Dependabot

Each app repo has the `github-actions` updater turned on in `.github/dependabot.yml`:

```yaml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: daily
    cooldown:
      default-days: 3
      exclude:
        - "akshaydev17-portfolio-apps/my-skills-package"
    groups:
      actions:
        patterns:
          - "*"
        exclude-patterns:
          - "akshaydev17-portfolio-apps/my-skills-package*"
```

What that file does:

- **Daily check of every action.** One entry covers the tool's actions and every other action
  the app's workflows use (`actions/checkout` and the like).
- **A 3-day wait, which the tool is excluded from.** Dependabot offers a new version of an
  action only once its tag is 3 days old (the "cooldown"), also when the file has no `cooldown`
  block. `cooldown.exclude` takes the tool out of that wait in each app, so a new version cut
  here is offered by the app's next daily run. Every other action keeps the 3-day wait because
  `default-days: 3` is written out. Do not leave it out: a `cooldown` block without it removes
  the wait for every action. Without the exclusion a new tool version is still offered, by the
  first daily run after its tag is 3 days old.
- **Two kinds of pull request.** Upgrades of every action except the tool's share one grouped
  pull request (the group `actions`). The tool is excluded from the group, so a new tool version
  is a pull request of its own.

The tool's pull request rewrites every `uses:` line of the app that names this repository to
the new version. Merging it deploys to that app's pre-prod like any other
change, and the release to live waits for the owner's word. A major version may refuse or need
more than the last; what an app needs before `v2.0.0` is in packages/portfolio-app/README.md,
"Moving an app from version 1 to version 2", and what each version after it changes is in the
"Moving an app from version …" sections that follow it there.

**What was observed on GitHub.** Two Dependabot runs in `akshaydev17-portfolio-apps/site-themes` on
2026-12-29, both started about 08:45 UTC, 15 minutes after `v2.0.0` was cut (runs 52484426014
and 52484432220). The app pinned `v1.0.0` and its Dependabot file had no `cooldown` key. Both
runs found the new version and set it aside. They logged, for the tool:

```
Available release version/ref is 2.0.0
Days since release : 0 (cooldown days 3)
All versions are in cooldown period, returning current version
Latest version is 1.0.0
No update needed for akshaydev17-portfolio-apps/my-skills-package 1.0.0
```

In the same runs `actions/checkout` and `actions/setup-node`, whose tags were months old, were
each offered 4 to 7. So the runs show: the tool's actions are read as one dependency, a
plain tag with no GitHub release is found, and the 3-day wait applies with no setting. A third
run there at 08:59 UTC (52486592856), after the `groups` block was added, carried the group
`actions` with the tool excluded from it, and logged the same lines for the tool.

A fourth run there at 09:11 UTC (52488442383) had a `cooldown` block with the tool under
`exclude` and no `default-days`. It offered the tool's `1.0.0` to `2.0.0` at once and opened
site-themes' pull request #21, which rewrote all five `uses:` lines for the tool. It also showed
that GitHub had given the job `"default-days":0`: for `actions/checkout` and
`actions/setup-node` it logged `cooldown days 0`. A fifth run at 09:18 UTC (52489581236), after
`default-days: 3` was added, had `"default-days":3` in its job with the tool still under
`exclude`, and logged `cooldown days 3` for those two. The app was already on `v2.0.0` by then.

**What was run locally, not on GitHub.** Dependabot's own updater (the image the runs above
used), given the same site-themes commit and job, in a dry-run that creates nothing:

- with no cooldown setting it gave the same result as the real runs;
- with the tool in the cooldown's `exclude` it offered `1.0.0` to `2.0.0` at once, as one pull
  request that rewrote all five of site-themes' `uses:` lines for the tool, while the other
  actions kept the wait. That held only for the job used in that dry-run, not for the job
  GitHub builds from a file with no `default-days` (the fourth run above);
- with the job GitHub built in that fourth run, `"default-days":0`, an action that is not
  excluded was offered with a tag 0 days old; with `default-days` at 3 it was held back;
- with `default-days` at 3 and the tool in `exclude`, as in the file above, the tool's upgrade
  was still offered at once;
- with no setting and its clock moved 4 days on it offered the upgrade, and at 2 days it did
  not.

**What is still unobserved on GitHub:** a run that offers the tool's upgrade with both the
exclusion and `default-days: 3` in place; a run that holds back another action's new version
under `default-days: 3`; and a run that offers the tool's upgrade after 3 days with no
exclusion. Each was seen only in the local runs above.

How Dependabot finds a version of an action that sits in a directory of a repository. This was
**read** in Dependabot's source (`dependabot/dependabot-core`, commit `b6ba589`, read on
2026-12-29, and commit `1dfbdcc`, the one the runs above used) and in GitHub's documentation
(the Dependabot options reference, for `cooldown` and `groups`), and the tag rules below were
re-run on this repository's tag names outside Dependabot.

- It reads `owner/repo/path@ref` as the dependency `owner/repo` with the ref; the directory
  plays no part in finding versions (`github_actions/lib/dependabot/github_actions/file_parser.rb`).
  So all the actions are one dependency, and one pull request moves every line together.
- It lists the repository's tags as git advertises them. A plain git tag is enough; no GitHub
  release is needed (`common/lib/dependabot/git_metadata_fetcher.rb`).
- A tag is a candidate only when the text before its version equals that of the pinned ref
  (`matches_existing_prefix?` in `common/lib/dependabot/git_commit_checker.rb`). For a pin of
  `v1.0.0` that text is `v`, so `coursework-author@1.0.2` is never proposed, whatever its
  number. The one tag shape that would leak in is a bare `X.Y.Z`, so this repository never
  creates one.
- It proposes tags with as many numbers as the pin (`select_matching_existing_precision`, same
  file). A pin of `v1.0.0` is offered `v2.0.0`, not the moving `v1`. A shorter tag is offered
  in one case only: the app already pins the highest three-number tag, and a shorter tag of a
  higher version exists, such as a moving `v3` with no `v3.0.0` yet (`latest_version_tag` in
  `github_actions/lib/dependabot/github_actions/package/package_details_fetcher.rb`; read, not
  run). That cannot arise while this repository creates no new moving tag. A pin of `v1` would
  be offered only a `v2`, which is one more reason apps pin all three numbers.
- The version it picked is then held back while its tag is in cooldown (`cooldown_filter` in
  `github_actions/lib/dependabot/github_actions/update_checker/latest_version_finder.rb`). A job
  with no cooldown setting gets one of 3 days (`DEFAULT_COOLDOWN_DAYS` in
  `updater/lib/dependabot/job.rb`). The date that counts is the git tag's own: for an annotated
  tag, when the tag was made. A GitHub release's date plays no part. An earlier reading of the
  source missed these two files, and this section then said a new version is offered with no
  wait.
- GitHub's documentation says Dependabot updates actions referenced "using the GitHub repository
  syntax", and that it supports public and private repositories. This repository is public, so
  an app repo needs no extra access for Dependabot to read its tags.

## Adding a skill

1. `packages/<skill>/` with `package.json`, `plugin.json`, `.claude-plugin/plugin.json`,
   `cordis.patch.yml`, `lib/index.js`, `skills/<skill>/SKILL.md`.
2. Add a `plugins[]` entry for it in **both** catalogues — `.claude-plugin/marketplace.json` and
   `.agents/plugins/marketplace.json` — with `source: { source: "npm", package: "<npm name>",
   version: "^<current>" }`. A package that is not listed there cannot be installed on Claude,
   Codex or Antigravity at all, and `scripts/check-marketplace-pins.mjs` fails CI until it is.
3. Add the package's npm name to the `package` options in `.github/workflows/release.yml`. A
   scoped name (`@scope/<skill>`) still lives in `packages/<skill>/`; its tag is
   `@scope/<skill>@<semver>`.
4. Register its trusted publisher (above).

## Plugins under `plugins/`

A plugin under `plugins/` (such as `graph-notes`) has no npm package, tag or release run. Claude
Code installs it from this repo's default branch, by the path its entry in
`.claude-plugin/marketplace.json` names (`"source": "./plugins/<plugin>"`). DeepSeek Harness
installs it from the same branch by git address
(`dsh plugin --profile <profile> add "github:<owner>/<repo>#path:/plugins/<plugin>"`), which
needs the plugin's `package.json`, `cordis.patch.yml` and `lib/index.js`. Merging a change to it
is its release. Bump `version` whenever it changes, to the same number in
`.claude-plugin/plugin.json`, `plugin.json` and `package.json`: copies installed in Claude Code
update only when that version changes, and DSH shows the one in `package.json`. It is not listed
in `.agents/plugins/marketplace.json`. `scripts/check-path-plugins.mjs` checks both catalogues
and that the manifests' names and versions agree, in CI.
