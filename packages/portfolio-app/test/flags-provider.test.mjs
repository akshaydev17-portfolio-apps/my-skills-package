// The reader an app's Worker uses: the OpenFeature provider backed by the switch store.
//
// These tests call the provider the way the OpenFeature SDK does (its resolve methods), with
// a fake store. The last test puts it behind the real SDK; it runs when OPENFEATURE_SDK_DIR
// names a directory where `npm install @openfeature/server-sdk @openfeature/core` was run
// (this package has no dependencies, so CI installs them aside for that one test). That the
// SDK and the provider run inside workerd was shown by a local run, described in the README.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CACHE_TTL_SECONDS, NOTES_KEY, RELEASES_KEY, STATE_KEY, createFlagsProvider, longDate, publicReleaseNotes, releaseNoteBlocks, resolveFlags } from "../skills/portfolio-app/reader/flags-provider.mjs";
import { nextNotes, nextState } from "../skills/portfolio-app/scripts/lib/flags.mjs";
import { emptyRecord, goLive } from "../skills/portfolio-app/scripts/lib/release-record.mjs";
import { parseFlagsFile } from "../skills/portfolio-app/scripts/lib/flags-file.mjs";
import { DECLARED, flagsJson } from "./flags-helpers.mjs";

const declared = JSON.parse(flagsJson(DECLARED));
const stateOf = (...names) => ({ version: 1, flags: Object.fromEntries(names.map((n) => [n, { on: true }])) });

/** A fake KV binding: `values` by key; `fail` makes the next reads throw. Records every read. */
function fakeStore(values = {}) {
  const store = {
    values, fail: null, reads: [],
    async get(key, options) {
      store.reads.push({ key, options });
      if (store.fail) throw new Error(store.fail);
      const value = store.values[key];
      if (value === undefined) return null;
      return options?.type === "json" ? JSON.parse(typeof value === "string" ? value : JSON.stringify(value)) : value;
    },
  };
  return store;
}
const quiet = { error() {} };
const provider = (store, options = {}) => createFlagsProvider({ declared, store, memoMs: 0, log: quiet, ...options });
const read = async (p, name, fallback = false) => p.resolveBooleanEvaluation(name, fallback, {}, quiet);

test("resolveFlags: a switch is on only when stored on and everything it depends on is on", () => {
  const on = (stored) => Object.fromEntries([...resolveFlags(declared.flags, stored)].map(([n, f]) => [n, f.on]));
  assert.deepEqual(on({}), { "mp-attendance": false, "mp-attendance-chart": false, "bill-search": false });
  assert.deepEqual(on(stateOf("mp-attendance-chart").flags), { "mp-attendance": false, "mp-attendance-chart": false, "bill-search": false });
  assert.deepEqual(on(stateOf("mp-attendance", "mp-attendance-chart").flags), { "mp-attendance": true, "mp-attendance-chart": true, "bill-search": false });
  assert.deepEqual(on(stateOf("bill-search").flags), { "mp-attendance": false, "mp-attendance-chart": false, "bill-search": true }, "independent switches do not hold each other");
  const held = resolveFlags(declared.flags, stateOf("mp-attendance-chart").flags).get("mp-attendance-chart");
  assert.deepEqual({ cause: held.cause, heldBy: held.heldBy, stored: held.stored }, { cause: "dependency", heldBy: ["mp-attendance"], stored: true });
  // A chain: c needs b needs a. And a cycle, which the merge check refuses, reads as off rather than looping.
  const chain = { a: { depends_on: [] }, b: { depends_on: ["a"] }, c: { depends_on: ["b"] } };
  assert.equal(resolveFlags(chain, stateOf("b", "c").flags).get("c").on, false);
  assert.equal(resolveFlags(chain, stateOf("a", "b", "c").flags).get("c").on, true);
  const cycle = resolveFlags({ x: { depends_on: ["y"] }, y: { depends_on: ["x"] } }, stateOf("x", "y").flags);
  assert.deepEqual([cycle.get("x").on, cycle.get("y").on, cycle.get("x").cause], [false, false, "cycle"]);
  // Only `on: true` is on: no truthy stand-ins, no inherited property names.
  assert.equal(resolveFlags(chain, { a: { on: "yes" }, b: true, c: 1 }).get("a").on, false);
  assert.equal(resolveFlags({ constructor: { depends_on: [] } }, {}).get("constructor").on, false);
  assert.equal(resolveFlags(chain, {}).has("toString"), false);
});

test("the provider answers on or off, and the caller's default never decides", async () => {
  const p = provider(fakeStore({ [STATE_KEY]: stateOf("mp-attendance") }));
  assert.deepEqual(await read(p, "mp-attendance"), { value: true, variant: "on", reason: "STATIC", flagMetadata: { source: "store", cause: "on" } });
  assert.deepEqual(await read(p, "bill-search", true), { value: false, variant: "off", reason: "STATIC", flagMetadata: { source: "store", cause: "off" } });
  assert.deepEqual((await read(p, "not-declared-anywhere", true)).flagMetadata, { source: "store", cause: "not-declared" });
  assert.equal((await read(p, "not-declared-anywhere", true)).value, false);
  for (const answer of [await read(p, "mp-attendance"), await read(p, "bill-search", true)]) assert.ok(!("errorCode" in answer), "no error code, so the SDK does not hand back the caller's default");
  assert.equal(p.metadata.name, "portfolio-app-flags");
  assert.equal(p.runsOn, "server");
});

test("read-time dependency enforcement: a switch stored as on reads as off while what it depends on is off", async () => {
  const store = fakeStore({ [STATE_KEY]: stateOf("mp-attendance-chart") });
  const p = provider(store);
  const held = await read(p, "mp-attendance-chart", true);
  assert.deepEqual(held, { value: false, variant: "off", reason: "STATIC", flagMetadata: { source: "store", cause: "dependency", heldBy: "mp-attendance" } });
  store.values[STATE_KEY] = stateOf("mp-attendance-chart", "mp-attendance");
  assert.equal((await read(p, "mp-attendance-chart")).value, true);
});

test("a switch stored as on but not declared by this build reads as off: a store ahead of the code turns nothing on", async () => {
  const older = { version: 1, flags: { "mp-attendance": DECLARED["mp-attendance"] }, retired: [] };
  const p = createFlagsProvider({ declared: older, store: fakeStore({ [STATE_KEY]: stateOf("mp-attendance", "bill-search") }), memoMs: 0, log: quiet });
  assert.equal((await read(p, "bill-search", true)).value, false);
  assert.equal((await read(p, "mp-attendance")).value, true);
});

test("the store read: one key, as JSON, cached at the edge for the shortest time KV allows", async () => {
  const store = fakeStore({ [STATE_KEY]: stateOf() });
  await read(provider(store), "mp-attendance");
  assert.deepEqual(store.reads, [{ key: "state", options: { type: "json", cacheTtl: CACHE_TTL_SECONDS } }]);
  assert.equal(CACHE_TTL_SECONDS, 30);
});

test("one running copy reuses what it read for a few seconds, then reads again", async () => {
  let clock = 1000;
  const store = fakeStore({ [STATE_KEY]: stateOf("bill-search") });
  const p = createFlagsProvider({ declared, store, memoMs: 5000, now: () => clock, log: quiet });
  assert.equal((await read(p, "bill-search")).reason, "STATIC");
  store.values[STATE_KEY] = stateOf();
  clock += 4999;
  const cached = await read(p, "bill-search");
  assert.deepEqual([cached.value, cached.reason, store.reads.length], [true, "CACHED", 1]);
  clock += 2;
  assert.deepEqual([(await read(p, "bill-search")).value, store.reads.length], [false, 2], "after the memo runs out the switch-off is seen");
});

test("when the store cannot be reached: the last state this copy read, and all off if it has read none", async () => {
  const errors = [];
  const store = fakeStore({ [STATE_KEY]: stateOf("bill-search") });
  const p = createFlagsProvider({ declared, store, memoMs: 0, log: { error: (line) => errors.push(line) } });

  // Never read, and the store is down: everything off, whatever the caller's default.
  store.fail = "KV GET failed: 503 Service Unavailable";
  const cold = await read(p, "bill-search", true);
  assert.deepEqual(cold, { value: false, variant: "off", reason: "DEFAULT", flagMetadata: { source: "none", cause: "off" } });

  // It comes back, is read, and goes down again: the last reading is served, marked stale.
  store.fail = null;
  assert.equal((await read(p, "bill-search")).value, true);
  store.fail = "KV GET failed: 503 Service Unavailable";
  const stale = await read(p, "bill-search");
  assert.deepEqual(stale, { value: true, variant: "on", reason: "STALE", flagMetadata: { source: "last-read", cause: "on" } });
  assert.equal((await read(p, "mp-attendance", true)).value, false, "an outage brings back nothing that was off");
  assert.equal(errors.length, 2, "one line for each outage, not one for each read");
  assert.match(errors[1], /flags: the store could not be read \(KV GET failed: 503 Service Unavailable\); using the last state read/);
});

test("a value that is not the state document, and no store at all, are handled the same way: nothing turns on", async () => {
  for (const junk of ["[]", '"on"', '{"flags":"all"}', "42"]) {
    const p = provider(fakeStore({ [STATE_KEY]: junk }));
    assert.equal((await read(p, "bill-search", true)).value, false, junk);
  }
  const unparsable = fakeStore({});
  unparsable.get = async () => { throw new SyntaxError("Unexpected token"); };
  assert.equal((await read(provider(unparsable), "bill-search", true)).value, false);
  for (const store of [undefined, null, {}]) {
    const answer = await read(provider(store), "bill-search", true);
    assert.deepEqual([answer.value, answer.reason], [false, "DEFAULT"]);
  }
  // Nothing stored yet is not an error: the store exists and holds no state.
  const empty = await read(provider(fakeStore({})), "bill-search", true);
  assert.deepEqual([empty.value, empty.reason], [false, "STATIC"]);
});

test("a switch has no string, number or object value: those reads get OpenFeature's type error and the caller's default", async () => {
  const p = provider(fakeStore({ [STATE_KEY]: stateOf("bill-search") }));
  assert.deepEqual(await p.resolveStringEvaluation("bill-search", "fallback"), { value: "fallback", reason: "ERROR", errorCode: "TYPE_MISMATCH", errorMessage: `"bill-search" is a switch (on or off); it has no string value` });
  assert.equal((await p.resolveNumberEvaluation("bill-search", 7)).value, 7);
  assert.deepEqual((await p.resolveObjectEvaluation("bill-search", { a: 1 })).value, { a: 1 });
});

test("the release notes a page serves: released features and approved notes only, with no switch named", async () => {
  const { declaration } = parseFlagsFile(flagsJson(DECLARED));
  // The document as the tool writes it, after a release that turned one switch on.
  const state = nextState({ version: 1, flags: {}, updated: null }, [{ name: "mp-attendance", from: "off", to: "on" }], { at: "2027-01-20T12:00:00Z", entry: "e1" });
  const { doc } = nextNotes(null, { declaration, state, changes: [{ name: "mp-attendance", from: "off", to: "on" }], record: goLive(emptyRecord(), { sha: "a".repeat(40), notes: ["MP pages open for every seat."], at: "2027-01-20T12:00:00Z" }).record, at: "2027-01-20T12:00:00Z", refresh: true });
  const store = fakeStore({ [STATE_KEY]: state, [NOTES_KEY]: doc });
  const p = provider(store);
  const notes = await p.releaseNotes();
  assert.deepEqual(notes, { entries: [{ date: "2027-01-20", note: "MP pages open for every seat." }, { date: "2027-01-20", note: "MP pages now show attendance figures." }], updated: "2027-01-20T12:00:00Z" });
  const served = JSON.stringify(notes);
  for (const name of Object.keys(DECLARED)) assert.ok(!served.includes(name), `the page does not name the switch ${name}`);
  for (const off of ["mp-attendance-chart", "bill-search"]) for (const text of [DECLARED[off].description, DECLARED[off].release_note]) assert.ok(!served.includes(text));

  // A document that (wrongly) holds a line for a switch that is off: the provider leaves it out.
  store.values[NOTES_KEY] = { ...doc, entries: [...doc.entries, { date: "2027-01-21", kind: "feature", flag: "bill-search", note: DECLARED["bill-search"].release_note }, { date: "2027-01-21", kind: "mystery", note: "Not a kind the page knows." }] };
  assert.deepEqual(await p.releaseNotes(), notes);
  // The switch goes off in the store, by any hand: its line goes with it at the next read.
  store.values[STATE_KEY] = { version: 1, flags: { "mp-attendance": { on: false } } };
  assert.deepEqual((await p.releaseNotes()).entries, [{ date: "2027-01-20", note: "MP pages open for every seat." }]);
  // The store is down: no notes, and no error thrown at the visitor.
  store.fail = "down";
  assert.deepEqual(await p.releaseNotes(), { entries: [], updated: null });
  assert.deepEqual(publicReleaseNotes("junk", new Map()), { entries: [], updated: null });
});

test("a removed switch's line stays once the build lists it as retired with the feature kept", async () => {
  const build = { version: 1, flags: {}, retired: [{ name: "mp-attendance", settled: "on", removed: "2027-02-01", pr: "https://github.com/owner/demo/pull/7" }] };
  const doc = { version: 1, updated: "2027-01-20T12:00:00Z", entries: [{ date: "2027-01-20", kind: "feature", flag: "mp-attendance", note: "MP pages now show attendance figures." }] };
  const p = createFlagsProvider({ declared: build, store: fakeStore({ [STATE_KEY]: stateOf("mp-attendance"), [NOTES_KEY]: doc }), memoMs: 0, log: quiet });
  assert.deepEqual((await p.releaseNotes()).entries, [{ date: "2027-01-20", note: "MP pages now show attendance figures." }]);
  assert.equal((await read(p, "mp-attendance", true)).value, false, "the retired name itself is no longer a switch");
});

test("after a rollback to a build that still declares the switch, the switch decides, whatever the stored line says", async () => {
  const doc = { version: 1, updated: "2027-01-20T12:00:00Z", entries: [{ date: "2027-01-20", kind: "feature", flag: "mp-attendance", note: "MP pages now show attendance figures.", settled: true }] };
  const store = fakeStore({ [STATE_KEY]: stateOf(), [NOTES_KEY]: doc });
  assert.deepEqual((await provider(store).releaseNotes()).entries, []);
  store.values[STATE_KEY] = stateOf("mp-attendance");
  assert.equal((await provider(store).releaseNotes()).entries.length, 1);
});

test("the blocks of a page: one for each version, highest first, headed \"vX.Y.Z · D Month YYYY\", then what came before versions; with no version, one for each day", () => {
  const notes = { updated: "2027-02-02T09:00:00Z", entries: [
    { version: "v1.9.0", date: "2027-01-14", note: "Nine." },
    { version: "v1.10.0", date: "2027-02-02", note: "Ten, first line." },
    { version: "v1.10.0", date: "2027-02-02", note: "Ten, second line." },
    { version: "v1.0.0", date: "2026-12-30", note: "One." },
  ], before: { version: "v1.0.0", notes: ["First of all.", "Then this."] } };
  assert.deepEqual(releaseNoteBlocks(notes), [
    { kind: "version", heading: "v1.10.0 · 2 February 2027", version: "v1.10.0", date: "2027-02-02", notes: ["Ten, first line.", "Ten, second line."] },
    { kind: "version", heading: "v1.9.0 · 14 January 2027", version: "v1.9.0", date: "2027-01-14", notes: ["Nine."] },
    { kind: "version", heading: "v1.0.0 · 30 December 2026", version: "v1.0.0", date: "2026-12-30", notes: ["One."] },
    { kind: "before", heading: "Before v1.0.0", version: "v1.0.0", date: null, notes: ["First of all.", "Then this."] },
  ]);
  // The heading's separator is one middle dot with a space on each side, and the day has no leading zero.
  assert.equal(releaseNoteBlocks({ entries: [{ version: "v2.0.0", date: "2027-03-05", note: "x" }] })[0].heading, "v2.0.0 \u00b7 5 March 2027");
  assert.equal(longDate("2026-12-30"), "30 December 2026");
  assert.equal(longDate("2026-13-30"), "2026-13-30", "a text that is not a day is left as it is");
  // No version yet: one block for each day, newest first.
  assert.deepEqual(releaseNoteBlocks({ entries: [{ date: "2026-12-05", note: "Old." }, { date: "2027-01-20", note: "New." }, { date: "2026-12-05", note: "Old too." }] }), [
    { kind: "date", heading: "20 January 2027", version: null, date: "2027-01-20", notes: ["New."] },
    { kind: "date", heading: "5 December 2026", version: null, date: "2026-12-05", notes: ["Old.", "Old too."] },
  ]);
  // Nothing, and nothing readable, gives no block; a bad line is left out, never shown as something else.
  for (const none of [null, undefined, "junk", {}, { entries: "x" }, { entries: [] }, { entries: [{ note: "", date: "2027-01-01" }, { note: "no date" }, null] }]) assert.deepEqual(releaseNoteBlocks(none), []);
  assert.deepEqual(releaseNoteBlocks({ entries: [], before: { version: "1.0.0", notes: ["x"] } }), [], "a block before no true version has no heading, so it is not a block");
  assert.deepEqual(releaseNoteBlocks({ entries: [], before: { version: "v1.0.0", notes: ["", 7, null] } }), []);
  assert.deepEqual(releaseNoteBlocks({ entries: [{ version: "latest", date: "2027-01-01", note: "x" }] }), [{ kind: "date", heading: "1 January 2027", version: null, date: "2027-01-01", notes: ["x"] }], "a version that is not one is not a heading");
});

test("the provider serves a version's lines with that version and its day, and every line with no version in the block from before the first one", async () => {
  const state = stateOf("mp-attendance");
  const doc = { version: 1, updated: "2027-01-14T09:00:00Z", entries: [
    { date: "2027-01-20", kind: "feature", flag: "mp-attendance", note: "MP pages now show attendance figures.", version: "v1.1.0", released: "2027-01-14" },
    { date: "2027-01-15", kind: "change", note: "A line added a day after the version.", commit: "b".repeat(40), version: "v1.1.0", released: "2027-01-14" },
    { date: "2027-01-14", kind: "feature", flag: "bill-search", note: "Bill lists can be searched.", version: "v1.1.0", released: "2027-01-14" },
    { date: "2026-12-30", kind: "change", note: "The first version.", commit: "a".repeat(40), version: "v1.0.0", released: "2026-12-30" },
    { date: "2026-12-22", kind: "feature", flag: "mp-attendance-chart", note: "An old feature, off." },
    { date: "2026-12-21", kind: "feature", flag: "mp-attendance", note: "An old feature, on." },
    { date: "2026-12-20", kind: "change", note: "What came before.", commit: "9".repeat(40) },
    { date: "2026-12-20", kind: "change", note: "From before versions, dated.", commit: "9".repeat(40) },
  ], before: { version: "v1.0.0", notes: ["What came before."] } };
  const store = fakeStore({ [STATE_KEY]: state, [NOTES_KEY]: doc });
  const p = provider(store);
  const notes = await p.releaseNotes();
  assert.deepEqual(notes, { entries: [
    { version: "v1.1.0", date: "2027-01-14", note: "MP pages now show attendance figures." },
    { version: "v1.1.0", date: "2027-01-14", note: "A line added a day after the version." },
    { version: "v1.0.0", date: "2026-12-30", note: "The first version." },
  ], before: { version: "v1.0.0", notes: ["What came before.", "An old feature, on.", "From before versions, dated."] }, updated: "2027-01-14T09:00:00Z" });
  assert.ok(!JSON.stringify(notes).includes("Bill lists"), "a switch that is off has no line under a version either");
  assert.deepEqual((await p.releaseNoteBlocks()).map((b) => [b.heading, b.notes.length]), [["v1.1.0 · 14 January 2027", 2], ["v1.0.0 · 30 December 2026", 1], ["Before v1.0.0", 3]]);
  assert.deepEqual(await p.releaseNoteBlocks(), releaseNoteBlocks(notes), "the provider's blocks are the shared function's");

  // A document changed by hand. Lines that are not text are left out; the lines with no version stay in the block.
  for (const lines of ["Not a list.", [""], [7, null], undefined]) {
    store.values[NOTES_KEY] = { ...doc, before: { version: "v1.0.0", notes: lines } };
    assert.deepEqual((await p.releaseNoteBlocks()).at(-1), { kind: "before", heading: "Before v1.0.0", version: "v1.0.0", date: null, notes: ["An old feature, on.", "What came before.", "From before versions, dated."] });
  }
  // With no true first version there is no heading by version at all: every line is under its own day.
  for (const before of [undefined, null, { notes: ["Unheaded."] }, { version: "v1", notes: ["Unheaded."] }, ["Unheaded."]]) {
    store.values[NOTES_KEY] = { ...doc, before };
    const blocks = await p.releaseNoteBlocks();
    assert.deepEqual([...new Set(blocks.map((b) => b.kind))], ["date"], JSON.stringify(before));
    assert.ok(!JSON.stringify(blocks).includes("Unheaded."));
  }
  // A line whose version is not one, or that lacks the version's day, is a line with no version.
  store.values[NOTES_KEY] = { ...doc, entries: [{ date: "2027-01-15", kind: "change", note: "x", version: "next", released: "2027-01-14" }, { date: "2027-01-16", kind: "change", note: "y", version: "v1.1.0" }] };
  assert.deepEqual(await p.releaseNoteBlocks(), [{ kind: "before", heading: "Before v1.0.0", version: "v1.0.0", date: null, notes: ["What came before.", "x", "y"] }]);
});

const commit = (letter) => letter.repeat(40);
/** A record as the tool writes it: each step is a release of `sha`, in order. */
const recordOf = (...steps) => steps.reduce((record, [sha, version]) => goLive(record, { sha: commit(sha), version, at: "2027-01-20T12:00:00Z", entry: "e" }).record, emptyRecord());
const liveOf = (record, sha) => provider(fakeStore({ [RELEASES_KEY]: record })).liveVersion(sha);

test("liveVersion: the newest numbered version at or below the running commit", async () => {
  const record = recordOf(["a"], ["b", "v1.0.0"], ["c"], ["d", "v1.10.0"]);
  assert.equal(await liveOf(record, commit("d")), "v1.10.0");
  assert.equal(await liveOf(record, commit("c")), "v1.0.0", "a release with no version of its own leaves it on the one below");
  // A plain rollback writes nothing: the record still names d as live, and b is what runs.
  assert.equal(record.live, commit("d"));
  assert.equal(await liveOf(record, commit("b")), "v1.0.0");
  // A commit's own version counts, not a higher one that an earlier place in the list was given since.
  const again = goLive(recordOf(["a"], ["b", "v1.0.0"]), { sha: commit("a"), version: "v1.1.0", at: "2027-01-21T12:00:00Z", entry: "f" }).record;
  assert.equal(await liveOf(again, commit("b")), "v1.0.0");
});

test("liveVersion: null whenever it cannot be known", async () => {
  const record = recordOf(["a"], ["b", "v1.0.0"]);
  assert.equal(await liveOf(record, commit("a")), null, "nothing numbered at or below it");
  assert.equal(await liveOf(record, commit("e")), null, "not recorded");
  for (const sha of [undefined, null, "", "bbbbbbb", commit("B"), 7]) assert.equal(await liveOf(record, sha), null, String(sha));
  for (const junk of [undefined, "junk", {}, { releases: record.releases }, { version: 2, releases: record.releases }, { version: 1, releases: [null] }]) assert.equal(await liveOf(junk, commit("b")), null);
  assert.equal(await liveOf({ version: 1, releases: [record.releases[1], { sha: commit("c"), version: "1.1" }] }, commit("c")), null, "a version of another form");
  assert.equal(await provider(undefined).liveVersion(commit("b")), null);
  const store = fakeStore({ [RELEASES_KEY]: record });
  const p = provider(store);
  assert.equal(await p.liveVersion(commit("b")), "v1.0.0");
  assert.deepEqual(store.reads.at(-1), { key: RELEASES_KEY, options: { type: "json", cacheTtl: 60 } });
  store.fail = "down";
  assert.equal(await p.liveVersion(commit("b")), null, "an earlier read is not reused");
});

test("the reader works alone, with no import and nothing of Node, so an app can copy it as it is", () => {
  // Evaluated as a module in an empty global, where any import is refused.
  const script = `
    import { readFileSync } from "node:fs";
    import vm from "node:vm";
    const module = new vm.SourceTextModule(readFileSync(process.argv[1], "utf8"), {
      context: vm.createContext({}), importModuleDynamically: (name) => { throw new Error("imports " + name); },
    });
    await module.link((name) => { throw new Error("imports " + name); });
    await module.evaluate();
    const values = { state: { flags: { x: { on: true } } }, "release-notes": { entries: [{ kind: "feature", flag: "x", date: "2027-01-20", note: "X is here." }] } };
    const provider = module.namespace.createFlagsProvider({ declared: { flags: { x: { depends_on: [] } } }, store: { get: async (key) => values[key] } });
    console.log(JSON.stringify([(await provider.resolveBooleanEvaluation("x", false)).value, (await provider.releaseNotes()).entries, (await provider.releaseNoteBlocks()).map((b) => b.heading)]));`;
  const reader = fileURLToPath(new URL("../skills/portfolio-app/reader/flags-provider.mjs", import.meta.url));
  const ran = spawnSync(process.execPath, ["--experimental-vm-modules", "--input-type=module", "-e", script, reader], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [true, [{ date: "2027-01-20", note: "X is here." }], ["20 January 2027"]]);
});

const sdkDir = process.env.OPENFEATURE_SDK_DIR;
const sdkEntry = sdkDir ? join(sdkDir, "node_modules/@openfeature/server-sdk/dist/esm/index.js") : null;
test("behind the real OpenFeature SDK, the caller's default still cannot turn a switch on", { skip: sdkEntry && existsSync(sdkEntry) ? false : "set OPENFEATURE_SDK_DIR to a directory with @openfeature/server-sdk installed" }, async () => {
  const { OpenFeature } = await import(pathToFileURL(sdkEntry).href);
  const store = fakeStore({ [STATE_KEY]: stateOf("mp-attendance-chart", "bill-search") });
  await OpenFeature.setProviderAndWait(provider(store));
  const client = OpenFeature.getClient();
  assert.equal(client.metadata.providerMetadata.name, "portfolio-app-flags");
  assert.equal(await client.getBooleanValue("bill-search", false), true);
  assert.equal(await client.getBooleanValue("mp-attendance", true), false, "off, though the caller asked for true by default");
  assert.equal(await client.getBooleanValue("mp-attendance-chart", true), false, "stored on, held off by its dependency");
  assert.equal(await client.getBooleanValue("never-declared", true), false);
  const details = await client.getBooleanDetails("mp-attendance-chart", true);
  assert.deepEqual({ value: details.value, variant: details.variant, reason: details.reason, flagMetadata: details.flagMetadata, errorCode: details.errorCode },
    { value: false, variant: "off", reason: "STATIC", flagMetadata: { source: "store", cause: "dependency", heldBy: "mp-attendance" }, errorCode: undefined });
  store.fail = "down";
  assert.equal(await client.getBooleanValue("bill-search", false), true, "the last state read is served through an outage");
  assert.equal(await client.getBooleanValue("mp-attendance", true), false);
  const wrongType = await client.getStringDetails("bill-search", "fallback");
  assert.deepEqual([wrongType.value, wrongType.errorCode], ["fallback", "TYPE_MISMATCH"]);
  await OpenFeature.close();
});
