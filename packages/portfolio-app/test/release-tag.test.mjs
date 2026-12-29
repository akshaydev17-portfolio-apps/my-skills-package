// `release-tag`: the tag vX.Y.Z of a release, on the app's repository, at the released commit.
//
// The tool is run through `main` against the fake account (what live runs, the two release
// records), and its git commands for tags go to a real git: a clone whose "origin" is a bare
// repository in a temporary directory, so a push here reaches nothing but that directory. The
// origin refuses every change to a tag that exists and every deletion of one, by an `update`
// hook, as a GitHub ruleset with the rules "update" and "deletion" does; creating a tag is
// allowed. That hook is a stand-in: no test here talks to GitHub.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { worker, workerVersion } from "./preprod-helpers.mjs";
import { createFlagsProvider } from "../skills/portfolio-app/reader/flags-provider.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, cli, flagsJson, flagsWorld, isWrite, stored, wranglerText, writeConfig } from "./flags-helpers.mjs";

const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const ENV = { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const realGit = (args) => {
  const r = spawnSync("git", args, { env: ENV, encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const git = (cwd, ...args) => {
  const r = realGit(["-C", cwd, ...args]);
  assert.equal(r.code, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** The hook that stands in for the ruleset: a tag that exists is neither moved nor deleted. */
const LOCK_TAGS = `#!/bin/sh
case "$1" in refs/tags/*) ;; *) exit 0 ;; esac
[ "$2" = "0000000000000000000000000000000000000000" ] && exit 0
echo "ruleset: $1 cannot be updated or deleted" >&2
exit 1
`;

/** A bare origin and a clone of it holding an app: main is first <- second <- third, and `side` leaves main at first. */
function repository() {
  const root = mkdtempSync(join(tmpdir(), "release-tag-"));
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  writeFileSync(join(origin, "hooks", "update"), LOCK_TAGS);
  chmodSync(join(origin, "hooks", "update"), 0o755);
  git(root, "clone", "--quiet", origin, clone);
  git(clone, "checkout", "--quiet", "-b", "main");
  const commit = (name) => {
    writeFileSync(join(clone, "wrangler.jsonc"), wranglerText());
    writeFileSync(join(clone, "file.txt"), `${name}\n`);
    git(clone, "add", "wrangler.jsonc", "file.txt");
    git(clone, "commit", "--quiet", "-m", name);
    return git(clone, "rev-parse", "HEAD");
  };
  const first = commit("first");
  const second = commit("second");
  const third = commit("third");
  git(clone, "checkout", "--quiet", "-b", "side", first);
  const side = commit("side");
  git(clone, "checkout", "--quiet", "main");
  git(clone, "push", "--quiet", "origin", "main", "side");
  return { origin, clone, first, second, third, side };
}

/** The tags of the bare origin, each with the commit it names. */
function originTags(repo) {
  const out = {};
  for (const name of git(repo.origin, "tag", "--list").split("\n").filter(Boolean)) out[name] = git(repo.origin, "rev-parse", `${name}^{commit}`);
  return out;
}

// The git commands of the tag step go to the real git; everything else stays with the stubs.
const TAG_GIT = ["for-each-ref", "ls-remote", "merge-base", "tag", "push"];
const wrapRun = (run) => (cmd, args, opts) => (cmd === "git" && TAG_GIT.some((word) => args.includes(word)) ? realGit(args) : run(cmd, args, opts));
const tool = (world, repo, argv, opts = {}) => cli(main, world, [...argv, "--repo", REPO, "--clone", repo.clone, "--config", writeConfig()], { wrapRun, ...opts });
const tag = (world, repo, sha, version, extra = ["--apply"]) => tool(world, repo, ["release-tag", "--sha", sha, "--version", version, ...extra], { env: IDENTITY });

/** An app whose live and pre-prod both run `sha`. */
function appOn(sha) {
  const world = flagsWorld();
  runs(world, "production", sha);
  runs(world, "preprod", sha);
  return world;
}
function runs(world, environment, sha) {
  world.local.commits[sha] = flagsJson(DECLARED);
  world.site.workers[environment === "production" ? "demo" : "demo-preprod"] = worker([workerVersion(`v-${sha.slice(0, 7)}-${environment}`, sha)]);
}
const attempt = (world, repo, environment, sha, version, extra = []) =>
  tool(world, repo, ["flags", "release", "--env", environment, "--sha", sha, "--version", version, "--by", "first-mate", ...(environment === "production" ? ["--word", "release it"] : []), ...extra]);
const record = async (...release) => {
  const r = await attempt(...release);
  assert.equal(r.code, 0, r.out);
};

test("release-tag creates the tag at the released commit once pre-prod has recorded the version, and only with --apply", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  await record(world, repo, "preprod", repo.third, "v1.0.0", ["--note", "Added a release notes page."]);
  const stores = JSON.stringify(world.site.kv.values);

  const planned = await tag(world, repo, repo.third, "v1.0.0", []);
  assert.equal(planned.code, 0, planned.out);
  assert.match(planned.out, /plan only; nothing changes without --apply/);
  assert.match(planned.out, new RegExp(`✓ live is running ${repo.third}`));
  assert.match(planned.out, /✓ recorded as v1\.0\.0 in pre-prod, and live's record holds it so or can take it$/m);
  assert.match(planned.out, new RegExp(`\\+ create the tag v1\\.0\\.0 at ${repo.third} and push it to origin`));
  assert.deepEqual(originTags(repo), {});
  assert.equal(git(repo.clone, "tag", "--list"), "", "no tag was made in the clone either");

  const done = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, new RegExp(`created the tag v1\\.0\\.0 at ${repo.third}$`));
  assert.deepEqual(originTags(repo), { "v1.0.0": repo.third });
  assert.equal(git(repo.origin, "cat-file", "-t", "v1.0.0"), "tag", "an annotated tag");
  assert.equal(git(repo.origin, "tag", "--list", "--format=%(contents:subject)", "v1.0.0"), "demo v1.0.0");
  assert.equal(JSON.stringify(world.site.kv.values), stores, "the step reads the stores and writes nothing to them");
  assert.deepEqual(done.http.calls.filter(isWrite), []);

  // Live records it afterwards, under the same version: the tag and both records agree.
  await record(world, repo, "production", repo.third, "v1.0.0", ["--note", "Added a release notes page."]);
  assert.equal(stored(world, LIVE_STORE, "releases").releases[0].version, "v1.0.0");
  const again = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /✓ the tag v1\.0\.0 already names/);
});

/** What a visitor reads on an environment's page: `[heading, notes]` for each block. */
async function page(world, storeId) {
  const provider = createFlagsProvider({ declared: JSON.parse(flagsJson(DECLARED)), memoMs: 0, store: { get: async (key) => stored(world, storeId, key) } });
  return (await provider.releaseNoteBlocks()).map((b) => [b.heading, b.notes]);
}

test("a first version previewed on one commit is released, tagged and recorded on the commit with the fix", async () => {
  const repo = repository();
  const [a, b] = [repo.second, repo.third];
  const world = appOn(repo.first);
  const earlier = ["Every state's bills are listed.", "The map loads faster."];
  const before = async (environment) => {
    const r = await tool(world, repo, ["flags", "before-notes", "--env", environment, ...earlier.flatMap((line) => ["--note", line]), "--by", "first-mate", ...(environment === "production" ? ["--word", "release it"] : [])]);
    assert.equal(r.code, 0, r.out);
  };

  // The preview at A, which the owner reads and wants fixed.
  runs(world, "preprod", a);
  await before("preprod");
  await record(world, repo, "preprod", a, "v1.0.0", ["--note", "Added a page."]);
  assert.deepEqual(await page(world, PREPROD_STORE), [["v1.0.0 · 20 January 2027", ["Added a page."]], ["Before v1.0.0", earlier]]);
  // The fix is B, still v1.0.0.
  runs(world, "preprod", b);
  await record(world, repo, "preprod", b, "v1.0.0", ["--note", "Added a release notes page."]);
  assert.deepEqual(await page(world, PREPROD_STORE), [["v1.0.0 · 20 January 2027", ["Added a release notes page."]], ["Before v1.0.0", earlier]]);

  // A gave the version up: were live to run it, it would get no tag.
  runs(world, "production", a);
  const old = await tag(world, repo, a, "v1.0.0");
  assert.equal(old.code, 1, old.out);
  assert.match(old.out, /✗ pre-prod's release record does not hold/);
  assert.deepEqual(originTags(repo), {});

  // The release of B: the tag, made in the release job, then live's record.
  runs(world, "production", b);
  const done = await tag(world, repo, b, "v1.0.0");
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(originTags(repo), { "v1.0.0": b });
  await before("production");
  await record(world, repo, "production", b, "v1.0.0", ["--note", "Added a release notes page."]);
  assert.deepEqual(await page(world, LIVE_STORE), [["v1.0.0 · 20 January 2027", ["Added a release notes page."]], ["Before v1.0.0", earlier]]);
  assert.equal((await tag(world, repo, b, "v1.0.0")).code, 0);
  assert.deepEqual(originTags(repo), { "v1.0.0": b });
});

test("a version live holds on another commit is not previewed; the commit goes out under a higher one", async () => {
  const repo = repository();
  const [a, b] = [repo.second, repo.third];
  const world = appOn(a);
  await record(world, repo, "preprod", a, "v1.0.0");
  await record(world, repo, "production", a, "v1.0.0");
  runs(world, "preprod", b);
  const before = JSON.stringify(world.site.kv.values);
  const refusal = await attempt(world, repo, "preprod", b, "v1.0.0");
  assert.equal(refusal.code, 1, refusal.out);
  assert.match(refusal.out, /✗ v1\.0\.0 is not higher than v1\.0\.0, the last version recorded in live/);
  assert.equal(JSON.stringify(world.site.kv.values), before);

  await record(world, repo, "preprod", b, "v1.1.0", ["--note", "From B."]);
  runs(world, "production", b);
  assert.equal((await tag(world, repo, b, "v1.0.0")).code, 1);
  const done = await tag(world, repo, b, "v1.1.0");
  assert.equal(done.code, 0, done.out);
  await record(world, repo, "production", b, "v1.1.0", ["--note", "From B."]);
  assert.deepEqual(originTags(repo), { "v1.1.0": b });
  assert.deepEqual(await page(world, LIVE_STORE), [["v1.1.0 · 20 January 2027", ["From B."]]]);
});

for (const number of ["v2.0.0", "v1.0.1"]) {
  test(`a commit previewed as v1.1.0 and released as ${number} is tagged and recorded under ${number} only`, async () => {
    const repo = repository();
    const [a, b] = [repo.second, repo.third];
    const world = appOn(a);
    await record(world, repo, "preprod", a, "v1.0.0");
    await record(world, repo, "production", a, "v1.0.0");
    runs(world, "preprod", b);
    await record(world, repo, "preprod", b, "v1.1.0", ["--note", "From B."]);
    await record(world, repo, "preprod", b, number);
    assert.deepEqual(await page(world, PREPROD_STORE), [[`${number} · 20 January 2027`, ["From B."]]]);

    runs(world, "production", b);
    const old = await tag(world, repo, b, "v1.1.0");
    assert.equal(old.code, 1, old.out);
    assert.match(old.out, /✗ pre-prod's release record holds [0-9a-f]{40} as v\d\.0\.\d, not v1\.1\.0/);
    assert.equal((await attempt(world, repo, "production", b, "v1.1.0")).code, 1);
    assert.deepEqual(originTags(repo), {});
    const done = await tag(world, repo, b, number);
    assert.equal(done.code, 0, done.out);
    await record(world, repo, "production", b, number, ["--note", "From B."]);
    assert.deepEqual(originTags(repo), { [number]: b });
    assert.deepEqual(await page(world, LIVE_STORE), [[`${number} · 20 January 2027`, ["From B."]]]);
  });
}

test("release-tag refuses when either release record cannot be read, and names it", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  await record(world, repo, "preprod", repo.third, "v1.0.0");
  for (const [storeId, where] of [[LIVE_STORE, "live"], [PREPROD_STORE, "pre-prod"]]) {
    const values = world.site.kv.values[storeId];
    const kept = { ...values };
    values.releases = JSON.stringify({ changed: "by hand" });
    const r = await tag(world, repo, repo.third, "v1.0.0");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, new RegExp(`✗ ${where}'s release record could not be read`));
    assert.match(r.out, /no tag was created — refusing/);
    world.site.kv.values[storeId] = kept;
  }
  assert.deepEqual(originTags(repo), {});
});

test("release-tag run again for the same commit leaves the tag as it is and passes", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  await record(world, repo, "preprod", repo.third, "v1.0.0");
  assert.equal((await tag(world, repo, repo.third, "v1.0.0")).code, 0);
  const object = git(repo.origin, "rev-parse", "v1.0.0");
  const again = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, new RegExp(`✓ the tag v1\\.0\\.0 already names ${repo.third}; nothing to create`));
  assert.doesNotMatch(again.out, /created the tag/);
  assert.equal(git(repo.origin, "rev-parse", "v1.0.0"), object, "the same tag object: it was not made again");
});

test("release-tag refuses a version that is not the recorded one, and one pre-prod does not hold", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  const none = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, new RegExp(`✗ pre-prod's release record does not hold ${repo.third} as v1\\.0\\.0\\. Record it on pre-prod first, .*flags release --env preprod --sha ${repo.third} --version v1\\.0\\.0`));
  assert.match(none.out, /no tag was created — refusing/);

  await record(world, repo, "preprod", repo.third, "v1.0.0");
  const other = await tag(world, repo, repo.third, "v1.1.0");
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, new RegExp(`✗ pre-prod's release record holds ${repo.third} as v1\\.0\\.0, not v1\\.1\\.0`));
  assert.deepEqual(originTags(repo), {});
  assert.equal(git(repo.clone, "tag", "--list"), "");

  for (const bad of ["1.0.0", "v1.0", "v1.0.0-rc.1"]) {
    const r = await tag(world, repo, repo.third, bad);
    assert.equal(r.code, 2, bad);
    assert.match(r.out, /--version must be v and three numbers/);
  }
  const missing = await tool(world, repo, ["release-tag", "--sha", repo.third, "--apply"]);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /release-tag needs --version vX\.Y\.Z/);
});

test("release-tag refuses a version live's record could not take, though pre-prod recorded it", async () => {
  const repo = repository();
  const world = appOn(repo.second);
  // Pre-prod previews v1.5.0 on the next commit; live then records v2.0.0 on the one it runs.
  runs(world, "preprod", repo.third);
  runs(world, "preprod", repo.second);
  await record(world, repo, "preprod", repo.second, "v2.0.0");
  runs(world, "preprod", repo.third);
  await record(world, repo, "preprod", repo.third, "v1.5.0");
  runs(world, "production", repo.second);
  await record(world, repo, "production", repo.second, "v2.0.0");
  runs(world, "production", repo.third);
  const r = await tag(world, repo, repo.third, "v1.5.0");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ v1\.5\.0 is not higher than v2\.0\.0, the last version recorded in live/);
  assert.deepEqual(originTags(repo), {});
});

test("release-tag refuses until live runs the commit, and a commit that is not on main", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  await record(world, repo, "preprod", repo.third, "v1.0.0");
  runs(world, "production", repo.second);
  const early = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(early.code, 1, early.out);
  assert.match(early.out, new RegExp(`✗ live is not running ${repo.third}: it is running ${repo.second}\\. A release is tagged after it has finished\\.`));

  const off = appOn(repo.side);
  await record(off, repo, "preprod", repo.side, "v1.0.0");
  const side = await tag(off, repo, repo.side, "v1.0.0");
  assert.equal(side.code, 1, side.out);
  assert.match(side.out, new RegExp(`✗ ${repo.side} is not a commit of main`));
  assert.deepEqual(originTags(repo), {});
});

test("a tag that exists on another commit is refused and stays where it is, also when only the remote has it", async () => {
  const repo = repository();
  const world = appOn(repo.second);
  await record(world, repo, "preprod", repo.second, "v1.0.0");
  assert.equal((await tag(world, repo, repo.second, "v1.0.0")).code, 0);

  // Another app state that would have v1.0.0 on the next commit: its records say so, the tag does not move.
  const later = appOn(repo.third);
  await record(later, repo, "preprod", repo.third, "v1.0.0");
  git(repo.clone, "tag", "-d", "v1.0.0");
  const moved = await tag(later, repo, repo.third, "v1.0.0");
  assert.equal(moved.code, 1, moved.out);
  assert.match(moved.out, new RegExp(`✗ the tag v1\\.0\\.0 already exists, at ${repo.second}\\. A version's tag is never moved or used again`));
  assert.deepEqual(originTags(repo), { "v1.0.0": repo.second });
  assert.equal(git(repo.clone, "tag", "--list"), "", "and none was made in the clone");
});

test("a tag that exists in the clone alone is not pushed and not replaced", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  await record(world, repo, "preprod", repo.third, "v1.0.0");
  git(repo.clone, "tag", "v1.0.0", repo.third);
  const r = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ the tag v1\.0\.0 exists in the clone at .*, and not on origin: this step did not make it and will not push or replace it/);
  assert.deepEqual(originTags(repo), {});
});

test("the origin of these tests refuses a moved and a deleted tag, as the ruleset does, and the step needs neither", async () => {
  const repo = repository();
  const world = appOn(repo.second);
  await record(world, repo, "preprod", repo.second, "v1.0.0");
  assert.equal((await tag(world, repo, repo.second, "v1.0.0")).code, 0, "creating a tag is allowed");
  const force = realGit(["-C", repo.clone, "push", "--force", "origin", `${repo.third}:refs/tags/v1.0.0`]);
  assert.notEqual(force.code, 0);
  assert.match(force.stderr, /cannot be updated or deleted/);
  const remove = realGit(["-C", repo.clone, "push", "origin", ":refs/tags/v1.0.0"]);
  assert.notEqual(remove.code, 0);
  assert.deepEqual(originTags(repo), { "v1.0.0": repo.second });
  // The next release, tagged under the same lock.
  runs(world, "preprod", repo.third);
  runs(world, "production", repo.third);
  await record(world, repo, "preprod", repo.third, "v1.1.0");
  const next = await tag(world, repo, repo.third, "v1.1.0");
  assert.equal(next.code, 0, next.out);
  assert.deepEqual(originTags(repo), { "v1.0.0": repo.second, "v1.1.0": repo.third });
});

test("a push the remote refuses leaves no tag behind in the clone, and the step fails", async () => {
  const repo = repository();
  const world = appOn(repo.third);
  await record(world, repo, "preprod", repo.third, "v1.0.0");
  // The remote takes no tag at all, as when the job's token may not write.
  writeFileSync(join(repo.origin, "hooks", "update"), "#!/bin/sh\necho 'remote: permission denied' >&2\nexit 1\n");
  const r = await tag(world, repo, repo.third, "v1.0.0");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /the push of v1\.0\.0 was refused, and nothing was changed/);
  assert.deepEqual(originTags(repo), {});
  assert.equal(git(repo.clone, "tag", "--list"), "");
});
