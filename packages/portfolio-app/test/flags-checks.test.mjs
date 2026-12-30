// The recorded check before a live turn-on: `flags record-check` on pre-prod, and what
// `flags on`, `flags release` and `flags rolled-back` refuse in live without one. Every run
// goes through `main` against a fake account; nothing here reaches Cloudflare.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { checkWith, requiredChecks } from "../skills/portfolio-app/scripts/lib/flags-checks.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { SHA_A, SHA_B, worker, workerVersion } from "./preprod-helpers.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, cli, cloneOf, flagsJson, flagsWorld, isWrite, logEntries, seedCheck, stored, writeConfig } from "./flags-helpers.mjs";

const WORD = "turn on mp-attendance";
const SHA_C = "c".repeat(40);
const run = (world, argv, opts) => cli(main, world, [...argv, "--repo", REPO, "--clone", cloneOf(), "--config", writeConfig()], opts);
const on = (world, env, names, extra = []) => run(world, ["flags", "on", "--env", env, ...names.flatMap((n) => ["--flag", n]), "--by", "first-mate", ...extra]);
const record = (world, sha, extra = []) => run(world, ["flags", "record-check", "--env", "preprod", "--sha", sha, "--by", "first-mate", "--checked", "smoke.py and the page sweep", ...extra]);
const onNames = (world, store) => Object.entries(stored(world, store, "state")?.flags ?? {}).filter(([, f]) => f.on).map(([n]) => n).sort();
const kvWrites = (r) => r.http.calls.filter((c) => isWrite(c) && /\/storage\/kv\//.test(c.url));
const ok = async (running) => { const r = await running; assert.equal(r.code, 0, r.out); return r; };
/** Pre-prod and live both on SHA_A: the commit a check is made on is the one live runs. */
function sameCommitWorld(opts = {}) {
  const world = flagsWorld({ checks: false, ...opts });
  world.site.workers["demo-preprod"] = worker([workerVersion("v-pre", SHA_A)]);
  return world;
}

test("flags record-check records, in pre-prod's store, the commit pre-prod runs and the switches it served as on", async () => {
  const world = sameCommitWorld({ on: { preprod: ["mp-attendance"] } });
  const done = await record(world, SHA_A, ["--run", "https://github.com/owner/demo/actions/runs/7", "--flag", "mp-attendance"]);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /checked: "smoke\.py and the page sweep" \(https:\/\/github\.com\/owner\/demo\/actions\/runs\/7\)/);
  assert.match(done.out, /switches on in pre-prod, and so covered by this check: mp-attendance\n/);
  assert.match(done.out, /the check of a{40} is recorded/);
  assert.equal(kvWrites(done).length, 1, "the log entry and the record go in one request");
  assert.ok(done.http.calls.every((c) => c.token === "deploy"), "only the deploy token is used");

  const [entry] = logEntries(world, PREPROD_STORE);
  assert.deepEqual({ kind: entry.kind, environment: entry.environment, commit: entry.commit, by: entry.by, checked: entry.checked, run: entry.run, on_after: entry.on_after, changes: entry.changes, word: entry.word },
    { kind: "check", environment: "preprod", commit: SHA_A, by: "first-mate", checked: "smoke.py and the page sweep", run: "https://github.com/owner/demo/actions/runs/7", on_after: ["mp-attendance"], changes: [], word: null });
  assert.deepEqual(stored(world, PREPROD_STORE, `checks/${SHA_A}`),
    { version: 1, sha: SHA_A, records: [{ entry: entry.id, at: entry.at, by: "first-mate", run: "https://github.com/owner/demo/actions/runs/7", checked: "smoke.py and the page sweep", on: ["mp-attendance"] }], entry: entry.id, after: null });
  assert.deepEqual(stored(world, PREPROD_STORE, `versions/checks/${SHA_A}/${entry.id}~0`), stored(world, PREPROD_STORE, `checks/${SHA_A}`), "and a copy of it, under a name used once");
  assert.deepEqual(entry.wrote, [`checks/${SHA_A}`]);
  assert.deepEqual(onNames(world, PREPROD_STORE), ["mp-attendance"], "a recorded check turns nothing");
  assert.equal(stored(world, PREPROD_STORE, "release-notes"), null, "and writes no release notes");
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {}, "live's store is not touched");

  // A second check of the same commit is added; the first stays as it was.
  await ok(on(world, "preprod", ["mp-attendance-chart"]));
  await ok(record(world, SHA_A));
  const records = stored(world, PREPROD_STORE, `checks/${SHA_A}`).records;
  assert.deepEqual(records.map((r) => r.on), [["mp-attendance"], ["mp-attendance", "mp-attendance-chart"]]);
  assert.equal(records[0].entry, entry.id);
  const log = await run(world, ["flags", "log", "--env", "preprod"]);
  assert.match(log.out, /check  by first-mate\n\s+checked a{40}: "smoke\.py and the page sweep"\n\s+switches on in pre-prod then: mp-attendance, mp-attendance-chart/);
  for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, ACCOUNT, ...config.allowedEmails]) assert.ok(!(done.out + log.out).includes(secret));
});

test("flags record-check refuses what it cannot stand behind, and writes nothing", async () => {
  const world = sameCommitWorld({ on: { preprod: ["mp-attendance"] } });
  const refusals = [
    [run(world, ["flags", "record-check", "--sha", SHA_A, "--by", "x", "--checked", "smoke"]), 2, /flags record-check needs --env preprod: a check is recorded where it ran/],
    [run(world, ["flags", "record-check", "--env", "production", "--sha", SHA_A, "--by", "x", "--checked", "smoke"]), 2, /flags record-check needs --env preprod/],
    [run(world, ["flags", "record-check", "--env", "preprod", "--sha", SHA_A, "--by", "x"]), 2, /say which checks passed: --checked/],
    [run(world, ["flags", "record-check", "--env", "preprod", "--sha", SHA_A, "--checked", "smoke"]), 2, /say who is running this: --by <name>/],
    [record(world, SHA_A, ["--word", "the owner said so"]), 2, /a recorded check takes no --word, --broken or --seen: it turns nothing/],
    [record(world, "abc1234"), 2, /--sha: "abc1234" is not a full 40-character commit sha/],
    [record(world, SHA_A, ["--checked", "two\nlines"]), 2, /--checked must be one line/],
    // The commit named is not the one pre-prod runs: a check of another commit is not this commit's.
    [record(world, SHA_B), 1, /✗ pre-prod is not running b{40}: it is running a{40}\. A check is recorded for the commit pre-prod ran it on, while it still runs it\./],
    // A switch the checks were meant for is off, or is not a switch at all.
    [record(world, SHA_A, ["--flag", "bill-search"]), 1, /✗ "bill-search" is off in pre-prod, so these checks were not of it: turn it on there/],
    [record(world, SHA_A, ["--flag", "mp-attendance-chart"]), 1, /✗ "mp-attendance-chart" is off in pre-prod/],
    [record(world, SHA_A, ["--flag", "no-such-switch"]), 1, /✗ "no-such-switch" is not a switch the commit pre-prod runs declares in flags\.json/],
  ];
  for (const [running, code, message] of refusals) {
    const r = await running;
    assert.equal(r.code, code, r.out);
    assert.match(r.out, message);
    assert.deepEqual(kvWrites(r), []);
  }
  // A switch stored as on but held off by its dependency was not served, so it was not checked.
  const held = sameCommitWorld({ on: { preprod: ["mp-attendance-chart"] } });
  assert.match((await record(held, SHA_A, ["--flag", "mp-attendance-chart"])).out, /✗ "mp-attendance-chart" is off in pre-prod/);
  const recorded = await ok(record(held, SHA_A));
  assert.match(recorded.out, /covered by this check: none/);
  assert.deepEqual(stored(held, PREPROD_STORE, `checks/${SHA_A}`).records[0].on, []);
  // Pre-prod on a commit the clone cannot read, or mid-deploy, records nothing.
  const blind = sameCommitWorld();
  delete blind.local.commits[SHA_A];
  const unread = await record(blind, SHA_A);
  assert.equal(unread.code, 1);
  assert.match(unread.out, /what pre-prod is running could not be read/);
  assert.deepEqual(kvWrites(unread), []);
});

test("live: a switch goes on only with a check recorded on pre-prod for the commit live runs, made with that switch on", async () => {
  const world = sameCommitWorld();
  const none = await on(world, "production", ["mp-attendance"], ["--word", WORD]);
  assert.equal(none.code, 1);
  assert.match(none.out, /✗ no check is recorded on pre-prod for a{40}, the commit live is running: "mp-attendance" goes on in live only after it passed its checks on pre-prod, switched on, on that commit\. Record that with: portfolio-app flags record-check --env preprod --sha a{40} --flag mp-attendance --checked "<which checks passed>" --by <name>/);
  assert.match(none.out, /nothing was changed — refusing/);
  assert.deepEqual(kvWrites(none), []);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {});

  // A check made while the switch was off in pre-prod does not count for it.
  await ok(record(world, SHA_A));
  const offThen = await on(world, "production", ["mp-attendance"], ["--word", WORD]);
  assert.equal(offThen.code, 1);
  assert.match(offThen.out, /✗ "mp-attendance" was off in pre-prod at the one check recorded for a{40}, the commit live is running/);

  // Nor does a check of another commit.
  seedCheck(world, SHA_B, ["mp-attendance"]);
  assert.equal((await on(world, "production", ["mp-attendance"], ["--word", WORD])).code, 1);

  // Turned on in pre-prod, checked, recorded: now it goes on in live, and the flip names the record it relied on.
  await ok(on(world, "preprod", ["mp-attendance"]));
  const check = (await ok(record(world, SHA_A, ["--flag", "mp-attendance"]))).out.match(/recorded as (\S+) by/)[1];
  const turned = await ok(on(world, "production", ["mp-attendance"], ["--word", WORD]));
  assert.match(turned.out, /✓ mp-attendance: checked on pre-prod on this commit, recorded 2027-\S+ by first-mate \("smoke\.py and the page sweep"\)/);
  assert.doesNotMatch(turned.out, /combination was not checked/);
  assert.deepEqual(onNames(world, LIVE_STORE), ["mp-attendance"]);
  const [flip] = logEntries(world, LIVE_STORE);
  assert.deepEqual(flip.checks.map(({ flag, entry }) => ({ flag, entry })), [{ flag: "mp-attendance", entry: check }]);
  assert.equal(flip.word, WORD, "the owner's words are still required and recorded");
  assert.match((await run(world, ["flags", "log", "--env", "production"])).out, new RegExp(`mp-attendance: relied on the pre-prod check ${check}`));

  // The owner's words are needed as before: a record does not stand in for them.
  const wordless = await on(world, "production", ["bill-search"]);
  assert.equal(wordless.code, 2);
  assert.match(wordless.out, /turning a switch on in live needs the owner's words/);
});

test("live: each switch named needs its own check, and a combination that was not checked as such is said", async () => {
  const world = sameCommitWorld({ on: { preprod: ["mp-attendance", "mp-attendance-chart"] } });
  await ok(record(world, SHA_A));
  // bill-search was off at that check: naming it with a checked one turns neither on.
  const mixed = await on(world, "production", ["mp-attendance", "bill-search"], ["--word", "both"]);
  assert.equal(mixed.code, 1);
  assert.match(mixed.out, /✗ "bill-search" was off in pre-prod at the one check recorded/);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {});
  // mp-attendance alone: checked, but together with the chart, which live will not have on.
  const alone = await ok(on(world, "production", ["mp-attendance"], ["--word", WORD]));
  assert.match(alone.out, /· that check ran with mp-attendance, mp-attendance-chart on; live will have mp-attendance on\. That exact combination was not checked\./);
  // The newest record with the switch on is the one relied on.
  await ok(run(world, ["flags", "off", "--env", "preprod", "--flag", "mp-attendance-chart", "--by", "first-mate"]));
  await ok(on(world, "preprod", ["bill-search"]));
  const newer = (await ok(record(world, SHA_A))).out.match(/recorded as (\S+) by/)[1];
  await ok(on(world, "production", ["bill-search"], ["--word", "search too"]));
  assert.equal(logEntries(world, LIVE_STORE).at(-1).checks[0].entry, newer);
  assert.equal(checkWith(stored(world, PREPROD_STORE, `checks/${SHA_A}`).records, "mp-attendance").entry, newer);
  assert.deepEqual(requiredChecks([], ["x"], SHA_A).relied, []);
});

test("pre-prod turns on with no record, and a switch-off in live needs none", async () => {
  const world = flagsWorld({ checks: false, on: { production: ["mp-attendance"] } });
  await ok(on(world, "preprod", ["bill-search"]));
  await ok(run(world, ["flags", "off", "--env", "production", "--flag", "mp-attendance", "--by", "first-mate", "--broken", "blank page", "--seen", "smoke.py"]));
  const world2 = flagsWorld({ checks: false, on: { production: ["mp-attendance"] } });
  await ok(run(world2, ["flags", "off", "--env", "production", "--flag", "mp-attendance", "--by", "first-mate", "--word", "turn it off"]));
  // Naming a switch that is already on changes nothing, so it asks for no record either.
  const world3 = flagsWorld({ checks: false, on: { production: ["mp-attendance"] } });
  const already = await ok(on(world3, "production", ["mp-attendance"], ["--word", WORD]));
  assert.match(already.out, /= mp-attendance: already on/);
});

test("live: a record that cannot be read, or a missing pre-prod store, refuses the turn-on", async () => {
  const garbled = flagsWorld();
  garbled.site.kv.values[PREPROD_STORE][`checks/${SHA_A}`] = JSON.stringify({ records: "yes" });
  const r = await on(garbled, "production", ["mp-attendance"], ["--word", WORD]);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ the checks recorded on pre-prod could not be read, and a switch goes on in live only with one: the store's "checks\/a{40}" is not a list of recorded checks; it was changed outside this tool/);
  assert.deepEqual(kvWrites(r), []);

  const noStore = flagsWorld();
  noStore.site.kv.stores = noStore.site.kv.stores.filter((s) => s.id !== PREPROD_STORE);
  const missing = await on(noStore, "production", ["mp-attendance"], ["--word", WORD]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /could not be read, and a switch goes on in live only with one: no switch store "demo-flags-preprod" exists/);

  // A refusal for another reason is reported alone: the record is not even read.
  const dependency = flagsWorld({ checks: false });
  const held = await on(dependency, "production", ["mp-attendance-chart"], ["--word", WORD]);
  assert.match(held.out, /needs "mp-attendance", which is off in live/);
  assert.doesNotMatch(held.out, /no check is recorded/);
  assert.ok(!held.http.calls.some((c) => c.url.includes("/values/checks")));
});

test("a switch turned on with a release, or named after a rollback, needs its recorded check like any other", async () => {
  const world = flagsWorld({ checks: false });
  const release = (extra = []) => run(world, ["flags", "release", "--env", "production", "--sha", SHA_A, "--by", "first-mate", "--word", "release it and turn on mp-attendance", ...extra]);
  const refused = await release(["--flag", "mp-attendance"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /✗ no check is recorded on pre-prod for a{40}, the commit live is running: "mp-attendance" goes on in live only after/);
  assert.match(refused.out, /nothing was recorded — refusing/);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {});
  // A release that turns nothing on is recorded without one.
  await ok(release());
  seedCheck(world, SHA_A, ["mp-attendance"]);
  const done = await ok(release(["--flag", "mp-attendance"]));
  assert.match(done.out, /✓ mp-attendance: checked on pre-prod on this commit/);
  assert.equal(logEntries(world, LIVE_STORE).at(-1).checks[0].flag, "mp-attendance");

  // After a rollback to an older commit, a named switch needs a check of that older commit.
  world.local.commits[SHA_C] = flagsJson(DECLARED);
  world.site.workers.demo = worker([workerVersion("v-c", SHA_C)]);
  await ok(run(world, ["flags", "release", "--env", "production", "--sha", SHA_C, "--by", "first-mate", "--word", "release c"]));
  world.site.workers.demo = worker([workerVersion("v-a", SHA_A)]);
  const back = (extra) => run(world, ["flags", "rolled-back", "--env", "production", "--to", SHA_A, "--by", "first-mate", "--word", "go back and turn on search", ...extra]);
  const unchecked = await back(["--flag", "bill-search"]);
  assert.equal(unchecked.code, 1);
  assert.match(unchecked.out, /✗ "bill-search" was off in pre-prod at the one check recorded for a{40}/);
  seedCheck(world, SHA_A, ["bill-search"], "2027-01-02T00:00:00Z");
  await ok(back(["--flag", "bill-search"]));
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search", "mp-attendance"]);
});

test("flags report says which features have no recorded check at the commit to be released", async () => {
  const world = flagsWorld({ checks: false, on: { preprod: ["mp-attendance", "bill-search"] } });
  seedCheck(world, SHA_B, ["mp-attendance"]);
  const r = await ok(run(world, ["flags", "report"]));
  assert.match(r.out, /Can be turned on after this release:\s+bill-search \(no check is recorded with it on at this commit: flags record-check first\); mp-attendance\n/);
  // A feature the release itself would turn on needs its check before the release.
  const { "bill-search": _removed, ...older } = DECLARED;
  const goesOn = flagsWorld({ checks: false, liveDeclared: older, on: { production: ["bill-search"], preprod: ["bill-search"] } });
  const warned = await ok(run(goesOn, ["flags", "report"]));
  assert.match(warned.out, /WARNING: this release would turn on bill-search in live, with no flip\./);
  assert.match(warned.out, /No check is recorded on pre-prod at this commit with bill-search on: record one before the release \(flags record-check\), or switch it off in live first\./);
  seedCheck(goesOn, SHA_B, ["bill-search"]);
  assert.doesNotMatch((await ok(run(goesOn, ["flags", "report"]))).out, /No check is recorded/);
  // A record that cannot be read is said, not passed over.
  goesOn.site.kv.values[PREPROD_STORE][`checks/${SHA_B}`] = "not json";
  assert.match((await ok(run(goesOn, ["flags", "report"]))).out, /Whether a check is recorded on pre-prod at this commit could not be read for bill-search/);
});
