// scripts/actions-tag.mjs: the version and tag of the portfolio-app actions.
//
// The first tests give the decision its inputs directly. The rest run the script as the
// release workflow does, in a clone whose "origin" is a bare repository in a temporary
// directory, so a push here reaches nothing but that directory. The repository is built to
// look like this one on the day the fixed tags began: three commits on main, a moving `v1`
// on the second, and package tags that end in a version.
//
// What these do not show: that GitHub resolves `uses: owner/repo/actions/<x>@v2.0.0`, and
// that Dependabot proposes the next version. RELEASING.md says what was read about each.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFixed, planActionsTag } from "../actions-tag.mjs";

const SCRIPT = fileURLToPath(new URL("../actions-tag.mjs", import.meta.url));
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const ENV = { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare origin and a clone of it: main is first <- second <- third, and `side` leaves main at first. */
function repository() {
  const root = mkdtempSync(join(tmpdir(), "actions-tag-"));
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(root, "clone", "--quiet", origin, clone);
  const commit = (name) => {
    writeFileSync(join(clone, "file.txt"), `${name}\n`);
    git(clone, "add", "file.txt");
    git(clone, "commit", "--quiet", "-m", name);
    return git(clone, "rev-parse", "HEAD");
  };
  git(clone, "checkout", "--quiet", "-b", "main");
  const first = commit("first");
  const second = commit("second");
  const third = commit("third");
  git(clone, "checkout", "--quiet", "-b", "side", first);
  const side = commit("side");
  git(clone, "checkout", "--quiet", "main");
  git(clone, "tag", "v1", second);
  git(clone, "tag", "coursework-author@1.0.2", first);
  git(clone, "tag", "@akshaydev17/portfolio-app@9.0.0", first);
  git(clone, "push", "--quiet", "origin", "main", "side", "--tags");
  return { origin, clone, first, second, third, side };
}

/** The script, run in the clone as a workflow step runs it. */
function cut(repo, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo.clone, env: ENV, encoding: "utf8" });
  const fields = Object.fromEntries(result.stdout.split("\n").filter(Boolean).map((line) => line.split("=")));
  return { code: result.status, stderr: result.stderr, ...fields };
}

/** The tags of the bare origin, each with the commit it names. */
function originTags(repo) {
  const out = {};
  for (const name of git(repo.origin, "tag", "--list").split("\n").filter(Boolean)) out[name] = git(repo.origin, "rev-parse", `${name}^{commit}`);
  return out;
}

const linear = { head: "c3", isAncestor: (a, b) => Number(a.slice(1)) <= Number(b.slice(1)), onMain: () => true };
const plan = (over) => planActionsTag({ tags: [], bump: "patch", version: "", commit: "", ...linear, ...over });

test("a fixed tag is v and three numbers; the moving tag and the package tags are not one", () => {
  assert.deepEqual(parseFixed("v2.0.0"), [2, 0, 0]);
  assert.deepEqual(parseFixed("v10.20.30"), [10, 20, 30]);
  for (const other of ["v1", "v2.0", "2.0.0", "v2.0.0-rc.1", "v02.0.0", "coursework-author@1.0.2", "@akshaydev17/portfolio-app@0.1.0", "portfolio-app-actions/v2.0.0"]) {
    assert.equal(parseFixed(other), null, other);
  }
});

test("the next version is counted from the highest fixed tag, by number, and from no other tag", () => {
  const tags = [
    { name: "v1", sha: "c9" },
    { name: "coursework-author@7.0.0", sha: "c1" },
    { name: "@akshaydev17/portfolio-app@9.0.0", sha: "c1" },
    { name: "v1.9.0", sha: "c1" },
    { name: "v1.10.0", sha: "c2" },
  ];
  assert.equal(plan({ tags, bump: "patch" }).tag, "v1.10.1");
  assert.equal(plan({ tags, bump: "minor" }).tag, "v1.11.0");
  assert.deepEqual(plan({ tags, bump: "major" }), { version: "2.0.0", tag: "v2.0.0", sha: "c3", previous: "v1.10.0" });
  assert.throws(() => plan({ tags, bump: "" }), /bump must be patch, minor or major/);
});

test("an explicit version overrides the bump, and must be three plain numbers", () => {
  assert.equal(plan({ tags: [{ name: "v1.0.0", sha: "c1" }], bump: "patch", version: "2.0.0" }).tag, "v2.0.0");
  for (const bad of ["v2.0.0", "2.0", "2.0.0-rc.1", "02.0.0", "2.0.0 "]) {
    assert.throws(() => plan({ version: bad }), /version must be three numbers/, bad);
  }
});

test("the first release names its version: with no fixed tag there is nothing to bump", () => {
  const tags = [{ name: "v1", sha: "c2" }, { name: "coursework-author@1.0.2", sha: "c1" }];
  assert.throws(() => plan({ tags, bump: "major" }), /no vX\.Y\.Z tag exists yet/);
  assert.deepEqual(plan({ tags, version: "2.0.0" }), { version: "2.0.0", tag: "v2.0.0", sha: "c3", previous: "" });
});

test("a tag that exists is refused, whatever commit was asked for", () => {
  const tags = [{ name: "v2.0.0", sha: "c2" }];
  assert.throws(() => plan({ tags, version: "2.0.0" }), /v2\.0\.0 already exists, at c2\. A fixed tag is never moved/);
  assert.throws(() => planActionsTag({ tags, bump: "", version: "2.0.0", commit: "a".repeat(40), head: "c3", isAncestor: () => true, onMain: () => true }), /already exists/);
});

test("a commit is tagged only with a version, by its full sha, and only when it is on main", () => {
  const sha = "a".repeat(40);
  const base = { tags: [], bump: "patch", head: "c3", isAncestor: () => true, onMain: () => true };
  assert.throws(() => planActionsTag({ ...base, version: "", commit: sha }), /only with an explicit version/);
  assert.throws(() => planActionsTag({ ...base, version: "1.0.0", commit: "39c475e" }), /full 40-character sha/);
  assert.throws(() => planActionsTag({ ...base, version: "1.0.0", commit: "main" }), /full 40-character sha/);
  assert.throws(() => planActionsTag({ ...base, version: "1.0.0", commit: sha, onMain: () => false }), /is not a commit of main/);
  assert.equal(planActionsTag({ ...base, version: "1.0.0", commit: sha }).sha, sha);
});

test("versions rise along main: a higher version is not put on an older commit, nor a lower one on a newer", () => {
  const tags = [{ name: "v2.0.0", sha: "c2" }];
  assert.throws(() => plan({ tags, version: "3.0.0", head: "c1" }), /v3\.0\.0 at c1 would come before the lower v2\.0\.0 at c2/);
  assert.throws(() => plan({ tags, version: "1.0.0", head: "c3" }), /v1\.0\.0 at c3 would come after the higher v2\.0\.0 at c2/);
  assert.equal(plan({ tags, version: "1.0.0", head: "c1" }).tag, "v1.0.0");
  assert.equal(plan({ tags, version: "2.0.1", head: "c2" }).tag, "v2.0.1", "two versions may name one commit");
});

test("without --push the script prints its plan and changes nothing", () => {
  const repo = repository();
  const before = originTags(repo);
  const planned = cut(repo, "--bump", "patch", "--version", "2.0.0", "--commit", "");
  assert.equal(planned.code, 0, planned.stderr);
  assert.deepEqual({ version: planned.version, tag: planned.tag, sha: planned.sha }, { version: "2.0.0", tag: "v2.0.0", sha: repo.third });
  assert.deepEqual(originTags(repo), before);
  assert.equal(git(repo.clone, "tag", "--list", "v2.0.0"), "");
});

test("the first release and the back-fill: v2.0.0 on main's head, then v1.0.0 on the commit v1 names", () => {
  const repo = repository();
  const refused = cut(repo, "--bump", "major", "--push");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /no vX\.Y\.Z tag exists yet/);

  const first = cut(repo, "--bump", "patch", "--version", "2.0.0", "--push");
  assert.equal(first.code, 0, first.stderr);
  assert.equal(originTags(repo)["v2.0.0"], repo.third);
  assert.equal(git(repo.origin, "cat-file", "-t", "v2.0.0"), "tag", "an annotated tag");

  const backfill = cut(repo, "--bump", "patch", "--version", "1.0.0", "--commit", repo.second, "--push");
  assert.equal(backfill.code, 0, backfill.stderr);
  const tags = originTags(repo);
  assert.equal(tags["v1.0.0"], repo.second);
  assert.equal(tags["v1"], repo.second, "the moving tag is left where it was");
  assert.equal(tags["v2.0.0"], repo.third);

  assert.equal(cut(repo, "--bump", "patch").tag, "v2.0.1");
  assert.equal(cut(repo, "--bump", "minor").tag, "v2.1.0");
  assert.equal(cut(repo, "--bump", "major").tag, "v3.0.0");
});

test("the back-fill first and the first release second give the same two tags", () => {
  const repo = repository();
  assert.equal(cut(repo, "--version", "1.0.0", "--commit", repo.second, "--push").code, 0);
  const next = cut(repo, "--bump", "major", "--push");
  assert.equal(next.code, 0, next.stderr);
  assert.equal(next.previous, "v1.0.0");
  const tags = originTags(repo);
  assert.deepEqual([tags["v1.0.0"], tags["v2.0.0"]], [repo.second, repo.third]);
});

test("a tag that exists is refused before anything changes, also when only the remote has it", () => {
  const repo = repository();
  assert.equal(cut(repo, "--version", "2.0.0", "--commit", repo.second, "--push").code, 0);
  const before = originTags(repo);

  const again = cut(repo, "--version", "2.0.0", "--push");
  assert.equal(again.code, 1);
  assert.match(again.stderr, /v2\.0\.0 already exists/);

  git(repo.clone, "tag", "-d", "v2.0.0");
  const remoteOnly = cut(repo, "--version", "2.0.0", "--push");
  assert.equal(remoteOnly.code, 1);
  assert.match(remoteOnly.stderr, new RegExp(`v2\\.0\\.0 already exists, at ${repo.second}`));
  assert.equal(git(repo.clone, "tag", "--list", "v2.0.0"), "", "no tag was made in the clone");
  assert.deepEqual(originTags(repo), before);
});

test("a commit off main, a short sha and an out-of-order version are refused by the script too", () => {
  const repo = repository();
  const before = originTags(repo);
  assert.match(cut(repo, "--version", "1.0.0", "--commit", repo.side, "--push").stderr, /is not a commit of main/);
  assert.match(cut(repo, "--version", "1.0.0", "--commit", repo.second.slice(0, 7), "--push").stderr, /full 40-character sha/);
  assert.match(cut(repo, "--bump", "patch", "--commit", repo.second, "--push").stderr, /only with an explicit version/);
  assert.deepEqual(originTags(repo), before);

  assert.equal(cut(repo, "--version", "2.0.0", "--push").code, 0);
  assert.match(cut(repo, "--version", "3.0.0", "--commit", repo.second, "--push").stderr, /would come before the lower v2\.0\.0/);
  assert.deepEqual(Object.keys(originTags(repo)).filter((name) => parseFixed(name)), ["v2.0.0"]);
});
