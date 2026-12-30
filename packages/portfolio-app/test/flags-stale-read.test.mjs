// A store that answers a read with what a key held before its last write.
//
// The suite's fake store is immediately consistent: a read made right after a write sees it.
// Workers KV is not, and that is why the fault of 2026-12-29 passed every test: `flags
// before-notes` and then `flags release`, four seconds apart on the Election Atlas's pre-prod
// store, left a release record without the lines the first command had recorded. These tests
// run the commands against the same fake store with `delayed(world)`: every read of a key is
// cached where it was made for a minute, a missing key included, and a write does not clear
// it, which is what Cloudflare documents (README "Research notes", "What a read of the store
// may be"). `{ list }` and `{ listElsewhere }` make a new key late in the list as well.
//
// What this shows: which copy each command reads, what it writes, when it says it is done and
// when it refuses, given a store that behaves as documented. What it cannot show is how the
// real store behaves: how long a read stays behind, whether a list does, and what a second
// location sees. Nothing here reaches Cloudflare.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { SEEN_WAIT, lostKey, openStore, readChain, versionKey, versionsOf } from "../skills/portfolio-app/scripts/lib/flags-docs.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";
import { SHA_A, SHA_B, worker, workerVersion } from "./preprod-helpers.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, asWrittenBefore, cli, cloneOf, delayed, flagsFetch, flagsJson, flagsWorld, isWrite, logEntries, seedCheck, stored, wait, writeConfig } from "./flags-helpers.mjs";

const WORD = ["--word", "the owner said so"];
const BROKEN = ["--broken", "MP pages are blank", "--seen", "https://example.com/demo/mp/"];
const PAGE = "Added a release notes page.";
const LINES = ["Every state's bills are listed.", "MP pages open for every seat."];
const SECONDS = 1000;

const run = (world, argv, opts) => cli(main, world, [...argv, "--repo", REPO, "--clone", cloneOf(), "--config", writeConfig()], opts);
const flags = (world, env, command, extra = [], opts) => run(world, ["flags", command, "--env", env, "--by", "first-mate", ...extra], opts);
const ok = async (running) => { const r = await running; assert.equal(r.code, 0, r.out); return r; };
const notes = (lines) => lines.flatMap((line) => ["--note", line]);
const named = (names) => names.flatMap((name) => ["--flag", name]);
const onNames = (world, store) => Object.entries(stored(world, store, "state")?.flags ?? {}).filter(([, f]) => f.on).map(([n]) => n).sort();
const kvWrites = (r) => r.http.calls.filter((c) => /\/storage\/kv\//.test(c.url) && isWrite(c));
const lastEntry = (world, store) => logEntries(world, store).at(-1);
const servedNotes = async (world, env) => {
  const { out } = await ok(run(world, ["flags", "notes", "--env", env]));
  return { out, notes: JSON.parse(out.slice(out.search(/^\{/m))) };
};
/** Puts `environment` on `sha`. */
function runs(world, environment, sha) {
  world.local.commits[sha] ??= flagsJson(DECLARED);
  world.site.workers[environment === "production" ? "demo" : "demo-preprod"] = worker([workerVersion(`v-${sha[0]}-${environment}`, sha)]);
}
/** A command that wrote and was cut off before it had seen its write: the store took it, and nothing waited. */
async function cutOff(running) {
  const r = await running;
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ it was written, but the store could not be read back: the command was cut off/);
  assert.match(r.out, /written, but not confirmed$/);
  return r;
}

// --- the stand-in itself ------------------------------------------------------------------------

test("the delayed store answers a read with what the key held before, for a minute, and lists a new key late when asked to", async () => {
  const world = delayed(flagsWorld(), { list: 10 * SECONDS, listElsewhere: 30 * SECONDS });
  const { fetch } = flagsFetch(world.site);
  const api = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${PREPROD_STORE}`;
  const headers = { Authorization: `Bearer ${DEPLOY_TOKEN}` };
  const get = async (key) => { const res = await fetch(`${api}/values/${key}`, { headers }); return res.ok ? res.text() : res.status; };
  const list = async () => (await (await fetch(`${api}/keys?prefix=k`, { headers })).json()).result.map((k) => k.name);
  const put = (key, value) => fetch(`${api}/bulk`, { method: "PUT", headers, body: JSON.stringify([{ key, value }]) });

  assert.equal(await get("k1"), 404);
  await put("k1", "one");
  assert.equal(await get("k1"), 404, "a missing key that was read stays missing where it was read");
  assert.deepEqual(await list(), [], "and is not listed yet");
  wait(world, 10 * SECONDS);
  assert.deepEqual(await list(), ["k1"], "it is listed after the list's delay, where it was written");
  world.site.kv.at = "elsewhere";
  assert.equal(await get("k1"), "one", "a place that never read the key reads what it holds");
  assert.deepEqual(await list(), [], "and does not list it yet");
  world.site.kv.at = "here";
  wait(world, 49 * SECONDS);
  assert.equal(await get("k1"), 404, "59 seconds after the read");
  wait(world, 1 * SECONDS);
  assert.equal(await get("k1"), "one", "a minute after it");
  await put("k1", "two");
  assert.equal(await get("k1"), "one", "an overwritten key reads as it was before");
  wait(world, 60 * SECONDS);
  assert.equal(await get("k1"), "two");
});

// --- the fault of 2026-12-29 -------------------------------------------------------------------

test("before-notes and then release, back to back: the record keeps the lines, and the page gets both blocks", async () => {
  const world = delayed(flagsWorld());
  const first = await ok(flags(world, "preprod", "before-notes", notes(LINES)));
  assert.match(first.out, /written\. Waiting for the store to show it, up to 180 seconds/);
  assert.match(first.out, /the store shows it, after 60 seconds\n.*\ndone$/, "it says done only after it has read its write back");
  wait(world, 4 * SECONDS);
  const second = await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]));
  assert.match(second.out, /the release of b{40} to pre-prod is recorded as v1\.0\.0$/);

  const record = stored(world, PREPROD_STORE, "releases");
  assert.deepEqual(record.before.map((n) => n.note), LINES, "the six lines of that day, here two, are still in the record");
  assert.equal(record.releases[0].version, "v1.0.0");
  const [a, b] = logEntries(world, PREPROD_STORE);
  assert.deepEqual([a.kind, b.kind], ["before-notes", "release"]);
  assert.equal(record.entry, b.id, "the record says which entry wrote it");
  assert.equal(record.after, a.id, "and which entry's copy it was written from");
  const { notes: served } = await servedNotes(world, "preprod");
  assert.deepEqual(served.before, { version: "v1.0.0", notes: LINES });
  assert.deepEqual(served.entries.map((e) => e.note), [PAGE]);
});

test("the same two commands, the first cut off before it saw its write: the second reads the first's copy, not the key", async () => {
  const world = delayed(flagsWorld());
  await cutOff(flags(world, "preprod", "before-notes", notes(LINES), { cutOff: true }));
  wait(world, 4 * SECONDS);
  // The key itself still reads as missing here: the first command read it before writing it.
  const { fetch } = flagsFetch(world.site);
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${PREPROD_STORE}/values/releases`, { headers: { Authorization: `Bearer ${DEPLOY_TOKEN}` } });
  assert.equal(res.status, 404, "the store answers as it did on 2026-12-29");

  await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]));
  assert.deepEqual(stored(world, PREPROD_STORE, "releases").before.map((n) => n.note), LINES);
  const { notes: served, out } = await servedNotes(world, "preprod");
  assert.deepEqual(served.before, { version: "v1.0.0", notes: LINES }, "flags notes straight after shows both blocks");
  assert.doesNotMatch(out, /^!/m);
});

// --- every command that writes, right after another wrote --------------------------------------

/**
 * Each case: `first` writes and is cut off before it has seen its write, so every key it wrote
 * still reads as it was; four seconds later `second` must work from what `first` wrote. `holds`
 * is what the store must then hold, and would not if `second` had gone by the key's answer.
 */
const AFTER_ANOTHER = [
  ["flags on", {
    first: (w, cut) => flags(w, "preprod", "on", named(["mp-attendance"]), cut),
    second: (w) => flags(w, "preprod", "on", named(["bill-search"])),
    holds: (w) => assert.deepEqual(onNames(w, PREPROD_STORE), ["bill-search", "mp-attendance"]),
  }],
  ["flags off", {
    world: () => flagsWorld({ on: { preprod: ["mp-attendance"] } }),
    first: (w, cut) => flags(w, "preprod", "on", named(["bill-search"]), cut),
    second: (w) => flags(w, "preprod", "off", named(["mp-attendance"])),
    holds: (w) => assert.deepEqual(onNames(w, PREPROD_STORE), ["bill-search"], "the switch the first turned on is not taken away by the second"),
  }],
  ["flags off --broken, in live", {
    world: () => flagsWorld({ on: { production: ["mp-attendance"] } }),
    first: (w, cut) => flags(w, "production", "on", [...named(["bill-search"]), ...WORD], cut),
    second: (w) => flags(w, "production", "off", [...named(["mp-attendance"]), ...BROKEN]),
    holds: (w, r) => {
      assert.deepEqual(onNames(w, LIVE_STORE), ["bill-search"]);
      assert.match(r.out, /4\. Live now: commit a{40}; switches on: bill-search\n/, "the report names what is on, the first command's switch included");
    },
  }],
  ["flags release", {
    first: (w, cut) => flags(w, "preprod", "before-notes", notes(LINES), cut),
    second: (w) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]),
    holds: (w) => assert.deepEqual(stored(w, PREPROD_STORE, "releases").before.map((n) => n.note), LINES),
  }],
  ["flags before-notes", {
    first: (w, cut) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE], cut),
    second: (w) => flags(w, "preprod", "before-notes", notes(LINES)),
    holds: (w, r) => {
      const record = stored(w, PREPROD_STORE, "releases");
      assert.deepEqual(record.releases.map((x) => [x.sha, x.version, x.notes.map((n) => n.note)]), [[SHA_B, "v1.0.0", [PAGE]]], "the release the first recorded is still there");
      assert.match(r.out, /pre-prod's release-notes page shows them last, under "Before v1\.0\.0"/, "and the lines are headed by its version");
    },
  }],
  ["flags withdraw-note", {
    first: (w, cut) => flags(w, "preprod", "release", ["--sha", SHA_B, ...notes([PAGE, "Faster first load."])], cut),
    second: (w) => flags(w, "preprod", "withdraw-note", ["--note", PAGE, "--reason", "it was wrong"]),
    holds: (w) => assert.deepEqual(stored(w, PREPROD_STORE, "releases").releases[0].notes.map((n) => [n.note, n.withdrawn?.with ?? null]), [[PAGE, "note"], ["Faster first load.", null]]),
  }],
  ["flags rolled-back", {
    async world() {
      const w = flagsWorld();
      runs(w, "preprod", SHA_A);
      await ok(flags(w, "preprod", "release", ["--sha", SHA_A, "--note", "MP pages open for every seat."]));
      runs(w, "preprod", SHA_B);
      return w;
    },
    first: (w, cut) => flags(w, "preprod", "release", ["--sha", SHA_B, "--note", "Faster first load."], cut),
    async second(w) {
      runs(w, "preprod", SHA_A);
      return flags(w, "preprod", "rolled-back", ["--to", SHA_A]);
    },
    holds: (w, r) => {
      const record = stored(w, PREPROD_STORE, "releases");
      assert.equal(record.live, SHA_A);
      assert.equal(record.releases[1].notes[0].withdrawn.with, "rollback", "the note of the release the first recorded is withdrawn");
      assert.match(r.out, /no longer served: Faster first load\./);
    },
  }],
  ["flags record-check", {
    world: () => flagsWorld({ checks: false }),
    first: (w, cut) => flags(w, "preprod", "record-check", ["--sha", SHA_B, "--checked", "smoke.py"], cut),
    second: (w) => flags(w, "preprod", "record-check", ["--sha", SHA_B, "--checked", "the page sweep"]),
    holds: (w) => assert.deepEqual(stored(w, PREPROD_STORE, `checks/${SHA_B}`).records.map((c) => c.checked), ["smoke.py", "the page sweep"]),
  }],
  ["flags on in live, which needs the check another command just recorded", {
    async world() {
      const w = flagsWorld({ checks: false });
      runs(w, "preprod", SHA_A);
      await ok(flags(w, "preprod", "on", named(["bill-search"])));
      return w;
    },
    first: (w, cut) => flags(w, "preprod", "record-check", ["--sha", SHA_A, "--checked", "smoke.py", "--flag", "bill-search"], cut),
    second: (w) => flags(w, "production", "on", [...named(["bill-search"]), ...WORD]),
    holds: (w, r) => {
      assert.match(r.out, /✓ bill-search: checked on pre-prod on this commit/);
      assert.deepEqual(onNames(w, LIVE_STORE), ["bill-search"]);
    },
  }],
  ["rollback --broken", {
    async world() {
      const w = flagsWorld();
      await ok(flags(w, "production", "release", ["--sha", SHA_A, ...WORD, "--note", "MP pages open for every seat.", "--flag", "mp-attendance"]));
      w.site.workers.demo = worker([workerVersion("v-b", SHA_B, 2), ...w.site.workers.demo.versions]);
      await ok(flags(w, "production", "release", ["--sha", SHA_B, ...WORD, "--note", "Faster first load."]));
      return w;
    },
    first: (w, cut) => flags(w, "production", "on", [...named(["bill-search"]), ...WORD], cut),
    second: (w) => run(w, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--apply"]),
    holds: (w, r) => {
      assert.deepEqual(onNames(w, LIVE_STORE), ["mp-attendance"], "the switch the first turned on is switched off with the rollback");
      assert.match(r.out, /3\. Switched off with it, .*: bill-search\n/);
      assert.equal(stored(w, LIVE_STORE, "releases").live, SHA_A);
    },
  }],
  ["release-gate, which reads the version another command just recorded", {
    world() {
      const w = flagsWorld();
      w.local.github.onBranch.push(SHA_B);
      w.local.github.deployments.push({ id: 7, sha: SHA_B, environment: "preprod", created_at: "2026-12-28T10:00:00Z", statuses: ["success", "in_progress"] });
      return w;
    },
    first: (w, cut) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE], cut),
    second: (w) => run(w, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0"]),
    holds: (w, r) => assert.match(r.out, /^b{40} may be released to production as v1\.0\.0$/m),
  }],
];

for (const [name, { world = flagsWorld, first, second, holds }] of AFTER_ANOTHER) {
  test(`${name}, four seconds after a command that wrote and was cut off, works from what that command wrote`, async () => {
    const w = await world();
    // The world is set up on a store that answers at once; from here it answers as documented.
    delayed(w);
    await cutOff(first(w, { cutOff: true }));
    wait(w, 4 * SECONDS);
    const r = await ok(second(w));
    holds(w, r);
    assert.doesNotMatch(r.out, /did not show each other/, "nothing was lost, so nothing is refused or warned of");
  });
}

// --- a write is seen before it is called done --------------------------------------------------

/** Every command that writes to a store, each on a world where it has something to write. */
const WRITERS = [
  ["flags on", () => flagsWorld(), (w, opts) => flags(w, "preprod", "on", named(["bill-search"]), opts), PREPROD_STORE, ["state", "release-notes"]],
  ["flags off", () => flagsWorld({ on: { preprod: ["bill-search"] } }), (w, opts) => flags(w, "preprod", "off", named(["bill-search"]), opts), PREPROD_STORE, ["state", "release-notes"]],
  ["flags off --broken", () => flagsWorld({ on: { production: ["bill-search"] } }), (w, opts) => flags(w, "production", "off", [...named(["bill-search"]), ...BROKEN], opts), LIVE_STORE, ["state", "release-notes"]],
  ["flags release", () => flagsWorld(), (w, opts) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE], opts), PREPROD_STORE, ["releases", "release-notes"]],
  ["flags rolled-back", async () => {
    const w = flagsWorld();
    runs(w, "preprod", SHA_A);
    await ok(flags(w, "preprod", "release", ["--sha", SHA_A, "--note", "a"]));
    runs(w, "preprod", SHA_B);
    await ok(flags(w, "preprod", "release", ["--sha", SHA_B, "--note", "b"]));
    runs(w, "preprod", SHA_A);
    return w;
  }, (w, opts) => flags(w, "preprod", "rolled-back", ["--to", SHA_A], opts), PREPROD_STORE, ["releases", "release-notes"]],
  ["flags before-notes", () => flagsWorld(), (w, opts) => flags(w, "preprod", "before-notes", notes(LINES), opts), PREPROD_STORE, ["releases", "release-notes"]],
  ["flags withdraw-note", async () => {
    const w = flagsWorld();
    await ok(flags(w, "preprod", "release", ["--sha", SHA_B, "--note", PAGE]));
    return w;
  }, (w, opts) => flags(w, "preprod", "withdraw-note", ["--note", PAGE, "--reason", "it was wrong"], opts), PREPROD_STORE, ["releases", "release-notes"]],
  ["flags record-check", () => flagsWorld({ checks: false }), (w, opts) => flags(w, "preprod", "record-check", ["--sha", SHA_B, "--checked", "smoke.py"], opts), PREPROD_STORE, [`checks/${SHA_B}`]],
  ["rollback --broken", async () => {
    const w = flagsWorld();
    await ok(flags(w, "production", "release", ["--sha", SHA_A, ...WORD, "--note", "a", "--flag", "mp-attendance"]));
    w.site.workers.demo = worker([workerVersion("v-b", SHA_B, 2), ...w.site.workers.demo.versions]);
    await ok(flags(w, "production", "release", ["--sha", SHA_B, ...WORD, "--note", "b", "--flag", "bill-search"]));
    return w;
  }, (w, opts) => run(w, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--apply"], opts), LIVE_STORE, ["state", "releases", "release-notes"]],
];
const DONE = /(^|\n)(done|the check of [0-9a-f]{40} is recorded|the (release|rollback) of .* is recorded.*)$/;

for (const [name, world, command, store, keys] of WRITERS) {
  test(`${name} keeps a copy of each document it writes, and says it is done only after the store shows its write`, async () => {
    const w = delayed(await world(), { list: 20 * SECONDS });
    const r = await ok(command(w));
    const entry = lastEntry(w, store);
    assert.deepEqual(entry.wrote, keys, "the log entry names the documents written with it");
    for (const key of keys) {
      const doc = stored(w, store, key);
      assert.equal(doc.entry, entry.id, `"${key}" carries the entry's id`);
      assert.deepEqual(stored(w, store, versionKey(key, entry.id, doc.after)), doc, `and "${key}" has its copy, under a name used once`);
    }
    assert.equal(kvWrites(r).length, 1, "all of it in one request");
    assert.match(r.out, /written\. Waiting for the store to show it/);
    assert.match(r.out, /the store shows it, after (\d+) seconds/);
    assert.ok(r.slept >= 20 * SECONDS && r.slept <= SEEN_WAIT.forMs, `it waited ${r.slept / 1000} seconds`);
    assert.match(r.out, DONE);
    assert.ok(r.out.indexOf("the store shows it") < r.out.search(DONE), "done comes after the store showed it");
  });

  test(`${name} on a store that never shows the write: exit 1 after three minutes, and it does not say done`, async () => {
    const w = delayed(await world(), { read: 3600 * SECONDS });
    const r = await command(w);
    assert.equal(r.code, 1, r.out);
    assert.equal(r.slept, SEEN_WAIT.forMs);
    assert.match(r.out, /✗ it was written, but after 180 seconds the store still does not show "/);
    assert.match(r.out, /written, but not confirmed$/);
    assert.doesNotMatch(r.out, DONE);
    assert.doesNotMatch(r.out, /(pre-prod|live) now: switches on/, "what is on is not stated from a write that was not seen");
    // The write itself was taken: run again, the command has nothing left to do or adds to what is there, and loses nothing.
    assert.ok(lastEntry(w, store).wrote.length > 0);
  });
}

test("an emergency switch-off and a rollback of a broken release print the report the owner is owed before they wait for the store", async () => {
  for (const [name, world, command] of WRITERS.filter(([n]) => n === "flags off --broken" || n === "rollback --broken")) {
    const r = await ok(command(delayed(await world())));
    assert.ok(r.out.indexOf("AFTER-REPORT") > 0 && r.out.indexOf("AFTER-REPORT") < r.out.indexOf("Waiting for the store to show it"), `${name}: ${r.out}`);
  }
});

// --- a re-run -----------------------------------------------------------------------------------

test("a command run again after a refusal, and after a write it did not see, writes what is missing once", async () => {
  const world = delayed(flagsWorld());
  // Refused: live is not running that commit. Nothing is written, and the same command passes once it does.
  const refusedOnce = await flags(world, "preprod", "release", ["--sha", SHA_A, "--note", PAGE]);
  assert.equal(refusedOnce.code, 1);
  assert.deepEqual(kvWrites(refusedOnce), []);
  await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--note", PAGE]));
  assert.deepEqual(stored(world, PREPROD_STORE, "releases").releases.map((r) => r.sha), [SHA_B]);

  // Written, not seen, run again at once: the lines are there already, and none is recorded twice.
  // The key still answers without them, so it is written again and seen before the command is done.
  await cutOff(flags(world, "preprod", "before-notes", notes(LINES), { cutOff: true }));
  const again = await ok(flags(world, "preprod", "before-notes", notes(LINES)));
  assert.match(again.out, /= already recorded: Every state's bills are listed\.\n.*\nnothing to record, but .*"releases".* must be written again/);
  assert.match(again.out, /done$/);
  assert.equal(lastEntry(world, PREPROD_STORE).kind, "rewrite");
  const third = await ok(flags(world, "preprod", "before-notes", notes(LINES)));
  assert.match(third.out, /nothing to record; nothing was written$/);
  assert.deepEqual(kvWrites(third), []);
  const flip = await cutOff(flags(world, "preprod", "on", named(["bill-search"]), { cutOff: true }));
  assert.equal(kvWrites(flip).length, 1);
  const flipAgain = await ok(flags(world, "preprod", "on", named(["bill-search"])));
  assert.match(flipAgain.out, /= bill-search: already on\nnothing to change, but "state", "release-notes" must be written again/);
  assert.match(flipAgain.out, /done$/);
  assert.deepEqual(stored(world, PREPROD_STORE, "releases").before.map((n) => n.note), LINES);
});

// --- two writes that did not see each other ----------------------------------------------------

/**
 * Two places, and two commands within one minute. "there" has just read the store, so its
 * reads answer with that for a minute; and a key written "here" is not in its list for two
 * minutes. `first` runs here, and before it has seen its write `second` runs there: it writes
 * from a copy that does not show the first's write. That is the one case the copies cannot
 * prevent. It is found afterwards, from the names. Returns the two log entries.
 */
async function twoPlaces(world, env, first, second) {
  // What the world was set up with is old: it is listed everywhere.
  delete world.site.kv.made;
  delayed(world, { listElsewhere: 120 * SECONDS });
  world.site.kv.at = "there";
  await ok(run(world, ["flags", "notes", "--env", env]));
  world.site.kv.at = "here";
  await cutOff(first(world, { cutOff: true }));
  wait(world, 4 * SECONDS);
  world.site.kv.at = "there";
  // Whether the second sees the first while it waits is another test's: here it has to have written.
  assert.equal(kvWrites(await second(world)).length, 1);
  wait(world, 120 * SECONDS);
  return logEntries(world, env === "production" ? LIVE_STORE : PREPROD_STORE).slice(-2);
}

test("a record written twice from copies that did not show each other: every command that decides from it refuses and names the lost entry, and --lost goes on", async () => {
  const world = flagsWorld();
  world.local.github.onBranch.push(SHA_B);
  world.local.github.deployments.push({ id: 7, sha: SHA_B, environment: "preprod", created_at: "2026-12-28T10:00:00Z", statuses: ["success", "in_progress"] });
  const [lost, kept] = await twoPlaces(world, "preprod",
    (w, cut) => flags(w, "preprod", "before-notes", notes(LINES), cut),
    (w) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]));
  assert.equal(lost.kind, "before-notes");
  assert.equal(stored(world, PREPROD_STORE, "releases").before, undefined, "the fault of 2026-12-29, made on purpose: the record lost the lines");

  const REFUSES = new RegExp(`pre-prod's release record \\(the store's "releases"\\) was written twice from copies that did not show each other, so not every write is in it\\. The store holds what log entry ${kept.id} wrote\\. Not in it: what ${lost.id} wrote`);
  const before = JSON.stringify(world.site.kv.values);
  for (const refused of [
    await flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", "Another line."]),
    await flags(world, "preprod", "before-notes", notes(LINES)),
    await flags(world, "preprod", "withdraw-note", ["--note", PAGE, "--reason", "it was wrong"]),
    await flags(world, "preprod", "rolled-back", ["--to", SHA_B]),
  ]) {
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, REFUSES);
    assert.match(refused.out, new RegExp(`with --lost ${lost.id}: it goes on from the store as it is, and that entry is not asked about again\\. Nothing was written`));
    assert.match(refused.out, new RegExp(`  ${lost.id}  before-notes  by first-mate\\n\\s+from before the first version: Every state's bills are listed\\.`), "the lost entry is printed, as flags log prints it");
  }
  assert.equal(JSON.stringify(world.site.kv.values), before, "none of them wrote");

  // The gate does not pass a record that is not whole; the commands that show still show, and say so.
  const gate = await run(world, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0"]);
  assert.equal(gate.code, 1, gate.out);
  assert.match(gate.out, /✗ pre-prod's release record could not be read, so whether b{40} may be v1\.0\.0 is not known: pre-prod's release record \(the store's "releases"\) was written twice/);
  const shown = await servedNotes(world, "preprod");
  assert.match(shown.out, /^! pre-prod's release record \(the store's "releases"\) was written twice/m);
  assert.deepEqual(shown.notes.entries.map((e) => e.note), [PAGE]);
  // A flip is not stopped by a record that is not whole.
  await ok(flags(world, "preprod", "on", named(["bill-search"])));

  // Recorded again, knowingly.
  const again = await ok(flags(world, "preprod", "before-notes", [...notes(LINES), "--lost", lost.id]));
  assert.match(again.out, new RegExp(`went on without what ${lost.id} wrote`));
  const entry = lastEntry(world, PREPROD_STORE);
  assert.deepEqual(entry.lost, [lost.id]);
  assert.deepEqual(stored(world, PREPROD_STORE, lostKey("releases", lost.id, entry.id)), { version: 1, key: "releases", lost: lost.id, by: entry.id });
  const record = stored(world, PREPROD_STORE, "releases");
  assert.deepEqual(record.before.map((n) => n.note), LINES);
  assert.equal(record.releases[0].version, "v1.0.0");

  // It is not asked about again.
  const next = await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", "Another line."]));
  assert.doesNotMatch(next.out, /did not show each other/);
  await ok(run(world, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0"]));
  assert.doesNotMatch((await servedNotes(world, "preprod")).out, /^!/m);
});

test("switch states written twice from copies that did not show each other: a flip refuses, the emergency switch-off included, until it is run with --lost", async () => {
  const world = flagsWorld({ on: { production: ["mp-attendance"] } });
  const [off, on] = await twoPlaces(world, "production",
    (w, cut) => flags(w, "production", "off", [...named(["mp-attendance"]), ...BROKEN], cut),
    (w) => flags(w, "production", "on", [...named(["bill-search"]), ...WORD]));
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search", "mp-attendance"], "the switch-off was lost: the second command did not see it");

  const status = await ok(run(world, ["flags", "status", "--env", "production"]));
  assert.match(status.out, new RegExp(`^! live's switch states \\(the store's "state"\\) were written twice from copies that did not show each other, so not every write is in them\\. The store holds what log entry ${on.id} wrote\\. Not in it: what ${off.id} wrote\\. This command goes by the store as it is; one that decides from it refuses until a command is run with --lost ${off.id}$`, "m"));
  const refused = await flags(world, "production", "off", [...named(["bill-search"]), ...BROKEN]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, new RegExp(`with --lost ${off.id}`));
  assert.match(refused.out, new RegExp(`  ${off.id}  emergency-off  by first-mate\\n\\s+mp-attendance: on → off`), "it prints what was lost: a switch-off");
  assert.deepEqual(kvWrites(refused), []);

  // The operator reads that the switch-off of mp-attendance is what is missing, and switches it off again.
  await ok(flags(world, "production", "off", [...named(["mp-attendance"]), ...BROKEN, "--lost", off.id]));
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search"]);
  const after = await ok(run(world, ["flags", "status", "--env", "production"]));
  assert.doesNotMatch(after.out, /^!/m);
});

test("rollback --broken on switch states written twice: the Workers go back all the same, and the same command with --lost switches off and records", async () => {
  const world = flagsWorld();
  await ok(flags(world, "production", "release", ["--sha", SHA_A, ...WORD, "--note", "MP pages open for every seat.", "--flag", "mp-attendance"]));
  world.site.workers.demo = worker([workerVersion("v-b", SHA_B, 2), ...world.site.workers.demo.versions]);
  await ok(flags(world, "production", "release", ["--sha", SHA_B, ...WORD, "--note", "Faster first load."]));
  const [lost] = await twoPlaces(world, "production",
    (w, cut) => flags(w, "production", "on", [...named(["bill-search"]), ...WORD], cut),
    (w) => flags(w, "production", "on", [...named(["mp-attendance-chart"]), ...WORD]));
  assert.deepEqual(onNames(world, LIVE_STORE), ["mp-attendance", "mp-attendance-chart"]);
  const rollback = (extra = []) => run(world, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--apply", ...extra]);

  const first = await rollback();
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /\+ Worker "demo" now serves version v-live \(a{40}\)/, "the Workers never wait for the store");
  assert.match(first.out, /Switches: unknown, the switch store could not be read: live's switch states \(the store's "state"\) were written twice/);
  assert.match(first.out, new RegExp(`  ${lost.id}  flip  by first-mate\\n\\s+bill-search: off → on`));
  assert.match(first.out, new RegExp(`run the same command again: portfolio-app rollback --env production --to a{40} --broken "<what broke>" --seen <what showed it> --by "first-mate" --apply --lost ${lost.id}\\n`));
  assert.deepEqual(kvWrites(first), [], "nothing is written to the store");

  const second = await ok(rollback(["--lost", lost.id]));
  assert.match(second.out, /1\. Finished at .* an earlier run had already rolled live back to a{40}\./);
  assert.deepEqual(onNames(world, LIVE_STORE), ["mp-attendance"], "what was turned on since that version is switched off");
  assert.deepEqual(lastEntry(world, LIVE_STORE).lost, [lost.id]);
  assert.match(second.out, /done$/);
});

test("release notes written twice from copies that did not show each other stop nothing: they are worked out again at the next write", async () => {
  const world = flagsWorld();
  delayed(world, { listElsewhere: 120 * SECONDS });
  world.site.kv.at = "there";
  // Only the notes were read there: they still read as missing, and their copy is not listed. The states are read fresh.
  const { fetch } = flagsFetch(world.site);
  await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${PREPROD_STORE}/values/release-notes`, { headers: { Authorization: `Bearer ${DEPLOY_TOKEN}` } });
  world.site.kv.at = "here";
  await cutOff(flags(world, "preprod", "on", named(["bill-search"]), { cutOff: true }));
  world.site.kv.at = "there";
  const second = await flags(world, "preprod", "on", named(["mp-attendance"]));
  assert.equal(second.code, 1, second.out);
  assert.match(second.out, /did not see each other.*Run the same command again: it works the release notes out again from both/, "the second finds the other while it waits, and says so");
  wait(world, 120 * SECONDS);
  const doc = stored(world, PREPROD_STORE, "release-notes");
  assert.deepEqual(doc.entries.map((e) => e.flag).sort(), ["bill-search", "mp-attendance"], "the notes are worked out from the states, so both lines are there");
  const names = Object.keys(world.site.kv.values[PREPROD_STORE]).filter((k) => k.startsWith(versionsOf("release-notes")));
  assert.equal(readChain("release-notes", names).heads.length, 2, "though the two copies did not see each other");
  const next = await ok(flags(world, "preprod", "on", named(["mp-attendance-chart"])));
  assert.match(next.out, /^! pre-prod's release notes \(the store's "release-notes"\) were written twice/m);
  const after = Object.keys(world.site.kv.values[PREPROD_STORE]).filter((k) => k.startsWith(versionsOf("release-notes")));
  assert.equal(readChain("release-notes", after).heads.length, 1, "the next write answers it");
  assert.doesNotMatch((await ok(flags(world, "preprod", "off", named(["mp-attendance-chart"])))).out, /^!/m);
});

// --- a write the store took in part --------------------------------------------------------------

const PARTLY = [
  ["flags off --broken", async () => {
    const w = flagsWorld();
    await ok(flags(w, "production", "on", [...named(["bill-search"]), ...WORD]));
    return w;
  }, "state", LIVE_STORE,
    (w) => flags(w, "production", "off", [...named(["bill-search"]), ...BROKEN]),
    (w, r) => {
      assert.deepEqual(onNames(w, LIVE_STORE), []);
      assert.match(r.out, /AFTER-REPORT[^]*1\. Switched off at .*: bill-search\n/, "the report, which the first run never printed");
    }],
  ["flags on", () => flagsWorld(), "release-notes", PREPROD_STORE,
    (w) => flags(w, "preprod", "on", named(["bill-search"])),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "release-notes").entries.map((e) => e.flag), ["bill-search"])],
  ["flags before-notes", () => flagsWorld(), "releases", PREPROD_STORE,
    (w) => flags(w, "preprod", "before-notes", notes(LINES)),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "releases").before.map((n) => n.note), LINES)],
  ["flags release", () => flagsWorld(), "release-notes", PREPROD_STORE,
    (w) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "release-notes").entries.map((e) => e.note), [PAGE])],
  ["flags withdraw-note", async () => {
    const w = flagsWorld();
    await ok(flags(w, "preprod", "release", ["--sha", SHA_B, "--note", PAGE]));
    return w;
  }, "release-notes", PREPROD_STORE,
    (w) => flags(w, "preprod", "withdraw-note", ["--note", PAGE, "--reason", "it was wrong"]),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "release-notes").entries, [])],
  ["flags rolled-back", async () => {
    const w = flagsWorld();
    runs(w, "preprod", SHA_A);
    await ok(flags(w, "preprod", "release", ["--sha", SHA_A, "--note", "a"]));
    runs(w, "preprod", SHA_B);
    await ok(flags(w, "preprod", "release", ["--sha", SHA_B, "--note", "b"]));
    runs(w, "preprod", SHA_A);
    return w;
  }, "release-notes", PREPROD_STORE,
    (w) => flags(w, "preprod", "rolled-back", ["--to", SHA_A]),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "release-notes").entries.map((e) => e.note), ["a"])],
  ["rollback --broken", async () => {
    const w = flagsWorld();
    await ok(flags(w, "production", "release", ["--sha", SHA_A, ...WORD, "--note", "a"]));
    w.site.workers.demo = worker([workerVersion("v-b", SHA_B, 2), ...w.site.workers.demo.versions]);
    await ok(flags(w, "production", "release", ["--sha", SHA_B, ...WORD, "--note", "b", "--flag", "bill-search"]));
    return w;
  }, "state", LIVE_STORE,
    (w) => run(w, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--apply"]),
    (w) => assert.deepEqual(onNames(w, LIVE_STORE), [])],
  ["flags on, on a store v8 wrote", async () => {
    const w = flagsWorld();
    await ok(flags(w, "preprod", "on", named(["mp-attendance"])));
    asWrittenBefore(w, PREPROD_STORE);
    return w;
  }, "release-notes", PREPROD_STORE,
    (w) => flags(w, "preprod", "on", named(["bill-search"])),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "release-notes").entries.map((e) => e.flag).sort(), ["bill-search", "mp-attendance"]),
    "\"release-notes\" was last written by an older version of the tool"],
  ["flags withdraw-note, on a store v8 wrote", async () => {
    const w = flagsWorld();
    await ok(flags(w, "preprod", "release", ["--sha", SHA_B, "--note", PAGE]));
    asWrittenBefore(w, PREPROD_STORE);
    return w;
  }, "release-notes", PREPROD_STORE,
    (w) => flags(w, "preprod", "withdraw-note", ["--note", PAGE, "--reason", "it was wrong"]),
    (w) => assert.deepEqual(stored(w, PREPROD_STORE, "release-notes").entries, []),
    "\"release-notes\" was last written by an older version of the tool"],
];

for (const [name, world, key, store, command, holds, says = `the store's "${key}" does not hold the newest write`] of PARTLY) {
  test(`${name}, when the store took the write but for "${key}": the views say the key is older, and the same command run again writes it`, async () => {
    const w = await world();
    const env = store === LIVE_STORE ? "production" : "preprod";
    w.site.kvUnsuccessful = [key];
    const refused = await command(w);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, new RegExp(`the store did not take "${key}"`));
    delete w.site.kvUnsuccessful;
    delayed(w);

    const shown = await ok(run(w, ["flags", key === "state" ? "status" : "notes", "--env", env]));
    assert.match(shown.out, new RegExp(`^! .*${says}`, "m"));

    const again = await ok(command(w));
    holds(w, again);
    assert.equal(stored(w, store, key).entry, lastEntry(w, store).id, "the key holds the newest write");
    wait(w, 60 * SECONDS);
    assert.doesNotMatch((await ok(run(w, ["flags", key === "state" ? "status" : "notes", "--env", env]))).out, /does not hold the newest write/);
  });
}

test("a copy the store did not take is written with the next write, so the list has no gap", async () => {
  const world = flagsWorld();
  await ok(flags(world, "preprod", "on", named(["mp-attendance"])));
  const id = "2027-01-20T12:00:00Z-000000ff";
  const values = world.site.kv.values[PREPROD_STORE];
  const doc = { ...stored(world, PREPROD_STORE, "state"), after: stored(world, PREPROD_STORE, "state").entry, entry: id };
  values.state = JSON.stringify(doc);
  const again = await ok(flags(world, "preprod", "on", named(["mp-attendance"])));
  assert.match(again.out, /nothing to change, but "state" must be written again/);
  assert.deepEqual(stored(world, PREPROD_STORE, versionKey("state", id, doc.after)), doc);
  await ok(flags(world, "preprod", "on", named(["bill-search"])));
});

// --- a copy the store never takes ---------------------------------------------------------------

/** Runs `command` twice while the store refuses the copy of `key` that the first run makes, both times. Returns that entry's id, the gap. */
async function refusedTwice(world, store, key, command) {
  const listed = Object.keys(world.site.kv.values[store]);
  // The name of the copy is not known before the run: whatever new copy of the key comes first is refused, and refused again.
  let name = null;
  Object.defineProperty(world.site, "kvUnsuccessful", { configurable: true, value: { includes(asked) {
    if (name === null && asked.startsWith(versionsOf(key)) && !listed.includes(asked)) name = asked;
    return asked === name;
  } } });
  for (const _ of [1, 2]) assert.match((await command(world)).out, /the store did not take "versions\//);
  delete world.site.kvUnsuccessful;
  return name.slice(versionsOf(key).length).split("~")[0];
}

const WENT_ON = (id) => new RegExp(`went on not knowing whether what ${id} wrote is in the store`);
const INCOMPLETE = /list of the copies of .* is incomplete/;

test("switch states whose copy was refused twice: an emergency switch-off goes on after one wait, says so and records it, and no command meets the gap again", async () => {
  const world = flagsWorld();
  await ok(flags(world, "production", "on", [...named(["bill-search", "mp-attendance"]), ...WORD]));
  const gap = await refusedTwice(world, LIVE_STORE, "state", (w) => flags(w, "production", "off", [...named(["bill-search"]), ...BROKEN]));

  const refused = await flags(world, "production", "off", [...named(["mp-attendance"]), ...WORD]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, INCOMPLETE);
  assert.match(refused.out, new RegExp(`--lost ${gap} goes on from what`));
  assert.deepEqual(kvWrites(refused), []);

  const off = await ok(flags(world, "production", "off", [...named(["mp-attendance"]), ...BROKEN]));
  assert.equal(off.slept, SEEN_WAIT.forMs);
  assert.match(off.out, /^! .*is incomplete.*an emergency does not stop for this$/m);
  assert.match(off.out, WENT_ON(gap));
  assert.ok(lastEntry(world, LIVE_STORE).unsure.includes(gap));
  assert.deepEqual(onNames(world, LIVE_STORE), []);
  const next = await ok(flags(world, "production", "on", [...named(["mp-attendance"]), ...WORD]));
  assert.equal(next.slept, 0);
  assert.doesNotMatch(next.out, /^!/m);
});

test("switch states whose copy was refused twice: any other command goes on with --lost, once", async () => {
  const world = flagsWorld();
  await ok(flags(world, "preprod", "on", named(["bill-search"])));
  const gap = await refusedTwice(world, PREPROD_STORE, "state", (w) => flags(w, "preprod", "on", named(["mp-attendance"])));
  assert.equal((await flags(world, "preprod", "on", named(["mp-attendance-chart"]))).code, 1);
  const answered = await ok(flags(world, "preprod", "on", [...named(["mp-attendance-chart"]), "--lost", gap]));
  assert.match(answered.out, WENT_ON(gap));
  assert.deepEqual(onNames(world, PREPROD_STORE), ["bill-search", "mp-attendance", "mp-attendance-chart"]);
  const next = await ok(flags(world, "preprod", "off", named(["bill-search"])));
  assert.equal(next.slept, 0);
  assert.doesNotMatch(next.out, /^!/m);
});

for (const emergency of [false, true]) {
  test(`a gap in the copies, then a write by an older version of the tool: ${emergency ? "an emergency switch-off" : "a command with --lost"} goes on from that write, and says and records that no copy is known to be in it`, async () => {
    const world = flagsWorld();
    await ok(flags(world, "production", "on", [...named(["mp-attendance"]), ...WORD]));
    const [first] = logEntries(world, LIVE_STORE);
    const gap = await refusedTwice(world, LIVE_STORE, "state", (w) => flags(w, "production", "on", [...named(["mp-attendance-chart"]), ...WORD]));
    const newest = stored(world, LIVE_STORE, "state").entry;
    const older = { version: 1, flags: { "bill-search": { on: true, since: "2027-01-20T12:10:00Z", entry: "2027-01-20T12:10:00Z-0000beef" }, "mp-attendance": { on: true, since: "2027-01-20T12:10:00Z", entry: "2027-01-20T12:10:00Z-0000beef" } }, updated: "2027-01-20T12:10:00Z" };
    world.site.kv.values[LIVE_STORE].state = JSON.stringify(older);
    const off = (why, extra = []) => flags(world, "production", "off", [...named(["mp-attendance"]), ...why, ...extra]);
    const SAYS = new RegExp(`The store's "state" carries no entry id; whether what ${first.id} and ${newest} wrote is in it is not known`);
    const FALSE = /holds what log entry|goes on from what \d{4}-/;

    if (!emergency) {
      const refused = await off(WORD);
      assert.equal(refused.code, 1, refused.out);
      assert.match(refused.out, SAYS);
      assert.match(refused.out, new RegExp(`--lost ${gap} goes on from what the store's "state" holds`));
      assert.doesNotMatch(refused.out, FALSE);
      assert.deepEqual(kvWrites(refused), []);
    }
    const went = await ok(emergency ? off(BROKEN) : off(WORD, ["--lost", gap]));
    assert.match(went.out, SAYS);
    assert.doesNotMatch(went.out, FALSE);
    assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search"], "the older tool's write is what it went on from");
    assert.deepEqual([...lastEntry(world, LIVE_STORE).unsure].sort(), [first.id, gap, newest].sort());
    const next = await ok(flags(world, "production", "off", [...named(["bill-search"]), ...WORD]));
    assert.equal(next.slept, 0);
    assert.doesNotMatch(next.out, /^!/m);
  });
}

test("a gap in the copies and no key: the message says the key is absent, and --lost goes on from the latest copy", async () => {
  const world = flagsWorld();
  await ok(flags(world, "preprod", "on", named(["bill-search"])));
  const gap = await refusedTwice(world, PREPROD_STORE, "state", (w) => flags(w, "preprod", "on", named(["mp-attendance"])));
  delete world.site.kv.values[PREPROD_STORE].state;
  const refused = await flags(world, "preprod", "off", named(["bill-search"]));
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, new RegExp(`The store has no "state".*--lost ${gap} goes on from the latest copy that is listed`));
  assert.doesNotMatch(refused.out, /holds what log entry/);
  await ok(flags(world, "preprod", "off", [...named(["bill-search"]), "--lost", gap]));
  assert.deepEqual(onNames(world, PREPROD_STORE), ["mp-attendance"]);
});

test("rollback --broken on switch states and a record whose copies were refused twice: it switches off and records", async () => {
  for (const key of ["state", "releases"]) {
    const world = flagsWorld();
    await ok(flags(world, "production", "release", ["--sha", SHA_A, ...WORD, "--note", "a"]));
    world.site.workers.demo = worker([workerVersion("v-b", SHA_B, 2), ...world.site.workers.demo.versions]);
    await ok(flags(world, "production", "release", ["--sha", SHA_B, ...WORD, "--note", "b"]));
    const gap = await refusedTwice(world, LIVE_STORE, key, (w) => flags(w, "production", "release", ["--sha", SHA_B, ...WORD, "--note", "c", "--flag", "bill-search"]));
    const r = await ok(run(world, ["rollback", "--env", "production", "--to", SHA_A, ...BROKEN, "--by", "first-mate", "--apply"]));
    assert.match(r.out, WENT_ON(gap));
    assert.deepEqual(onNames(world, LIVE_STORE), []);
    assert.equal(stored(world, LIVE_STORE, "releases").live, SHA_A);
  }
});

test("a release record whose copy was refused twice: the gate goes on with --lost and writes nothing; a command that writes records the answer, and the gate then passes by itself", async () => {
  const world = flagsWorld();
  world.local.github.onBranch.push(SHA_B);
  world.local.github.deployments.push({ id: 7, sha: SHA_B, environment: "preprod", created_at: "2026-12-28T10:00:00Z", statuses: ["success", "in_progress"] });
  await ok(flags(world, "preprod", "before-notes", notes([LINES[0]])));
  const release = (w, extra = []) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE, ...extra]);
  const gap = await refusedTwice(world, PREPROD_STORE, "releases", (w) => release(w));
  const gate = (extra = []) => run(world, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0", ...extra]);
  const refused = await gate();
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, new RegExp(`--lost ${gap}`));
  assert.deepEqual(kvWrites(await ok(gate(["--lost", gap]))), []);

  assert.equal((await release(world)).code, 1);
  assert.match((await ok(flags(world, "preprod", "before-notes", [...notes([LINES[0]]), "--lost", gap]))).out, WENT_ON(gap));
  const record = stored(world, PREPROD_STORE, "releases");
  assert.deepEqual([record.before.map((n) => n.note), record.releases[0].version], [[LINES[0]], "v1.0.0"]);
  assert.equal((await ok(gate())).slept, 0);
  assert.equal((await ok(release(world))).slept, 0);
});

test("--lost on the gate does not go past a write that was lost", async () => {
  const world = flagsWorld();
  const [lost] = await twoPlaces(world, "preprod",
    (w, cut) => flags(w, "preprod", "before-notes", notes(LINES), cut),
    (w) => flags(w, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]));
  const gate = await run(world, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0", "--lost", lost.id]);
  assert.equal(gate.code, 1);
  assert.match(gate.out, /did not show each other/);
});

test("release notes whose copy was refused twice stop nothing: the next write works them out, records the gap and is confirmed", async () => {
  const world = flagsWorld();
  await ok(flags(world, "preprod", "on", named(["bill-search"])));
  const gap = await refusedTwice(world, PREPROD_STORE, "release-notes", (w) => flags(w, "preprod", "on", named(["mp-attendance"])));
  const r = await ok(flags(world, "preprod", "on", named(["mp-attendance-chart"])));
  assert.match(r.out, INCOMPLETE);
  assert.match(r.out, WENT_ON(gap));
  assert.deepEqual(stored(world, PREPROD_STORE, "release-notes").entries.map((e) => e.flag).sort(), ["bill-search", "mp-attendance", "mp-attendance-chart"]);
  const next = await ok(flags(world, "preprod", "off", named(["bill-search"])));
  assert.equal(next.slept, 0);
  assert.doesNotMatch(next.out, /^!/m);
});

test("three documents an older version wrote over: an emergency switch-off waits once for all of them", async () => {
  const world = flagsWorld();
  await ok(flags(world, "production", "release", ["--sha", SHA_A, ...WORD, "--note", PAGE, "--flag", "bill-search"]));
  const values = world.site.kv.values[LIVE_STORE];
  for (const key of ["state", "releases", "release-notes"]) {
    const { entry: _entry, after: _after, ...doc } = JSON.parse(values[key]);
    values[key] = JSON.stringify(doc);
  }
  const r = await ok(flags(world, "production", "off", [...named(["bill-search"]), ...BROKEN]));
  assert.equal(r.slept, SEEN_WAIT.forMs);
  assert.deepEqual(onNames(world, LIVE_STORE), []);
});

// --- --lost, when nothing else changes ----------------------------------------------------------

test("the same switch-off from two machines: --lost is recorded though the switch is off already, and no command refuses after it", async () => {
  const world = flagsWorld({ on: { production: ["mp-attendance"] } });
  const off = (w, cut) => flags(w, "production", "off", [...named(["mp-attendance"]), ...BROKEN], cut);
  const [lost] = await twoPlaces(world, "production", off, off);
  assert.equal((await off(world)).code, 1);
  const answered = await ok(flags(world, "production", "off", [...named(["mp-attendance"]), ...BROKEN, "--lost", lost.id]));
  assert.match(answered.out, new RegExp(`went on without what ${lost.id} wrote`));
  assert.deepEqual(lastEntry(world, LIVE_STORE).lost, [lost.id]);
  assert.match((await ok(off(world))).out, /nothing to change; nothing was written$/);
});

test("the same lines recorded from two machines: before-notes with --lost records the answer, and the gate no longer refuses for it", async () => {
  const world = flagsWorld();
  const record = (w, cut) => flags(w, "preprod", "before-notes", notes(LINES), cut);
  const [lost] = await twoPlaces(world, "preprod", record, record);
  assert.equal((await record(world)).code, 1);
  await ok(flags(world, "preprod", "before-notes", [...notes(LINES), "--lost", lost.id]));
  assert.match((await ok(record(world))).out, /nothing to record; nothing was written$/);
  assert.deepEqual(stored(world, PREPROD_STORE, "releases").before.map((n) => n.note), LINES);
});

test("--lost for the switch states on a command that does not turn a switch is recorded with its write", async () => {
  const world = flagsWorld({ on: { production: ["mp-attendance"] } });
  const off = (w, cut) => flags(w, "production", "off", [...named(["mp-attendance"]), ...BROKEN], cut);
  const [lost] = await twoPlaces(world, "production", off, off);
  await ok(flags(world, "production", "before-notes", [...notes(LINES), ...WORD, "--lost", lost.id]));
  const entry = lastEntry(world, LIVE_STORE);
  assert.deepEqual([entry.kind, entry.lost], ["before-notes", [lost.id]]);
  assert.ok(entry.wrote.includes("state"));
  assert.match((await ok(off(world))).out, /nothing was written$/);
});

// --- another write seen while waiting, and a list that is behind --------------------------------

test("a release that did not see lines recorded four seconds before: it finds them while it waits, names the entry, and does not say it is recorded", async () => {
  const world = delayed(flagsWorld(), { list: 20 * SECONDS });
  await cutOff(flags(world, "preprod", "before-notes", notes(LINES), { cutOff: true }));
  const [first] = logEntries(world, PREPROD_STORE);
  wait(world, 4 * SECONDS);
  const r = await flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`✗ it was written, but what ${first.id} wrote and this write did not see each other`));
  assert.match(r.out, /from before the first version: Every state's bills are listed\./);
  assert.match(r.out, /written, but not confirmed$/);
  assert.doesNotMatch(r.out, /is recorded as/);
});

/** A record written three times here, and read at a place whose list shows the first copy and the last. */
async function listWithAGap(listedAfter) {
  const world = flagsWorld();
  world.local.github.onBranch.push(SHA_B);
  world.local.github.deployments.push({ id: 7, sha: SHA_B, environment: "preprod", created_at: "2026-12-28T10:00:00Z", statuses: ["success", "in_progress"] });
  await ok(flags(world, "preprod", "before-notes", notes([LINES[0]])));
  delayed(world, { listElsewhere: listedAfter });
  wait(world, listedAfter);
  await ok(flags(world, "preprod", "before-notes", notes([LINES[1]])));
  await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]));
  world.site.kv.at = "there";
  return world;
}

test("release-gate where the list is behind the key: it lists again, and passes once the list is whole", async () => {
  const world = await listWithAGap(150 * SECONDS);
  const gate = await ok(run(world, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0"]));
  assert.ok(gate.slept > 0);
  assert.doesNotMatch(gate.out, /did not show each other/);
});

test("a list that stays behind is called incomplete, never a lost write", async () => {
  const world = await listWithAGap(3600 * SECONDS);
  const gate = await run(world, ["release-gate", "--sha", SHA_B, "--version", "v1.0.0"]);
  assert.equal(gate.code, 1, gate.out);
  assert.match(gate.out, /the store's list of the copies of pre-prod's release record is incomplete.*nothing is known to be lost.*Run the command again in a few minutes/);
  assert.doesNotMatch(gate.out, /did not show each other/);
  assert.match(gate.out, new RegExp(`--lost ${logEntries(world, PREPROD_STORE)[1].id} goes on from`));
  const shown = await servedNotes(world, "preprod");
  assert.match(shown.out, /^! the store's list of the copies of pre-prod's release record is incomplete/m);
  assert.doesNotMatch(shown.out, /did not show each other|--lost/);
  assert.deepEqual(shown.notes.entries.map((e) => e.note), [PAGE]);
});

// --- a store written before the tool kept copies -----------------------------------------------

test("a store written before the copies is read as it is, and its first write here starts the copies", async () => {
  const world = flagsWorld();
  await ok(flags(world, "preprod", "before-notes", notes(LINES)));
  await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", PAGE]));
  await ok(flags(world, "preprod", "withdraw-note", ["--note", LINES[1], "--reason", "it was wrong"]));
  await ok(flags(world, "preprod", "on", named(["bill-search"])));
  asWrittenBefore(world, PREPROD_STORE);
  const whole = JSON.stringify(world.site.kv.values[PREPROD_STORE]);

  const read = await ok(run(world, ["flags", "notes", "--env", "preprod"]));
  assert.doesNotMatch(read.out, /^!/m);
  assert.equal(JSON.stringify(world.site.kv.values[PREPROD_STORE]), whole, "a command that shows writes nothing");
  const first = await ok(flags(world, "preprod", "release", ["--sha", SHA_B, "--version", "v1.0.0", "--note", "Another line."]));
  assert.ok(first.http.calls.every((c) => !/\/keys\?prefix=log/.test(c.url)), "the log is not read for it");
  const entry = lastEntry(world, PREPROD_STORE);
  assert.deepEqual(Object.keys(world.site.kv.values[PREPROD_STORE]).filter((k) => k.startsWith("versions/")).sort(),
    [versionKey("release-notes", entry.id, null), versionKey("releases", entry.id, null)], "each copy is the first of its key");
  assert.deepEqual(stored(world, PREPROD_STORE, "state").entry, undefined, "a key this command did not write is as it was");
});

// --- two versions of the tool on one store ------------------------------------------------------

test("a key written by an older version of the tool after this one wrote it: this one waits to be sure, then goes by the key and says so", async () => {
  const world = delayed(flagsWorld());
  await ok(flags(world, "preprod", "on", named(["bill-search"])));
  // The older tool: it reads the key, and writes it back without an entry id and without a copy.
  wait(world, 300 * SECONDS);
  const values = world.site.kv.values[PREPROD_STORE];
  values.state = JSON.stringify({ version: 1, flags: { "bill-search": { on: false, since: "2027-01-20T12:10:00Z", entry: "2027-01-20T12:10:00Z-0000beef" } }, updated: "2027-01-20T12:10:00Z" });

  const r = await ok(flags(world, "preprod", "on", named(["mp-attendance"])));
  assert.match(r.out, /^! pre-prod's switch states: the store's "state" carries no entry id, though this tool has written it since\. Waiting up to 180 seconds/m);
  assert.match(r.out, /^! pre-prod's switch states: the store's "state" was last written by an older version of the tool, or by hand\. This command goes by it as it is/m);
  assert.deepEqual(onNames(world, PREPROD_STORE), ["mp-attendance"], "the older tool's switch-off is kept: it is not undone from this tool's own copy");
});

test("the first write of this version over an older key: a read that still answers with the older key is told from a write by an older tool", async () => {
  const world = flagsWorld({ on: { preprod: ["mp-attendance"] } });
  delayed(world);
  await cutOff(flags(world, "preprod", "on", named(["bill-search"]), { cutOff: true }));
  wait(world, 4 * SECONDS);
  // The key still reads as the seeded, older document, with no entry id; the copy is listed.
  const r = await ok(flags(world, "preprod", "off", named(["mp-attendance"])));
  assert.match(r.out, /Waiting up to 180 seconds to tell an older copy from a write by an older version of the tool/);
  assert.doesNotMatch(r.out, /was last written by an older version of the tool/);
  assert.deepEqual(onNames(world, PREPROD_STORE), ["bill-search"]);
});

// --- the names say which copy is the newest ----------------------------------------------------

test("the newest copy is the one no other was written from, whatever the clocks of the machines that wrote them said", () => {
  const [a, b, c, d] = ["2027-01-20T12:00:00Z-0000000a", "2027-01-20T11:59:00Z-0000000b", "2027-01-20T12:00:30Z-0000000c", "2027-01-20T11:00:00Z-0000000d"];
  const names = (...pairs) => pairs.map(([id, after]) => versionKey("state", id, after));
  // b was written from a by a machine whose clock is a minute behind: it is still the newest.
  assert.deepEqual(readChain("state", names([a, null], [b, a])).heads, [b]);
  assert.deepEqual(readChain("state", names([a, null], [b, a], [c, b], [d, c])).heads, [d]);
  // c and b were both written from a.
  assert.deepEqual(readChain("state", names([a, null], [b, a], [c, a])).heads, [b, c]);
  // d went on from c knowing that b's write is not in it.
  assert.deepEqual(readChain("state", [...names([a, null], [b, a], [c, a], [d, c]), lostKey("state", b, d)]).heads, [d]);
  // Without that word b stays one of the newest for good, however many writes follow c.
  assert.deepEqual(readChain("state", names([a, null], [b, a], [c, a], [d, c])).heads, [b, d].sort());
  // The key itself may carry a write whose copy is not listed yet.
  assert.deepEqual(readChain("state", names([a, null]), [{ id: b, after: a }]).heads, [b]);
  // c was written from b, whose copy is not listed: the list is behind, and a is no lost write.
  assert.deepEqual(readChain("state", names([a, null], [c, b])).gaps, [b]);
  assert.deepEqual(readChain("state", names([a, null], [b, a], [c, b])).gaps, []);
  assert.deepEqual(readChain("state", ["versions/state/not-an-entry~0", "versions/state-other/x"]).heads, []);
});

test("a document is not written by a command that did not read it", () => {
  const docs = openStore({}, LIVE_STORE, { environment: "production", sleep: async () => {} });
  assert.throws(() => docs.pairs("state", { version: 1, flags: {} }, "2027-01-20T12:00:00Z-0000000a"), /"state" is written without having been read by this command/);
});

test("--lost takes the id of a log entry and nothing else", async () => {
  const r = await flags(flagsWorld(), "preprod", "on", [...named(["bill-search"]), "--lost", "the last one"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /--lost is the id of a log entry, as "flags log" prints it: got "the last one"/);
  assert.deepEqual(kvWrites(r), []);
});
