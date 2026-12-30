// `release-gate --version`: the version a release is started with, asked before anything is
// deployed. The gate is run through `main` against the fake account's two stores, whose release
// records are written by the real `flags release` first. Each verdict is then compared with the
// one `flags release --env production` gives for the same commit and version once live runs the
// commit, which is the check a release met only after its deploy, and with the `release gate:` line
// of `flags report`.
//
// Nothing here reaches Cloudflare or GitHub: the stores are the suite's in-memory ones, the
// token is the suite's stand-in, and GitHub's answers are the stubbed `gh api` ones.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { SHA_A, SHA_B, cloneWith, worker, workerVersion } from "./preprod-helpers.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, cli, cloneOf, flagsJson, flagsWorld, isWrite, seedCheck, stored, wranglerText, writeConfig } from "./flags-helpers.mjs";

const SHA_C = "c".repeat(40);
const WORD = "release it as the next version";
const PAGE = "Added a release notes page.";

const run = (world, argv, { clone = cloneOf(), ...opts } = {}) => cli(main, world, [...argv, "--repo", REPO, "--clone", clone, "--config", writeConfig()], opts);
const ok = async (running) => { const r = await running; assert.equal(r.code, 0, r.out); return r; };

/** GitHub's side of the gate for `sha`: on main, and its newest pre-prod deployment succeeded. */
function deployedToPreprod(world, sha) {
  const gh = world.local.github;
  gh.onBranch.push(sha);
  gh.deployments.push({ id: gh.deployments.length + 7, sha, environment: "preprod", created_at: "2026-12-28T10:00:00Z", statuses: ["success", "in_progress"] });
}

/** Puts `environment` on `sha`. */
function runs(world, environment, sha) {
  world.local.commits[sha] ??= flagsJson(DECLARED);
  world.site.workers[environment === "production" ? "demo" : "demo-preprod"] = worker([workerVersion(`v-${sha[0]}-${environment}`, sha)]);
  if (!stored(world, PREPROD_STORE, `checks/${sha}`)) seedCheck(world, sha, Object.keys(DECLARED));
}

const versionFlag = (version) => (version ? ["--version", version] : []);
/** `flags release`, as an operator runs it. */
const record = (world, environment, sha, version, opts) => run(world, ["flags", "release", "--env", environment, "--sha", sha, "--by", "first-mate",
  ...versionFlag(version), ...(environment === "production" ? ["--word", WORD] : []), "--note", PAGE], opts);
const gate = (world, sha, version, opts) => run(world, ["release-gate", "--sha", sha, ...versionFlag(version)], opts);
const kv = (world) => JSON.stringify(world.site.kv.values);

/** An app that records no versions: live runs SHA_A, pre-prod runs SHA_B, which passed its pre-prod deploy. */
function unversioned(options) {
  const world = flagsWorld(options);
  deployedToPreprod(world, SHA_B);
  return world;
}

/** The same app once live has recorded SHA_A as v1.0.0 (pre-prod held it under that first). */
async function versioned() {
  const world = unversioned();
  runs(world, "preprod", SHA_A);
  await ok(record(world, "preprod", SHA_A, "v1.0.0"));
  await ok(record(world, "production", SHA_A, "v1.0.0"));
  runs(world, "preprod", SHA_B);
  return world;
}

const HOLDS_NOT = /✗ pre-prod's release record does not hold b{40} as v1\.0\.0\. Record it on pre-prod first, while pre-prod runs that commit, so that what is released is what was read there: portfolio-app flags release --env preprod --sha b{40} --version v1\.0\.0 --by <name>/;

test("release-gate --version passes when pre-prod's record holds the commit under exactly that version, and writes nothing", async () => {
  const world = unversioned();
  await ok(record(world, "preprod", SHA_B, "v1.0.0"));
  const before = kv(world);
  const r = await ok(gate(world, SHA_B, "v1.0.0"));
  assert.match(r.out, /✓ Worker "demo-preprod" is running b{40}/, "the three rules it had are still asked");
  assert.match(r.out, /✓ pre-prod's release record holds b{40} as v1\.0\.0, and live's holds it so or can take it/);
  assert.match(r.out, /^b{40} may be released to production as v1\.0\.0$/m);
  assert.deepEqual(r.http.calls.filter(isWrite), [], "no request but a read");
  assert.deepEqual(r.proc.calls.filter(({ cmd, args }) => cmd === "gh" && args.includes("-X")), []);
  assert.equal(kv(world), before, "both stores are as they were");
  const read = r.http.calls.filter((c) => c.url.includes("/storage/kv/")).map((c) => `${c.token} ${new URL(c.url).pathname.split("/storage/kv")[1]}`);
  assert.deepEqual([...new Set(read)].sort(), ["deploy /namespaces", `deploy /namespaces/${LIVE_STORE}/keys`, `deploy /namespaces/${LIVE_STORE}/values/releases`, `deploy /namespaces/${PREPROD_STORE}/keys`, `deploy /namespaces/${PREPROD_STORE}/values/releases`],
    "with the deploy token: the list of stores, and for each of the app's two the key `releases` and the names of its copies");
  const listed = r.http.calls.filter((c) => c.url.includes("/keys?")).map((c) => new URL(c.url).searchParams.get("prefix"));
  assert.deepEqual([...new Set(listed)], ["versions/releases/"], "the only names listed are those of the record's copies");
});

test("release-gate refuses a version pre-prod's record holds the commit under another number, and says what to record there first", async () => {
  const world = unversioned();
  await ok(record(world, "preprod", SHA_B, "v1.0.0"));
  const before = kv(world);
  const r = await gate(world, SHA_B, "v1.1.0");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ pre-prod's release record holds b{40} as v1\.0\.0, not v1\.1\.0\. Record it on pre-prod first, .*: portfolio-app flags release --env preprod --sha b{40} --version v1\.1\.0 --by <name>/);
  assert.match(r.out, /^b{40} may NOT be released — refusing$/m);
  assert.doesNotMatch(r.out, /may be released to production/);
  assert.equal(kv(world), before);
});

test("release-gate refuses a version pre-prod's record holds on a different commit, or does not hold at all", async () => {
  const moved = unversioned();
  runs(moved, "preprod", SHA_C);
  await ok(record(moved, "preprod", SHA_C, "v1.0.0"));
  runs(moved, "preprod", SHA_B);
  const r = await gate(moved, SHA_B, "v1.0.0");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, HOLDS_NOT, "v1.0.0 is on pre-prod's record, for another commit");
  assert.equal(stored(moved, PREPROD_STORE, "releases").releases.find((x) => x.version === "v1.0.0").sha, SHA_C);

  const never = unversioned();
  const none = await gate(never, SHA_B, "v1.0.0");
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, HOLDS_NOT, "an app's first version, started before pre-prod recorded it");
});

test("release-gate without a version: passes while live's record holds no version, refuses once it holds one", async () => {
  const plain = unversioned();
  const passed = await ok(gate(plain, SHA_B));
  assert.match(passed.out, /✓ no version was given, and none is needed: live's release record holds no version yet/);
  assert.match(passed.out, /^b{40} may be released to production, without a version$/m);
  assert.deepEqual(passed.http.calls.filter((c) => c.url.includes(PREPROD_STORE)), [], "pre-prod's record is read for a version only");

  const world = await versioned();
  await ok(record(world, "preprod", SHA_B, "v1.1.0"));
  const r = await gate(world, SHA_B);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ live records its releases by version, and b{40} has none: give it one with --version vX\.Y\.Z\. Start the release with the version pre-prod's record holds b{40} under \(flags notes --env preprod shows it\)/);
  assert.match((await ok(gate(world, SHA_B, "v1.1.0"))).out, /may be released to production as v1\.1\.0$/m);
});

test("release-gate refuses a version live's record cannot take, whatever pre-prod holds", async () => {
  const world = await versioned();
  await ok(record(world, "preprod", SHA_B, "v1.1.0"));
  const used = await gate(world, SHA_B, "v1.0.0");
  assert.equal(used.code, 1, used.out);
  assert.match(used.out, /✗ v1\.0\.0 is not higher than v1\.0\.0, the last version recorded in live/);
  // The commit live already recorded keeps its version: released again, it is that version or nothing.
  deployedToPreprod(world, SHA_A);
  runs(world, "preprod", SHA_A);
  const other = await gate(world, SHA_A, "v2.0.0");
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, /✗ a{40} is recorded in live as v1\.0\.0, and a release keeps the version it was recorded with/);
  await ok(record(world, "preprod", SHA_A, "v1.0.0"));
  assert.match((await ok(gate(world, SHA_A))).out, /may be released to production as v1\.0\.0$/m, "with no version given it is the one live holds for it");
});

test("release-gate takes a version of one form only, before anything is read", async () => {
  for (const bad of ["1.0.0", "v1.0", "v1.0.0-rc.1", "v01.0.0", "V1.0.0"]) {
    const r = await gate(unversioned(), SHA_B, bad);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--version must be v and three numbers, as in v1\.0\.0/);
    assert.deepEqual(r.http.calls, [], `${bad}: no request was made`);
  }
});

test("release-gate refuses when a record it needs cannot be read", async () => {
  const world = unversioned();
  await ok(record(world, "preprod", SHA_B, "v1.0.0"));
  world.site.kvReadFails = true;
  for (const version of ["v1.0.0", undefined]) {
    const r = await gate(world, SHA_B, version);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /✗ live's release record could not be read, so whether b{40} may be released (as v1\.0\.0|without a version) is not known/);
  }
});

test("release-gate, an app with no switch store: no version is needed, and a token that may not read stores is no refusal", async () => {
  const clone = () => cloneWith({ "wrangler.jsonc": wranglerText({ live: null, preprod: null }) });
  const world = unversioned({ stores: false });
  assert.match((await ok(gate(world, SHA_B, undefined, { clone: clone() }))).out, /live's release record holds no version yet/, "no store of its name exists");

  world.site.kvDeny = { deploy: "all" };
  const denied = await ok(gate(world, SHA_B, undefined, { clone: clone() }));
  assert.match(denied.out, /✓ no version was given, and none is needed: no Worker config binds FLAGS in live and the deploy token may not read key-value stores/);

  // The same refusal is a refusal as soon as a version is given, or a Worker config binds the store.
  const withVersion = await gate(world, SHA_B, "v1.0.0", { clone: clone() });
  assert.equal(withVersion.code, 1, withVersion.out);
  assert.match(withVersion.out, /✗ live's release record could not be read.*add "Workers KV Storage: Edit"/);
  const bound = unversioned();
  bound.site.kvDeny = { deploy: "all" };
  assert.equal((await gate(bound, SHA_B)).code, 1);
});

// --- the gate and the recording step are one rule ---------------------------------------------

/** Every case above as `[name, world, sha, version]`: what the gate says must be what live's recording says. */
const CASES = [
  ["no versions anywhere, none given", async () => unversioned(), undefined],
  ["a first version pre-prod holds", async () => { const w = unversioned(); await ok(record(w, "preprod", SHA_B, "v1.0.0")); return w; }, "v1.0.0"],
  ["a first version pre-prod holds, none given", async () => { const w = unversioned(); await ok(record(w, "preprod", SHA_B, "v1.0.0")); return w; }, undefined],
  ["another number than pre-prod holds", async () => { const w = unversioned(); await ok(record(w, "preprod", SHA_B, "v1.0.0")); return w; }, "v1.1.0"],
  ["a version pre-prod never recorded", async () => unversioned(), "v1.0.0"],
  ["a version pre-prod holds on another commit", async () => { const w = unversioned(); runs(w, "preprod", SHA_C); await ok(record(w, "preprod", SHA_C, "v1.0.0")); runs(w, "preprod", SHA_B); return w; }, "v1.0.0"],
  ["a versioned app, none given", async () => { const w = await versioned(); await ok(record(w, "preprod", SHA_B, "v1.1.0")); return w; }, undefined],
  ["a versioned app, the next version", async () => { const w = await versioned(); await ok(record(w, "preprod", SHA_B, "v1.1.0")); return w; }, "v1.1.0"],
  ["a versioned app, a version already given", async () => { const w = await versioned(); await ok(record(w, "preprod", SHA_B, "v1.1.0")); return w; }, "v1.0.0"],
  ["a versioned app, pre-prod not recorded", async () => versioned(), "v1.1.0"],
];

test("what release-gate passes is what flags release --env production then records, and what it refuses is refused there for the same reason", async () => {
  const verdicts = [];
  for (const [name, build, version] of CASES) {
    const world = await build();
    const asked = await gate(world, SHA_B, version);
    // The release runs: live is on the commit. Pre-prod and both records are as the gate read them.
    runs(world, "production", SHA_B);
    const recorded = await record(world, "production", SHA_B, version);
    assert.equal(asked.code === 0, recorded.code === 0, `${name}: gate ${asked.code}, recording ${recorded.code}\n${asked.out}\n${recorded.out}`);
    const reasons = (out) => out.split("\n").filter((l) => l.startsWith("✗ ")).map((l) => l.split(". Start the release with")[0]);
    assert.deepEqual(reasons(asked.out), reasons(recorded.out), name);
    verdicts.push(asked.code);
  }
  assert.deepEqual(verdicts, [0, 0, 0, 1, 1, 1, 1, 0, 1, 1], "both verdicts occur, so the comparison is not of refusals alone");
});

// --- flags report asks the same gate ----------------------------------------------------------

const reportGate = async (world, opts) => {
  const r = await ok(run(world, ["flags", "report"], opts));
  assert.deepEqual(r.http.calls.filter(isWrite), [], "the report reads only");
  return r.out.split("\n").find((l) => l.includes("release gate:")).trim();
};

test("flags report: on a versioned app a commit pre-prod has not recorded under a version does not pass, and the line says what to record first", async () => {
  const world = await versioned();
  const line = await reportGate(world);
  assert.match(line, /^release gate: REFUSES \(live records its releases by version, and b{40} has none/);
  assert.match(line, /record the version and its notes on pre-prod first: portfolio-app flags release --env preprod --sha b{40} --version vX\.Y\.Z --by <name> --note "<one line>"\)\. This commit cannot be released yet\.$/);
  assert.equal((await gate(world, SHA_B)).code, 1);

  await ok(record(world, "preprod", SHA_B, "v1.1.0"));
  assert.equal(await reportGate(world), "release gate: passes as v1.1.0");
  await ok(gate(world, SHA_B, "v1.1.0"));
});

test("flags report: an app that records no versions reads as before, and its first version is named once pre-prod holds it", async () => {
  const world = unversioned();
  assert.equal(await reportGate(world), "release gate: passes");
  await ok(record(world, "preprod", SHA_B));
  assert.equal(await reportGate(world), "release gate: passes", "recorded on pre-prod without a version");
  await ok(record(world, "preprod", SHA_B, "v1.0.0"));
  assert.equal(await reportGate(world), "release gate: passes as v1.0.0");
});

test("flags report: before live's first version, a new commit on pre-prod that is not recorded under one is never a bare pass", async () => {
  const world = unversioned();
  runs(world, "preprod", SHA_C);
  await ok(record(world, "preprod", SHA_C, "v1.0.0"));
  runs(world, "preprod", SHA_B);
  const line = await reportGate(world);
  assert.match(line, /^release gate: passes only without a version\. This commit is not recorded under a version on pre-prod yet, and a release under a version will be refused until it is recorded there: portfolio-app flags release --env preprod --sha b{40} --version vX\.Y\.Z --by <name> --note "<one line>"$/);
  await ok(gate(world, SHA_B));
  assert.equal((await gate(world, SHA_B, "v1.0.0")).code, 1, "as the line says");

  await ok(record(world, "preprod", SHA_B, "v1.0.0"));
  assert.equal(await reportGate(world), "release gate: passes as v1.0.0");
  await ok(gate(world, SHA_B, "v1.0.0"));
});

test("flags report: a version live can no longer take refuses there as it does in release-gate", async () => {
  const world = unversioned();
  await ok(record(world, "preprod", SHA_B, "v1.0.0"));
  // Live then records a higher version, for the commit it runs.
  runs(world, "preprod", SHA_A);
  await ok(record(world, "preprod", SHA_A, "v1.1.0"));
  await ok(record(world, "production", SHA_A, "v1.1.0"));
  runs(world, "preprod", SHA_B);
  const asked = await gate(world, SHA_B, "v1.0.0");
  assert.equal(asked.code, 1, asked.out);
  const reason = asked.out.split("\n").find((l) => l.startsWith("✗ ")).slice(2);
  assert.match(reason, /^v1\.0\.0 is not higher than v1\.1\.0/);
  assert.equal(await reportGate(world), `release gate: REFUSES (${reason}). This commit cannot be released yet.`);
});

test("flags report: a release record that cannot be read is a refusal, not a pass", async () => {
  for (const store of [PREPROD_STORE, LIVE_STORE]) {
    const world = unversioned();
    world.site.kv.values[store].releases = JSON.stringify({ releases: "changed by hand" });
    assert.match(await reportGate(world), /^release gate: REFUSES \(.*could not be read.*is not a release record/);
  }
});
