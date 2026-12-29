// A release's version, the notes under it, and the lines from before versions: recorded with
// the commands, against the fake account's two stores, and read back three ways: the stored
// document, what `flags notes` prints, and what an app's page gets from the provider.
// Nothing here reaches Cloudflare.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { createFlagsProvider } from "../skills/portfolio-app/reader/flags-provider.mjs";
import { SHA_A, SHA_B, worker, workerVersion } from "./preprod-helpers.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, cli, cloneOf, flagsJson, flagsWorld, logEntries, seedCheck, stored, writeConfig } from "./flags-helpers.mjs";

const SHA_C = "c".repeat(40);
const WORD = "release it as the next version";
const BROKEN = ["--broken", "blank page", "--seen", "smoke.py"];
// Three days, so a version's day is not the day of the lines around it.
const DAY_1 = Date.UTC(2026, 11, 30, 9);
const DAY_2 = Date.UTC(2027, 0, 14, 9);
const DAY_3 = Date.UTC(2027, 1, 2, 9);
const ATTENDANCE = DECLARED["mp-attendance"].release_note;
const SEARCH = DECLARED["bill-search"].release_note;

const run = (world, argv, opts) => cli(main, world, [...argv, "--repo", REPO, "--clone", cloneOf(), "--config", writeConfig()], opts);
const ok = async (running) => { const r = await running; assert.equal(r.code, 0, r.out); return r; };
const refused = async (running, code, message) => { const r = await running; assert.equal(r.code, code, r.out); assert.match(r.out, message); return r; };

/** One environment of `world`: its commands, and its notes as stored, as printed and as an app's page gets them. */
function side(world, environment) {
  const live = environment === "production";
  const store = live ? LIVE_STORE : PREPROD_STORE;
  const word = live ? ["--word", WORD] : [];
  const flags = (command, extra, opts) => run(world, ["flags", command, "--env", environment, "--by", "first-mate", ...extra], opts);
  const provider = () => createFlagsProvider({ declared: JSON.parse(flagsJson(DECLARED)), memoMs: 0, log: { error() {} }, store: { get: async (key) => stored(world, store, key) } });
  return {
    store,
    /** Puts this environment on `sha`, which declares `declared` and passed its checks on pre-prod with every switch on. */
    runs(sha, declared = DECLARED) {
      world.local.commits[sha] = flagsJson(declared);
      world.site.workers[live ? "demo" : "demo-preprod"] = worker([workerVersion(`v-${sha[0]}-${environment}`, sha)]);
      if (!stored(world, PREPROD_STORE, `checks/${sha}`)) seedCheck(world, sha, Object.keys(declared));
    },
    release: (sha, extra = [], opts) => flags("release", ["--sha", sha, ...word, ...extra], opts),
    rolledBack: (sha, extra = live ? BROKEN : [], opts) => flags("rolled-back", ["--to", sha, ...extra], opts),
    before: (lines, extra = word, opts) => flags("before-notes", [...lines.flatMap((line) => ["--note", line]), ...extra], opts),
    withdraw: (note, opts) => flags("withdraw-note", ["--note", note, "--reason", "it was wrong"], opts),
    on: (names, opts) => flags("on", [...names.flatMap((n) => ["--flag", n]), ...word], opts),
    /** `flags notes`: `{ out, notes }`, the notes being the JSON it prints after any line it says first. */
    async notes() {
      const { out } = await ok(run(world, ["flags", "notes", "--env", environment]));
      return { out, notes: JSON.parse(out.slice(out.indexOf("\n{") + 1)) };
    },
    page: () => provider().releaseNotes(),
    blocks: () => provider().releaseNoteBlocks(),
    record: () => stored(world, store, "releases"),
    doc: () => stored(world, store, "release-notes"),
    values: () => JSON.stringify(world.site.kv.values[store]),
  };
}

/** The page's blocks as `[heading, notes]` pairs: what a visitor reads, top to bottom. */
const read = async (env) => (await env.blocks()).map((b) => [b.heading, b.notes]);
/** That the printed notes and the page's are the same, and returns them. */
async function served(env) {
  const { notes } = await env.notes();
  assert.deepEqual(await env.page(), notes, "flags notes prints what the page gets");
  return notes;
}

// --- 1. the version on a release -------------------------------------------------------------

test("flags release --version records the version on the release, and its notes are served under it with the version's day", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  const done = await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "Added a release notes page.", "--note", "Faster first load."], { now: DAY_1 }));
  assert.match(done.out, /^ {2}version: v1\.0\.0$/m);
  assert.match(done.out, /the release of a{40} to live is recorded as v1\.0\.0$/);

  const [release] = live.record().releases;
  assert.deepEqual({ sha: release.sha, version: release.version, version_at: release.version_at }, { sha: SHA_A, version: "v1.0.0", version_at: "2026-12-30T09:00:00Z" });
  const [entry] = logEntries(world, LIVE_STORE);
  assert.deepEqual({ kind: entry.kind, version: entry.version, released: entry.released, release_version: entry.release_version, word: entry.word },
    { kind: "release", version: 1, released: SHA_A, release_version: "v1.0.0", word: WORD });
  assert.match((await ok(run(world, ["flags", "log", "--env", "production"]))).out, /released a{40} \(v1\.0\.0\)/);

  assert.deepEqual(await served(live), { entries: [
    { version: "v1.0.0", date: "2026-12-30", note: "Added a release notes page." },
    { version: "v1.0.0", date: "2026-12-30", note: "Faster first load." },
  ], updated: "2026-12-30T09:00:00Z" });
  assert.deepEqual(await live.blocks(), [
    { kind: "version", heading: "v1.0.0 · 30 December 2026", version: "v1.0.0", date: "2026-12-30", notes: ["Added a release notes page.", "Faster first load."] },
  ]);
});

test("a version that is not v and three plain numbers is refused before anything is read or written", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  for (const bad of ["1.0.0", "v1.0", "v1", "v1.0.0-rc.1", "v1.0.0+build", "v01.0.0", "V1.0.0", "v1.0.0 ", "v1.0.x", "version 1", ""]) {
    const r = await refused(live.release(SHA_A, ["--version", bad, "--note", "A line."]), 2, /--version must be v and three numbers, as in v1\.0\.0/);
    assert.deepEqual(r.http.calls, [], `${JSON.stringify(bad)}: no request was made`);
  }
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {});
});

test("a version is higher than every version the environment has recorded, and a release keeps the one it was recorded with", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.9.0", "--note", "From A."], { now: DAY_1 }));
  live.runs(SHA_B);
  const before = live.values();
  for (const notHigher of ["v1.9.0", "v1.8.5", "v0.99.0", "v1.8.10"]) {
    await refused(live.release(SHA_B, ["--version", notHigher, "--note", "From B."]), 1, new RegExp(`✗ ${notHigher.replaceAll(".", "\\.")} is not higher than v1\\.9\\.0, the last version recorded in live`));
  }
  assert.equal(live.values(), before, "a refusal writes nothing");
  // Compared as numbers: 10 is above 9.
  await ok(live.release(SHA_B, ["--version", "v1.10.0", "--note", "From B."], { now: DAY_2 }));
  assert.deepEqual(await read(live), [["v1.10.0 · 14 January 2027", ["From B."]], ["v1.9.0 · 30 December 2026", ["From A."]]]);

  // The same commit again: its own version or none, never another; a new note joins its block.
  const written = live.values();
  await refused(live.release(SHA_B, ["--version", "v2.0.0", "--note", "More from B."]), 1, /✗ b{40} is recorded in live as v1\.10\.0, and a release keeps the version it was recorded with/);
  assert.equal(live.values(), written);
  const again = await ok(live.release(SHA_B, ["--version", "v1.10.0", "--note", "More from B."], { now: DAY_3 }));
  assert.match(again.out, /version: v1\.10\.0 \(as it was recorded\)/);
  await ok(live.release(SHA_B, ["--note", "Still more from B."], { now: DAY_3 + 60_000 }));
  assert.deepEqual(await read(live), [["v1.10.0 · 14 January 2027", ["Still more from B.", "More from B.", "From B."]], ["v1.9.0 · 30 December 2026", ["From A."]]], "inside a block the newest line is first");
  assert.equal(live.record().releases[1].version_at, "2027-01-14T09:00:00Z", "the version's day is the day it was first recorded");
});

test("once an environment has a version, every release needs one, with notes or without; before any version nothing changes", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  // Before any version: a note with no version, as always.
  await ok(live.release(SHA_A, ["--note", "An old line."], { now: DAY_1 }));
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.0.0", "--note", "From B."], { now: DAY_2 }));
  live.runs(SHA_C);
  const before = live.values();
  for (const extra of [["--note", "From C."], [], ["--flag", "bill-search"]]) {
    await refused(live.release(SHA_C, extra), 1, /✗ live has recorded its releases by version since v1\.0\.0, so a release needs one: --version vX\.Y\.Z, higher than v1\.0\.0/);
  }
  assert.equal(live.values(), before);
  // A feature that goes on with the release is under the release's version.
  await ok(live.release(SHA_C, ["--version", "v1.1.0", "--flag", "bill-search"], { now: DAY_3 }));
  assert.deepEqual(await read(live), [["v1.1.0 · 2 February 2027", [SEARCH]], ["v1.0.0 · 14 January 2027", ["From B."]], ["Before v1.0.0", ["An old line."]]]);
  // It has its version now, so recording it again needs none.
  await ok(live.release(SHA_C, ["--note", "From C."], { now: DAY_3 + 60_000 }));
  assert.deepEqual((await read(live))[0], ["v1.1.0 · 2 February 2027", ["From C.", SEARCH]]);
});

test("pre-prod records a version before live does, each store keeps its own, and one commit is one version in both", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  const live = side(world, "production");
  // Pre-prod runs B, not yet released: its version and notes are recorded there with no owner's word.
  await ok(preprod.release(SHA_B, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_1 }));
  assert.deepEqual(await read(preprod), [["v1.0.0 · 30 December 2026", ["Added a release notes page."]]]);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {}, "nothing of it is in live's store");
  assert.deepEqual(await live.blocks(), []);

  // The release: live runs B. It is recorded under the same version, on the owner's word.
  live.runs(SHA_B);
  const other = live.values();
  await refused(live.release(SHA_B, ["--version", "v1.1.0", "--note", "Added a release notes page."]), 1, /✗ pre-prod recorded b{40} as v1\.0\.0: one commit is one version, in both places/);
  assert.equal(live.values(), other);
  await ok(live.release(SHA_B, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_2 }));
  assert.deepEqual(await read(live), [["v1.0.0 · 14 January 2027", ["Added a release notes page."]]]);
  assert.deepEqual(await read(preprod), [["v1.0.0 · 30 December 2026", ["Added a release notes page."]]], "each shows the day it recorded the version itself");

  // And the other way round: pre-prod cannot call live's v1.0.0 commit anything else.
  preprod.runs(SHA_C);
  live.runs(SHA_C);
  await ok(live.release(SHA_C, ["--version", "v1.1.0", "--note", "From C."], { now: DAY_3 }));
  await refused(preprod.release(SHA_C, ["--version", "v1.2.0", "--note", "From C."]), 1, /✗ live recorded c{40} as v1\.1\.0: one commit is one version/);
});

test("a record of the other environment that cannot be read stops no release, and the command says it was not compared", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  // Pre-prod's record is not a release record: something else wrote the key.
  world.site.kv.values[PREPROD_STORE].releases = JSON.stringify({ changed: "by hand" });
  const done = await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "From A."]));
  assert.match(done.out, /! pre-prod's release record could not be read \(the store's "releases" is not a release record; it was changed outside this tool\), so v1\.0\.0 was not compared/);
  assert.equal(live.record().releases[0].version, "v1.0.0");
});

// --- rollback and withdrawn notes ------------------------------------------------------------

test("a rollback takes no version, withdraws the later version's block, and that version stays taken", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "From A."], { now: DAY_1 }));
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));

  live.runs(SHA_A);
  const r = await refused(live.rolledBack(SHA_A, [...BROKEN, "--version", "v1.0.0"]), 2, /flags rolled-back takes no --version: a rollback releases nothing new, and the release it returns to keeps the version it was recorded with/);
  assert.deepEqual(r.http.calls, []);
  const back = await ok(live.rolledBack(SHA_A, BROKEN, { now: DAY_3 }));
  assert.match(back.out, /no longer served: From B\./);
  assert.match(back.out, /the rollback of live to a{40} is recorded, which is v1\.0\.0$/);
  assert.equal(logEntries(world, LIVE_STORE).at(-1).release_version, "v1.0.0");
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", ["From A."]]], "v1.1.0 has no line left, so it has no block");
  assert.deepEqual(live.record().releases.map((x) => x.version), ["v1.0.0", "v1.1.0"], "the record keeps the version of the release that went away");

  // The fix is a new commit and a new version: v1.1.0 is taken, though it is not live.
  live.runs(SHA_C);
  const before = live.values();
  await refused(live.release(SHA_C, ["--version", "v1.1.0", "--note", "From C."]), 1, /✗ v1\.1\.0 is not higher than v1\.1\.0, the last version recorded in live/);
  await refused(live.release(SHA_C, ["--version", "v1.0.1", "--note", "From C."]), 1, /✗ v1\.0\.1 is not higher than v1\.1\.0/);
  assert.equal(live.values(), before);
  await ok(live.release(SHA_C, ["--version", "v1.1.1", "--note", "From C."], { now: DAY_3 + 60_000 }));
  assert.deepEqual(await read(live), [["v1.1.1 · 2 February 2027", ["From C."]], ["v1.0.0 · 30 December 2026", ["From A."]]]);
});

test("a release recorded as live again after a rollback is its own version again, with its own notes", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "From A."], { now: DAY_1 }));
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  live.runs(SHA_A);
  await ok(live.rolledBack(SHA_A, BROKEN, { now: DAY_3 }));
  live.runs(SHA_B);
  const again = await ok(live.release(SHA_B, [], { now: DAY_3 + 60_000 }));
  assert.match(again.out, /served again: From B\./);
  assert.match(again.out, /is recorded as v1\.1\.0$/);
  assert.deepEqual(await read(live), [["v1.1.0 · 14 January 2027", ["From B."]], ["v1.0.0 · 30 December 2026", ["From A."]]]);
});

test("rollback --broken treats versions as flags rolled-back does: the later version's notes go, the record keeps its version", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "From A."], { now: DAY_1 }));
  // B is live with two versions deployed, so the Worker can be rolled back to A.
  world.local.commits[SHA_B] = flagsJson(DECLARED);
  world.site.workers.demo = worker([workerVersion("v-b", SHA_B), workerVersion("v-a", SHA_A)]);
  await ok(live.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  const versioned = await refused(run(world, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--version", "v1.0.0", "--apply"]), 2, /rollback takes no --version: a rollback releases nothing new/);
  assert.deepEqual(versioned.http.calls, []);
  const rolled = await run(world, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--apply"], { now: DAY_3 });
  assert.equal(rolled.code, 0, rolled.out);
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", ["From A."]]]);
  assert.deepEqual(live.record().releases.map((x) => x.version), ["v1.0.0", "v1.1.0"]);
  assert.equal(logEntries(world, LIVE_STORE).at(-1).release_version, "v1.0.0");
});

test("withdraw-note takes a line out of its version's block, a block with no line left is not shown, and the version is not given again", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "From A.", "--note", "A wrong line."], { now: DAY_1 }));
  await ok(live.withdraw("A wrong line."));
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", ["From A."]]]);
  await ok(live.withdraw("From A."));
  assert.deepEqual(await live.blocks(), []);
  assert.equal(live.record().releases[0].version, "v1.0.0");
  live.runs(SHA_B);
  await refused(live.release(SHA_B, ["--version", "v1.0.0", "--note", "From B."]), 1, /v1\.0\.0 is not higher than v1\.0\.0/);
  // The replacement is a new note on the release that is live: it is under the same version.
  live.runs(SHA_A);
  world.site.workers.demo = worker([workerVersion("v-a", SHA_A)]);
  await ok(live.release(SHA_A, ["--note", "From A, put right."], { now: DAY_2 }));
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", ["From A, put right."]]]);
});

// --- 3. the block from before versions -------------------------------------------------------

const EARLIER = ["Every state's bills are listed.", "MP pages open for every seat.", "The map loads faster."];

test("lines from before versions are not shown until a first version is recorded, then last, under a heading worked out from it", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  const recorded = await ok(live.before(EARLIER, undefined, { now: DAY_1 }));
  assert.match(recorded.out, /not shown yet: live has recorded no version, so there is no true heading for them/);
  const [entry] = logEntries(world, LIVE_STORE);
  assert.deepEqual({ kind: entry.kind, before: entry.before, word: entry.word, by: entry.by }, { kind: "before-notes", before: EARLIER, word: WORD, by: "first-mate" });

  // Recorded, and nowhere a visitor can read them: not in the stored document, not in what is served.
  assert.deepEqual(live.record().before.map((n) => n.note), EARLIER);
  assert.equal("before" in live.doc(), false);
  for (const line of EARLIER) assert.ok(!JSON.stringify(live.doc()).includes(line), "the public document does not hold it");
  assert.deepEqual(await live.page(), { entries: [], updated: "2026-12-30T09:00:00Z" });
  assert.deepEqual(await live.blocks(), []);
  // The operator is told, and can list them.
  const listed = await live.notes();
  assert.deepEqual(listed.notes, { entries: [], updated: "2026-12-30T09:00:00Z" });
  assert.match(listed.out, /! not shown: the lines from before versions\. live has recorded no version to head them with/);
  for (const line of EARLIER) assert.ok(listed.out.includes(`!   ${line}`));
  assert.match((await ok(run(world, ["flags", "log", "--env", "production"]))).out, /before-notes {2}by first-mate\n\s+from before the first version: Every state's bills are listed\./);

  // The first version: its own block first, the lines from before it last.
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_2 }));
  assert.deepEqual(await served(live), {
    entries: [{ version: "v1.0.0", date: "2027-01-14", note: "Added a release notes page." }],
    before: { version: "v1.0.0", notes: EARLIER },
    updated: "2027-01-14T09:00:00Z",
  });
  assert.deepEqual(await live.blocks(), [
    { kind: "version", heading: "v1.0.0 · 14 January 2027", version: "v1.0.0", date: "2027-01-14", notes: ["Added a release notes page."] },
    { kind: "before", heading: "Before v1.0.0", version: "v1.0.0", date: null, notes: EARLIER },
  ]);
  assert.doesNotMatch((await live.notes()).out, /not shown/);

  // A later version does not rename the block: it is headed by the first version ever recorded.
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v2.0.0", "--note", "From B."], { now: DAY_3 }));
  assert.deepEqual((await read(live)).map(([heading]) => heading), ["v2.0.0 · 2 February 2027", "v1.0.0 · 14 January 2027", "Before v1.0.0"]);
  // Nor does a rollback to it.
  live.runs(SHA_A);
  await ok(live.rolledBack(SHA_A, BROKEN, { now: DAY_3 + 60_000 }));
  assert.deepEqual((await read(live)).at(-1), ["Before v1.0.0", EARLIER]);
});

test("flags notes prints what the page serves also when the release record cannot be read, and says what it could not tell", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_1 }));
  const before = await live.page();
  world.site.kv.values[LIVE_STORE].releases = JSON.stringify({ changed: "by hand" });
  const { out, notes } = await live.notes();
  assert.match(out, /^! the release record could not be read \(.*\), so whether lines from before versions are waiting is not known$/m);
  assert.deepEqual(notes, before);
});

test("the first version may come first: lines recorded after it are shown at once, in the order given, and a line is recorded once", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.2.0", "--note", "Added a release notes page."], { now: DAY_1 }));
  const first = await ok(live.before(EARLIER.slice(0, 2), undefined, { now: DAY_2 }));
  assert.match(first.out, /live's release-notes page shows them last, under "Before v1\.2\.0"/);
  assert.deepEqual((await read(live)).at(-1), ["Before v1.2.0", EARLIER.slice(0, 2)]);

  const more = await ok(live.before([EARLIER[1], EARLIER[2]], undefined, { now: DAY_3 }));
  assert.match(more.out, /= already recorded: MP pages open for every seat\./);
  assert.match(more.out, /\+ The map loads faster\./);
  assert.deepEqual((await read(live)).at(-1), ["Before v1.2.0", EARLIER], "a later line goes after the ones already there");
  assert.deepEqual(logEntries(world, LIVE_STORE).at(-1).before, [EARLIER[2]]);

  const written = live.values();
  const nothing = await ok(live.before([EARLIER[0]]));
  assert.match(nothing.out, /nothing to record; nothing was written/);
  assert.equal(live.values(), written);
});

test("lines from before versions need the owner's word on live and none on pre-prod, and are plain single lines that belong to no release", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  const preprod = side(world, "preprod");
  const none = await refused(live.before(EARLIER, []), 2, /a line on live's release-notes page needs the owner's words for it: --word/);
  assert.deepEqual(none.http.calls, []);
  await refused(live.before(EARLIER, BROKEN), 2, /--broken and --seen are for switching off something broken/);
  await refused(live.before([]), 2, /flags before-notes needs --note "<one line>"/);
  await refused(live.before(["Two\nlines."]), 2, /--note "Two\nlines\." must be one line/);
  await refused(live.before(["<b>markup</b>"]), 2, /must be plain words, without < or >/);
  for (const [flag, value] of [["--sha", SHA_A], ["--version", "v1.0.0"], ["--to", SHA_A], ["--flag", "bill-search"]]) {
    await refused(live.before(EARLIER, ["--word", WORD, flag, value]), 2, new RegExp(`flags before-notes takes no ${flag}: these lines belong to no release`));
  }
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {});

  // Pre-prod: no word, and it does not have to run any particular commit.
  await ok(preprod.before(EARLIER, []));
  await ok(preprod.release(SHA_B, ["--version", "v1.0.0", "--note", "Added a release notes page."]));
  assert.deepEqual((await read(preprod)).at(-1), ["Before v1.0.0", EARLIER]);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {}, "pre-prod's lines are pre-prod's: live's store holds none of them");
  assert.deepEqual(await live.blocks(), []);
});

test("a line from before versions is withdrawn like any other note, and the block goes with its last line", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_1 }));
  await ok(live.before(EARLIER));
  const gone = await ok(live.withdraw(EARLIER[1]));
  assert.match(gone.out, /no longer served: MP pages open for every seat\./);
  assert.deepEqual((await read(live)).at(-1), ["Before v1.0.0", [EARLIER[0], EARLIER[2]]]);
  const kept = live.record().before.find((n) => n.note === EARLIER[1]);
  assert.deepEqual({ why: kept.withdrawn.why, with: kept.withdrawn.with }, { why: "it was wrong", with: "note" });
  await refused(live.withdraw(EARLIER[1]), 1, /nor is it one of its lines from before versions, or it was withdrawn already/);
  // Corrected, it is recorded again and goes to the end.
  await ok(live.before(["MP pages open for every seat, by name."]));
  await ok(live.withdraw(EARLIER[0]));
  await ok(live.withdraw(EARLIER[2]));
  assert.deepEqual((await read(live)).at(-1), ["Before v1.0.0", ["MP pages open for every seat, by name."]]);
  await ok(live.withdraw("MP pages open for every seat, by name."));
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", ["Added a release notes page."]]]);
  assert.deepEqual(live.doc().before, { version: "v1.0.0", notes: [] });
});

// --- 5. a store from before versions ---------------------------------------------------------

/** Live's store as the tool wrote it before releases had versions: two releases with dated notes, and a feature's line. */
function oldStore(world) {
  const record = { version: 1, live: SHA_A, releases: [
    { sha: "9".repeat(40), at: "2026-12-10T08:00:00Z", notes: [{ note: "Every state's bills are listed.", at: "2026-12-10T08:00:00Z", withdrawn: null }] },
    { sha: SHA_A, at: "2026-12-20T08:00:00Z", notes: [
      { note: "MP pages open for every seat.", at: "2026-12-20T08:00:00Z", withdrawn: null },
      { note: "A line taken back.", at: "2026-12-20T08:00:00Z", withdrawn: { at: "2026-12-21T08:00:00Z", why: "wrong", entry: "x", with: "note" } },
    ] },
  ] };
  const notes = { version: 1, updated: "2026-12-22T08:00:00Z", entries: [
    { date: "2026-12-22", kind: "feature", flag: "bill-search", note: SEARCH },
    { date: "2026-12-20", kind: "change", note: "MP pages open for every seat.", commit: SHA_A },
    { date: "2026-12-10", kind: "change", note: "Every state's bills are listed.", commit: "9".repeat(40) },
  ] };
  const state = { version: 1, flags: { "bill-search": { on: true, since: "2026-12-22T08:00:00Z", entry: "seeded" } }, updated: "2026-12-22T08:00:00Z" };
  Object.assign(world.site.kv.values[LIVE_STORE], { releases: JSON.stringify(record), "release-notes": JSON.stringify(notes), state: JSON.stringify(state) });
  return { record, notes };
}

test("a store that holds notes from before versions is served as it was: each line under its own day", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  const old = oldStore(world);
  assert.deepEqual(await served(live), { entries: [
    { date: "2026-12-22", note: SEARCH },
    { date: "2026-12-20", note: "MP pages open for every seat." },
    { date: "2026-12-10", note: "Every state's bills are listed." },
  ], updated: "2026-12-22T08:00:00Z" });
  assert.deepEqual(await read(live), [["22 December 2026", [SEARCH]], ["20 December 2026", ["MP pages open for every seat."]], ["10 December 2026", ["Every state's bills are listed."]]]);

  // A write that changes no note leaves the old document byte for byte: no line gains a field.
  await ok(run(world, ["flags", "off", "--env", "production", "--flag", "mp-attendance", "--by", "first-mate", "--word", "off"]));
  await ok(live.on(["mp-attendance"], { now: DAY_1 }));
  await ok(run(world, ["flags", "off", "--env", "production", "--flag", "mp-attendance", "--by", "first-mate", "--word", "off"], { now: DAY_1 + 60_000 }));
  assert.deepEqual(live.doc().entries, old.notes.entries);
});

test("the first version takes every line with no version into the block before it, with no date block left and nothing recorded again by hand", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  oldStore(world);
  // The last of these is an old release's note too: it is shown once, where it was recorded for the block.
  await ok(live.before(["The atlas opened with three states.", "Every state's bills are listed."], undefined, { now: DAY_1 }));
  const BEFORE = ["The atlas opened with three states.", "Every state's bills are listed.", SEARCH, "MP pages open for every seat."];
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_2 }));
  live.runs(SHA_C);
  await ok(live.release(SHA_C, ["--version", "v1.1.0", "--note", "From C."], { now: DAY_3 }));

  assert.deepEqual(await served(live), {
    entries: [
      { version: "v1.1.0", date: "2027-02-02", note: "From C." },
      { version: "v1.0.0", date: "2027-01-14", note: "Added a release notes page." },
    ],
    before: { version: "v1.0.0", notes: BEFORE },
    updated: "2027-02-02T09:00:00Z",
  });
  assert.deepEqual(await read(live), [
    ["v1.1.0 · 2 February 2027", ["From C."]],
    ["v1.0.0 · 14 January 2027", ["Added a release notes page."]],
    ["Before v1.0.0", BEFORE],
  ]);
  // A feature's old line still goes with its switch, and an old note can still be withdrawn.
  await ok(run(world, ["flags", "off", "--env", "production", "--flag", "bill-search", "--by", "first-mate", "--word", "off"], { now: DAY_3 + 60_000 }));
  await ok(live.withdraw("MP pages open for every seat."));
  assert.deepEqual((await read(live)).at(-1), ["Before v1.0.0", BEFORE.slice(0, 2)]);
  // The old releases keep their place in the record, with no version.
  assert.deepEqual(live.record().releases.map((r) => r.version ?? null), [null, null, "v1.0.0", "v1.1.0"]);
  assert.equal(JSON.stringify(await live.page()).includes("A line taken back."), false);

  // Rolled back past the first version, to a release that has none: v1.0.0 was released and its
  // tag stays, so what came before it is still headed by it.
  const past = flagsWorld();
  const back = side(past, "production");
  oldStore(past);
  await ok(back.before(["The atlas opened with three states."], undefined, { now: DAY_1 }));
  back.runs(SHA_B);
  await ok(back.release(SHA_B, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_2 }));
  back.runs(SHA_A);
  await ok(back.rolledBack(SHA_A, BROKEN, { now: DAY_3 }));
  const OLD = ["The atlas opened with three states.", SEARCH, "MP pages open for every seat.", "Every state's bills are listed."];
  assert.deepEqual(await read(back), [["Before v1.0.0", OLD]]);
  // A switch turned on while that release is live has no version to be under: its line joins the block.
  await ok(back.on(["mp-attendance"], { now: DAY_3 + 60_000 }));
  await served(back);
  assert.deepEqual(await read(back), [["Before v1.0.0", [OLD[0], ATTENDANCE, ...OLD.slice(1)]]]);

  // An old release given its version later takes its old notes into that version's block.
  const again = flagsWorld();
  const there = side(again, "production");
  oldStore(again);
  await ok(there.release(SHA_A, ["--version", "v1.0.0", "--note", "Added a release notes page."], { now: DAY_2 }));
  assert.deepEqual(await read(there), [
    ["v1.0.0 · 14 January 2027", ["Added a release notes page.", "MP pages open for every seat."]],
    ["Before v1.0.0", [SEARCH, "Every state's bills are listed."]],
  ]);
});

// --- a preview that moves --------------------------------------------------------------------

const PAGE = "Added a release notes page.";

test("pre-prod's newest version moves to a newer commit while live has not recorded it: the older commit's notes under it go, and it keeps its place", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  preprod.runs(SHA_A);
  // A was recorded before it had a version, with a note of its own from then.
  await ok(preprod.release(SHA_A, ["--note", "An old line."], { now: DAY_1 }));
  await ok(preprod.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE, "--note", "Only true of A."], { now: DAY_2 }));
  await ok(preprod.on(["bill-search"], { now: DAY_2 + 60_000 }));
  preprod.runs(SHA_B);
  const moved = await ok(preprod.release(SHA_B, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_3 }));
  assert.match(moved.out, /version: v1\.0\.0 \(moved from a{40}, whose notes under it are withdrawn/);
  assert.match(moved.out, /no longer served: Added a release notes page\.\n {2}no longer served: Only true of A\./);
  assert.deepEqual(logEntries(world, PREPROD_STORE).at(-1).withdrawn, [PAGE, "Only true of A."]);
  await served(preprod);
  assert.deepEqual(await read(preprod), [["v1.0.0 · 2 February 2027", [PAGE, SEARCH]], ["Before v1.0.0", ["An old line."]]]);

  const [a, b] = preprod.record().releases;
  assert.deepEqual([a.sha, a.version, a.version_at, b.sha, b.version, b.version_at], [SHA_A, undefined, undefined, SHA_B, "v1.0.0", "2027-02-02T09:00:00Z"]);
  assert.deepEqual(a.notes.map((n) => n.withdrawn?.why ?? null), [`v1.0.0 moved to ${SHA_B}`, `v1.0.0 moved to ${SHA_B}`, null]);
  // Pre-prod back on A: its withdrawn notes do not come back, under any heading.
  preprod.runs(SHA_A);
  await ok(preprod.rolledBack(SHA_A, [], { now: DAY_3 + 60_000 }));
  assert.deepEqual(await read(preprod), [["Before v1.0.0", [SEARCH, "An old line."]]]);
  // The version moves only to a newer commit.
  await refused(preprod.release(SHA_A, ["--version", "v1.0.0"]), 1, /✗ v1\.0\.0 is not higher than v1\.0\.0, the last version recorded in pre-prod/);
});

test("notes a rollback had withdrawn stay withdrawn when their version moves away", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  preprod.runs(SHA_A);
  await ok(preprod.release(SHA_A, ["--version", "v1.0.0", "--note", "From A."], { now: DAY_1 }));
  preprod.runs(SHA_B);
  await ok(preprod.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  preprod.runs(SHA_A);
  await ok(preprod.rolledBack(SHA_A, [], { now: DAY_2 + 60_000 }));
  preprod.runs(SHA_C);
  await ok(preprod.release(SHA_C, ["--version", "v1.1.0", "--note", "From C."], { now: DAY_3 }));
  preprod.runs(SHA_B);
  await ok(preprod.rolledBack(SHA_B, [], { now: DAY_3 + 60_000 }));
  assert.deepEqual(await read(preprod), [["v1.0.0 · 30 December 2026", ["From A."]]]);
});

test("a version does not move on pre-prod once live recorded it, nor a lower one, nor when live's record cannot be read, and on live it never moves", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  const live = side(world, "production");
  preprod.runs(SHA_A);
  await ok(preprod.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_1 }));
  preprod.runs(SHA_B);
  const refusesB = async (version, message) => {
    const before = preprod.values();
    await refused(preprod.release(SHA_B, ["--version", version, "--note", "From B."]), 1, message);
    assert.equal(preprod.values(), before, "a refusal writes nothing");
  };

  // Live's record is not a release record: whether live holds the version is not known.
  world.site.kv.values[LIVE_STORE].releases = JSON.stringify({ changed: "by hand" });
  await refusesB("v1.0.0", /✗ v1\.0\.0 is recorded in pre-prod on a{40}, and it moves to another commit only while live has not recorded it: live's release record could not be read/);
  delete world.site.kv.values[LIVE_STORE].releases;

  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_2 }));
  await refusesB("v1.0.0", /✗ v1\.0\.0 is not higher than v1\.0\.0, the last version recorded in live: .*, so live could not record this release under it/);

  // The next version is previewed on B. It may move; the one below it may not.
  await ok(preprod.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  preprod.runs(SHA_C);
  const before = preprod.values();
  await refused(preprod.release(SHA_C, ["--version", "v1.0.0"]), 1, /✗ v1\.0\.0 is not higher than v1\.1\.0, the last version recorded in pre-prod/);
  assert.equal(preprod.values(), before);
  await ok(preprod.release(SHA_C, ["--version", "v1.1.0", "--note", "From C."], { now: DAY_3 }));
  assert.deepEqual(await read(preprod), [["v1.1.0 · 2 February 2027", ["From C."]], ["v1.0.0 · 30 December 2026", [PAGE]]]);

  live.runs(SHA_C);
  await refused(live.release(SHA_C, ["--version", "v1.0.0"]), 1, /✗ v1\.0\.0 is not higher than v1\.0\.0, the last version recorded in live/);
});

test("pre-prod records only a version live could still take: not one live holds on another commit, and not a lower one", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  const live = side(world, "production");
  // Live alone recorded A.
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_1 }));
  const empty = preprod.values();
  for (const version of ["v1.0.0", "v0.9.0"]) {
    await refused(preprod.release(SHA_B, ["--version", version, "--note", "From B."]), 1, new RegExp(`✗ ${version.replaceAll(".", "\\.")} is not higher than v1\\.0\\.0, the last version recorded in live: .*, so live could not record this release under it`));
    assert.equal(preprod.values(), empty, "a refusal writes nothing");
  }
  // Under a higher version B is recorded on pre-prod, and then on live.
  await ok(preprod.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_3 }));
  assert.deepEqual(await read(live), [["v1.1.0 · 2 February 2027", ["From B."]], ["v1.0.0 · 30 December 2026", [PAGE]]]);
});

test("pre-prod records the commit live holds under live's version, also one below live's last, and when its own preview moves there", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  const live = side(world, "production");
  preprod.runs(SHA_C);
  await ok(preprod.release(SHA_C, ["--version", "v1.0.0", "--note", "From C."], { now: DAY_1 }));
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_1 }));
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  preprod.runs(SHA_A);
  await ok(preprod.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_3 }));
  assert.deepEqual(await read(preprod), [["v1.0.0 · 2 February 2027", [PAGE]]]);
  await ok(preprod.release(SHA_A, ["--note", "More."], { now: DAY_3 + 60_000 }));
  assert.deepEqual(await read(preprod), [["v1.0.0 · 2 February 2027", ["More.", PAGE]]]);
});

test("a commit recorded again on pre-prod is held to the same rule, with --version or without", async () => {
  const world = flagsWorld();
  const preprod = side(world, "preprod");
  const live = side(world, "production");
  await ok(preprod.release(SHA_B, ["--version", "v1.0.0", "--note", "From B."], { now: DAY_1 }));
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", PAGE], { now: DAY_2 }));
  const before = preprod.values();
  for (const extra of [["--version", "v1.0.0"], []]) {
    await refused(preprod.release(SHA_B, [...extra, "--note", "More."]), 1, /✗ v1\.0\.0 is not higher than v1\.0\.0, the last version recorded in live/);
  }
  assert.equal(preprod.values(), before);
});

// --- a feature's line ------------------------------------------------------------------------

test("a feature's line is under the version that was live when its switch went on, and moves when that version is rolled back past", async () => {
  const world = flagsWorld();
  const live = side(world, "production");
  // Turned on with the release: under that release's version, with its note.
  await ok(live.release(SHA_A, ["--version", "v1.0.0", "--note", "From A.", "--flag", "bill-search"], { now: DAY_1 }));
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", ["From A.", SEARCH]]]);
  // A later release: the line stays where it was.
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_2 }));
  // Turned on between releases: under the version that is live then, on that version's day.
  await ok(live.on(["mp-attendance"], { now: DAY_3 }));
  assert.deepEqual(await read(live), [["v1.1.0 · 14 January 2027", [ATTENDANCE, "From B."]], ["v1.0.0 · 30 December 2026", ["From A.", SEARCH]]]);
  assert.deepEqual(await served(live), { entries: [
    { version: "v1.1.0", date: "2027-01-14", note: ATTENDANCE },
    { version: "v1.1.0", date: "2027-01-14", note: "From B." },
    { version: "v1.0.0", date: "2026-12-30", note: "From A." },
    { version: "v1.0.0", date: "2026-12-30", note: SEARCH },
  ], updated: "2027-02-02T09:00:00Z" });

  // Rolled back to v1.0.0 with the switch left on: v1.1.0 is not live, so nothing is shown under it.
  live.runs(SHA_A);
  await ok(live.rolledBack(SHA_A, ["--word", "go back, keep attendance on"], { now: DAY_3 + 60_000 }));
  assert.deepEqual(await read(live), [["v1.0.0 · 30 December 2026", [ATTENDANCE, "From A.", SEARCH]]]);
  // v1.1.0 live again: its note is back, and the feature's line stays under the version it was last placed under.
  live.runs(SHA_B);
  await ok(live.release(SHA_B, [], { now: DAY_3 + 120_000 }));
  assert.deepEqual(await read(live), [["v1.1.0 · 14 January 2027", ["From B."]], ["v1.0.0 · 30 December 2026", [ATTENDANCE, "From A.", SEARCH]]]);
});

test("pre-prod: a feature switched on before its release is recorded moves under that release's version when the release brings it on", async () => {
  // Pre-prod's recorded release is A, which does not know bill-search; pre-prod already runs B, which does.
  const world = flagsWorld({ liveDeclared: Object.fromEntries(Object.entries(DECLARED).filter(([name]) => name !== "bill-search")) });
  const preprod = side(world, "preprod");
  preprod.runs(SHA_A, JSON.parse(world.local.commits[SHA_A]).flags);
  await ok(preprod.release(SHA_A, ["--version", "v1.0.0", "--note", "From A."], { now: DAY_1 }));
  preprod.runs(SHA_B);
  await ok(preprod.on(["bill-search"], { now: DAY_2 }));
  assert.deepEqual(await read(preprod), [["v1.0.0 · 30 December 2026", [SEARCH, "From A."]]], "until B is recorded, the last recorded release is all the record knows");
  const recorded = await ok(preprod.release(SHA_B, ["--version", "v1.1.0", "--note", "From B."], { now: DAY_3 }));
  assert.match(recorded.out, /\+ bill-search: off → on \(by the code that went live\)/);
  assert.deepEqual(await read(preprod), [["v1.1.0 · 2 February 2027", ["From B.", SEARCH]], ["v1.0.0 · 30 December 2026", ["From A."]]]);
});
