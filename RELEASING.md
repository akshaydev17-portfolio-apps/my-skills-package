# Releasing

One repo, one npm package per skill, independent versions. Nothing publishes on a merge:
a release is a **manual dispatch** of `.github/workflows/release.yml`.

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

## The `v1` and `v2` tags: the portfolio-app actions

The directories under `actions/` are GitHub actions that run the `portfolio-app` tool from this
repository's own checkout (packages/portfolio-app/README.md, "Pre-prod"). The app repos use
them as `uses: akshaydev17-portfolio-apps/my-skills-package/actions/<command>@v2`. They are not
published to npm and the release workflow has no part in them.

`v1` and `v2` are a second kind of tag, beside `<package>@<semver>`: one **moving** tag for each
version of the actions' interface. `git describe --match "<package>@*"` does not see it, so it cannot disturb a
release. The repo owner creates and moves the newest one by hand, on a commit of `main` whose CI is green:

```sh
git fetch origin main
git tag -f v2 <commit on main> && git push -f origin v2
```

Create `v2` once, after the pull request that adds feature switches is merged. Move it after any later
merge that changes `actions/` or `packages/portfolio-app/skills/portfolio-app/scripts/`, once
CI on `main` has passed: every app repo that uses it then runs the new code on its next workflow run, so a
bad move reaches all of them at once. Their pre-prod deploys run before any release, which is
where a broken action shows first. A change that removes or renames an action input, or
changes what a command refuses, goes out under a new tag (next, `v3`), with the older ones left
where they are.

**Feature switches go out under `v2`, and `v1` is not moved**: `check-env` now also refuses a repo
whose GitHub environments are open to other branches. An app moves by naming `@v2` in its own
workflows. Before it does, its GitHub environments `preprod` and `production` must both exist and
take jobs from the `main` branch only, and its `check-env` job must have `gh` and a token that may
read them; or its `check-env` step passes `files-only: "true"`. Nothing else in `v2` refuses more
or needs more than `v1`. `flags-check`, and a `FLAGS` binding that passes `check-env`, need `v2`
(packages/portfolio-app/README.md, "Moving an app from `@v1` to `@v2`").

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
