# Releasing

One repo, one npm package per skill, independent versions. Nothing publishes on a merge:
a release is a **manual dispatch** of `.github/workflows/release.yml`. The same workflow cuts
the versions of the portfolio-app actions, which are tags and not npm packages
([below](#versions-of-the-portfolio-app-actions)).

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

What the workflow cannot prevent: somebody with push access moving or deleting a tag from their
own machine. A tag ruleset on `v*.*.*` that blocks updates and deletions would; none is set.

A version that turns out wrong is not corrected in place. Fix `main` and cut the next version.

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
```

When a new version is cut here, Dependabot opens a pull request in the app that rewrites its
`uses:` lines to the new version. Merging it deploys to that app's pre-prod like any other
change, and the release to live waits for the owner's word. A major version may refuse or need
more than the last; what an app needs before `v2.0.0` is in packages/portfolio-app/README.md,
"Moving an app from version 1 to version 2".

How Dependabot finds a version of an action that sits in a directory of a repository. This was
**read** in Dependabot's source (`dependabot/dependabot-core`, commit `b6ba589`, 2026-12-29)
and in GitHub's documentation, and the tag rules below were re-run on this repository's tag
names outside Dependabot. **No Dependabot run against this repository has been observed yet**;
the first app's first upgrade pull request is the proof.

- It reads `owner/repo/path@ref` as the dependency `owner/repo` with the ref; the directory
  plays no part in finding versions (`github_actions/lib/dependabot/github_actions/file_parser.rb`).
  So all nine actions are one dependency, and one pull request moves every line together.
- It lists the repository's tags as git advertises them. A plain git tag is enough; no GitHub
  release is needed (`common/lib/dependabot/git_metadata_fetcher.rb`).
- A tag is a candidate only when the text before its version equals that of the pinned ref
  (`matches_existing_prefix?` in `common/lib/dependabot/git_commit_checker.rb`). For a pin of
  `v1.0.0` that text is `v`, so `coursework-author@1.0.2` is never proposed, whatever its
  number. The one tag shape that would leak in is a bare `X.Y.Z`, so this repository never
  creates one.
- It proposes tags with as many numbers as the pin (`select_matching_existing_precision`, same
  file). A pin of `v1.0.0` is offered `v2.0.0`, never the moving `v1` or `v2`. A pin of `v1`
  would be offered only a `v2`, which is one more reason apps pin all three numbers.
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
