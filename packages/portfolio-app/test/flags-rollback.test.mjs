// `rollback --env production --broken … --seen …`: a broken live release. The Workers go back
// as with any rollback; with it, every switch that was not on when that version was last live
// is switched off, the rollback is recorded, and the report the owner is owed is printed.
// Every run goes through `main` against a fake account; the rollback's write and the store's
// writes have never been sent to the real API.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { lastLiveState, rollbackSwitchOffs } from "../skills/portfolio-app/scripts/lib/flags.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { SHA_A, SHA_B, worker, workerVersion } from "./preprod-helpers.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, cli, cloneOf, flagsFetch, flagsJson, flagsWorld, isWrite, logEntries, seedCheck, stored, wranglerText, writeConfig } from "./flags-helpers.mjs";

const SHA_C = "c".repeat(40);
const BROKEN = ["--broken", "MP pages are blank", "--seen", "https://example.com/demo/mp/"];
const run = (world, argv, { clone = cloneOf(), repo = REPO } = {}) => cli(main, world, [...argv, "--repo", repo, "--clone", clone, "--config", writeConfig()]);
const live = (world, argv) => run(world, ["flags", ...argv, "--env", "production", "--by", "first-mate"]);
const rollback = (world, sha, extra = [...BROKEN, "--by", "first-mate"], opts) => run(world, ["rollback", "--env", "production", "--to", sha, ...extra], opts);
/** An app with no switches: no store, and no Worker config that binds FLAGS. */
const unbound = () => ({ clone: cloneOf(DECLARED, { "wrangler.jsonc": wranglerText({ live: null, preprod: null }) }) });
const ok = async (running) => { const r = await running; assert.equal(r.code, 0, r.out); return r; };
const onNames = (world) => Object.entries(stored(world, LIVE_STORE, "state")?.flags ?? {}).filter(([, f]) => f.on).map(([n]) => n).sort();
const APPLY = [...BROKEN, "--by", "first-mate", "--apply"];
const kvCalls = (r) => r.http.calls.filter((c) => /\/storage\/kv\//.test(c.url));
const kvWrites = (r) => kvCalls(r).filter(isWrite);
const deployments = (r) => r.http.calls.filter((c) => isWrite(c) && /\/workers\/scripts\/[^/]+\/deployments$/.test(c.url));
const served = async (world) => JSON.parse((await run(world, ["flags", "notes", "--env", "production"])).out).entries.map((e) => e.note).sort();

/** Live moves to `sha`: a new version of the live Worker on top of the ones it has. */
function goesLive(world, sha) {
  const before = world.site.workers.demo.versions;
  world.site.workers.demo = worker([workerVersion(`v-${sha[0]}`, sha, before.length + 1), ...before]);
  if (!(sha in world.local.commits)) {
    world.local.commits[sha] = flagsJson(DECLARED);
    seedCheck(world, sha, Object.keys(DECLARED));
  }
}

/**
 * Release A went live with mp-attendance turned on and a note; release B followed with
 * bill-search turned on and its own note. B is what broke.
 */
async function brokenWorld() {
  const world = flagsWorld();
  world.site.workers.demo = worker([workerVersion("v-a", SHA_A)]);
  await ok(live(world, ["release", "--sha", SHA_A, "--word", "release a with attendance", "--note", "MP pages open for every seat.", "--flag", "mp-attendance"]));
  goesLive(world, SHA_B);
  await ok(live(world, ["release", "--sha", SHA_B, "--word", "release b with search", "--note", "Faster first load.", "--flag", "bill-search"]));
  return world;
}

test("rollback of a broken live release: the plan shows the Workers and the switches, and changes nothing", async () => {
  const world = await brokenWorld();
  const before = JSON.stringify(world.site.kv.values);
  const plan = await rollback(world, SHA_A);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /rollback --env production --to a{40} — a BROKEN live release — plan only; nothing changes without --apply/);
  assert.match(plan.out, /\+ roll Worker "demo" back to version v-a \(a{40}\); it is running b{40}/);
  assert.match(plan.out, /Switches \(store "demo-flags"\)\n\s+· live's log last saw aaaaaaa live at entry \S+: what was stored as on then stays, everything turned on since goes off/);
  assert.match(plan.out, /- bill-search: on → off \(it was not on when that version was last live\)/);
  assert.match(plan.out, /= mp-attendance: stays as it is \(stored as on when aaaaaaa was last live\)/);
  assert.doesNotMatch(plan.out, /AFTER-REPORT/);
  assert.deepEqual(plan.http.calls.filter(isWrite), [], "the plan reads only");
  assert.equal(JSON.stringify(world.site.kv.values), before);
});

test("rollback of a broken live release switches off what was turned on since, records itself and prints the after-report", async () => {
  const world = await brokenWorld();
  assert.deepEqual(await served(world), ["Bill lists can be searched.", "Faster first load.", "MP pages now show attendance figures.", "MP pages open for every seat."]);
  const done = await rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]);
  assert.equal(done.code, 0, done.out);

  // The Workers first, as any rollback; then one write to the store.
  assert.deepEqual(deployments(done).map((c) => c.body.versions), [[{ version_id: "v-a", percentage: 100 }]]);
  assert.equal(kvWrites(done).length, 1, "the state, the log entry, the release record and the notes go in one request");
  const order = done.http.calls.filter(isWrite).map((c) => (/\/storage\/kv\//.test(c.url) ? "store" : "worker"));
  assert.deepEqual(order, ["worker", "store"]);
  assert.ok(done.http.calls.every((c) => c.token === "deploy"), "only the deploy token is used");

  // What was turned on since A is off; what was on while A was live stays; nothing is turned on.
  assert.deepEqual(onNames(world), ["mp-attendance"]);
  const entry = logEntries(world, LIVE_STORE).at(-1);
  assert.deepEqual({ kind: entry.kind, released: entry.released, rolled_back_from: entry.rolled_back_from, by: entry.by, word: entry.word, broken: entry.broken, seen: entry.seen, report_owed: entry.report_owed, commit: entry.commit, changes: entry.changes, on_after: entry.on_after, on_then: entry.on_then },
    { kind: "rollback", released: SHA_A, rolled_back_from: SHA_B, by: "first-mate", word: null, broken: "MP pages are blank", seen: "https://example.com/demo/mp/", report_owed: true, commit: SHA_A,
      changes: [{ name: "bill-search", from: "on", to: "off", not_on_then: true }], on_after: ["mp-attendance"], on_then: ["mp-attendance"] });

  // The release record has A live again, and B's note is withdrawn, with why.
  const record = stored(world, LIVE_STORE, "releases");
  assert.equal(record.live, SHA_A);
  assert.deepEqual(record.releases.find((r) => r.sha === SHA_B).notes.map((n) => ({ note: n.note, with: n.withdrawn?.with, why: n.withdrawn?.why, entry: n.withdrawn?.entry })),
    [{ note: "Faster first load.", with: "rollback", why: `live was rolled back to ${SHA_A}: MP pages are blank`, entry: entry.id }]);
  assert.deepEqual(await served(world), ["MP pages now show attendance figures.", "MP pages open for every seat."], "the page loses the rolled-back release's note and the switched-off feature's line");

  // The report, in the order the owner reads it.
  const report = done.out.slice(done.out.indexOf("AFTER-REPORT"));
  const lines = [
    /^AFTER-REPORT: owner\/demo, live\. The owner is owed this now\.$/m,
    /^1\. Rolled back at 2027-\d\d-\d\d \d\d:\d\d UTC: live went from b{40} back to a{40}\. Release notes no longer served: Faster first load\.$/m,
    /^2\. What was seen: "MP pages are blank" \(https:\/\/example\.com\/demo\/mp\/\)$/m,
    /^3\. Switched off with it, because it was not on when aaaaaaa was last live: bill-search$/m,
    /^4\. Live now: commit a{40}; switches on: mp-attendance$/m,
    /^5\. Not touched: the app's data \(a database change the release made stays\), every other switch, pre-prod\.$/m,
    /^6\. To put it back, which needs the owner's word: a new release \(release\.yml\) of a commit that fixes it; then each switch by name: portfolio-app flags on --env production --flag bill-search --by <name> --word "<the owner's words>"$/m,
    /^7\. Next: the fix goes to main, then to pre-prod, then back to the owner\.$/m,
  ];
  let at = -1;
  for (const line of lines) {
    const found = line.exec(report);
    assert.ok(found, `${line} in:\n${report}`);
    assert.ok(found.index > at, `${line} is in order`);
    at = found.index;
  }
  assert.match(done.out, /done$/);
  for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, ACCOUNT, ...config.allowedEmails]) assert.ok(!done.out.includes(secret), "no token, account id or email is printed");

  // The log keeps the report, the release view shows the rollback until the next release, and pre-prod is untouched.
  const again = await live(world, ["log", "--entry", entry.id]);
  assert.match(again.out, /rollback  by first-mate\n\s+rolled back to a{40} from b{40}\n\s+bill-search: on → off \(it was not on when that version was last live\)/);
  assert.ok(again.out.includes(report.split("\n")[1]), "flags log --entry prints the report again");
  assert.match((await run(world, ["flags", "report"])).out, /Since the last release:\s+no emergency switch-off, 1 rollback \(to aaaaaaa on 2027-\d\d-\d\d\)/);
  assert.deepEqual(Object.keys(world.site.kv.values[PREPROD_STORE]).filter((k) => !k.startsWith("checks/")), []);

  // Run again by mistake: the Workers are already there, nothing is left to switch off, nothing is written.
  const twice = await rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]);
  assert.equal(twice.code, 0, twice.out);
  assert.match(twice.out, /live is already running a{40} and no switch is left to switch off; nothing was written/);
  assert.deepEqual(twice.http.calls.filter(isWrite), []);
});

test("rollback of a broken release never turns anything on, and with no trace of that version in the log switches everything off", async () => {
  // mp-attendance was on while A was live, then switched off under B: it stays off.
  const world = await brokenWorld();
  await ok(live(world, ["off", "--flag", "mp-attendance", "--word", "attendance off for now"]));
  await ok(rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]));
  assert.deepEqual(onNames(world), [], "what was on then and is off now is not turned on");
  assert.deepEqual(rollbackSwitchOffs({ flags: { a: { on: true }, b: { on: false } } }, { on: ["b", "c"] }), { changes: [{ name: "a", from: "stored on", to: "off", not_on_then: true }], kept: [] });

  // A version the store's log never saw live (it was live before the app had a store).
  const older = flagsWorld({ on: { production: ["mp-attendance", "bill-search"] } });
  older.site.workers.demo = worker([workerVersion("v-b", SHA_B), workerVersion("v-a", SHA_A)]);
  const plan = await ok(rollback(older, SHA_A));
  assert.match(plan.out, /· live's log has no entry written while aaaaaaa was live \(its 0 newest read\), so nothing is known to have been on then: every switch stored as on goes off/);
  const done = await ok(rollback(older, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]));
  assert.deepEqual(onNames(older), []);
  assert.match(done.out, /3\. Switched off with it, because it was not on when aaaaaaa was last live: bill-search, mp-attendance \(live's log has no entry from when aaaaaaa was live, so every switch that was stored as on went off\)/);
  // The record has never seen A either: it is left as it is, and the command says what that leaves.
  assert.equal(stored(older, LIVE_STORE, "releases"), null);

  // What the log is asked: the newest entry written while live ran that commit.
  const cf = { fetch: flagsFetch(world.site).fetch, token: DEPLOY_TOKEN, accountId: ACCOUNT };
  assert.deepEqual((await lastLiveState(cf, LIVE_STORE, SHA_B)).on, ["bill-search"], "the last write while B was live was the switch-off of mp-attendance, which left bill-search on");
  assert.deepEqual((await lastLiveState(cf, LIVE_STORE, SHA_A)).on, [], "the last write while A was live is the rollback itself");
  assert.deepEqual(await lastLiveState(cf, LIVE_STORE, SHA_C), { on: [], entry: null, read: 4 }, "a commit the log never saw live");
});

test("rollback --broken: a release record that cannot place the version is left alone, and says so", async () => {
  // B was released and recorded; C was released and broke before anyone recorded it; the fleet goes back to A, which the record knows.
  const world = await brokenWorld();
  goesLive(world, SHA_C);
  const toA = await ok(rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]));
  assert.equal(stored(world, LIVE_STORE, "releases").live, SHA_A);
  assert.match(toA.out, /1\. Rolled back at .* live went from c{40} back to a{40}\. Release notes no longer served: Faster first load\./);

  // A version the record never held: the switches still go off, the record stays, the notes are named as still served.
  const unknown = await brokenWorld();
  const before = JSON.stringify(stored(unknown, LIVE_STORE, "releases"));
  unknown.site.workers.demo = worker([workerVersion("v-b", SHA_B, 3), workerVersion("v-c", SHA_C, 2), workerVersion("v-a", SHA_A, 1)]);
  unknown.local.commits[SHA_C] = flagsJson(DECLARED);
  const done = await ok(rollback(unknown, SHA_C, [...BROKEN, "--by", "first-mate", "--apply"]));
  assert.match(done.out, /! the release record of live has never seen c{40}, so which notes were recorded after it is not known\. Withdraw the notes of the release that was rolled back one by one: flags withdraw-note\. The notes of the release that went away are still served until then\./);
  assert.equal(JSON.stringify(stored(unknown, LIVE_STORE, "releases")), before);
  assert.deepEqual(onNames(unknown), [], "the log never saw C live, so everything stored as on went off");
  assert.equal(logEntries(unknown, LIVE_STORE).at(-1).kind, "rollback");
});

test("rollback --broken needs what broke, what showed it and who, is for live only, and a plain rollback is as it was", async () => {
  const world = await brokenWorld();
  const usage = [
    [rollback(world, SHA_A, ["--broken", "blank", "--by", "first-mate"]), /a rollback of something broken needs both --broken "<what broke>" and --seen/],
    [rollback(world, SHA_A, ["--seen", "smoke.py", "--by", "first-mate"]), /needs both --broken/],
    [rollback(world, SHA_A, BROKEN), /say who is running this: --by <name>/],
    [rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--word", "the owner said"]), /give the owner's words \(--word\) or what broke \(--broken and --seen\), not both/],
    [run(world, ["rollback", "--env", "preprod", "--to", SHA_A, ...BROKEN, "--by", "first-mate"]), /--broken and --seen are for a broken live release \(rollback --env production\); roll pre-prod back without them/],
  ];
  for (const [running, message] of usage) {
    const r = await running;
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, message);
    assert.deepEqual(r.http.calls, [], "refused before any request");
  }

  // Without --broken and --seen it is the rollback it always was: the Workers, and not one call to the store.
  const state = JSON.stringify(world.site.kv.values);
  const plain = await ok(run(world, ["rollback", "--env", "production", "--to", SHA_A, "--apply"]));
  assert.match(plain.out, /^portfolio-app rollback --env production --to a{40} — applying\n {2}\+ roll Worker "demo" back to version v-a \(a{40}\); it is running b{40}\n {2}\+ Worker "demo" now serves version v-a \(a{40}\)\ndone$/);
  assert.deepEqual(kvCalls(plain), []);
  assert.equal(JSON.stringify(world.site.kv.values), state, "a plain rollback switches nothing off and records nothing");
  assert.deepEqual(onNames(world), ["bill-search", "mp-attendance"]);
});

test("rollback --broken changes nothing when a Worker has no version for the commit", async () => {
  const world = await brokenWorld();
  const state = JSON.stringify(world.site.kv.values);
  const missing = await rollback(world, SHA_C, APPLY);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /✗ Worker "demo" has no version tagged c{40}/);
  assert.deepEqual(missing.http.calls.filter(isWrite), []);
  assert.equal(JSON.stringify(world.site.kv.values), state);
});

/** The Workers went back, the switches are unknown, and the report and the command that finishes it are printed. */
function assertStoreUnread(r, error) {
  assert.equal(r.code, 1, r.out);
  assert.equal(deployments(r).length, 1, "the release is rolled back all the same");
  assert.deepEqual(kvWrites(r), []);
  assert.match(r.out, /✗ the Workers are rolled back, but the switch store could NOT be read/);
  const report = r.out.slice(r.out.indexOf("AFTER-REPORT"));
  assert.match(report, /1\. Rolled back at .* live went from b{40} back to a{40}\./);
  const third = report.split("\n").find((l) => l.startsWith("3. "));
  assert.match(third, /nothing yet\. Which switches are on is unknown, because the switch store could not be read: /);
  assert.match(third, error);
  assert.match(third, /run: portfolio-app rollback --env production --to a{40} --broken "<what broke>" --seen <what showed it> --by "first-mate" --apply$/);
  assert.match(report, /4\. Live now: commit a{40}; which switches are on is unknown/);
  assert.match(report, /Send it now\.\)$/);
  assert.ok(!r.out.includes(ACCOUNT), "no account id is printed");
}

test("rollback --broken never waits on the store: an app with no switches whose token may not read stores is rolled back", async () => {
  const world = flagsWorld({ stores: false });
  world.site.workers.demo = worker([workerVersion("v-b", SHA_B), workerVersion("v-a", SHA_A)]);
  world.site.kvDeny = { deploy: "all" };
  const plan = await ok(rollback(world, SHA_A, undefined, unbound()));
  assert.match(plan.out, /Switches: unknown, the switch store could not be read: the deploy token .* add "Workers KV Storage: Edit"/);
  assert.match(plan.out, /with --apply they are rolled back all the same/);
  assert.deepEqual(plan.http.calls.filter(isWrite), []);
  assertStoreUnread(await rollback(world, SHA_A, APPLY, unbound()), /the deploy token .* may not read the account's key-value stores — add "Workers KV Storage: Edit" to it/);

  world.site.kvDeny = {};
  const again = await ok(rollback(world, SHA_A, APPLY, unbound()));
  assert.match(again.out, /live is already running a{40}; nothing was changed/);
});

test("rollback --broken with a garbled store rolls back, and the same command finishes it once the store is repaired", async () => {
  for (const [key, garbled, error] of [
    ["state", "{oops", /the store's "state" is not JSON/],
    ["state", "[]", /the store's "state" is not a state document/],
    ["releases", "{}", /the store's "releases" is not a release record/],
    ["release-notes", "{oops", /the store's "release-notes" is not JSON/],
  ]) {
    const world = await brokenWorld();
    const values = world.site.kv.values[LIVE_STORE];
    const sound = values[key];
    values[key] = garbled;
    assertStoreUnread(await rollback(world, SHA_A, APPLY), error);

    values[key] = sound;
    const again = await ok(rollback(world, SHA_A, APPLY));
    assert.deepEqual(deployments(again), []);
    assert.deepEqual(onNames(world), ["mp-attendance"]);
    assert.equal(stored(world, LIVE_STORE, "releases").live, SHA_A);
    assert.match(again.out, /1\. Finished at .* an earlier run had already rolled live back to a{40}\. Release notes no longer served: Faster first load\.\n/);
    assert.match(again.out, /3\. Switched off with it, .*: bill-search\n/);
    assert.match(again.out, /done$/);
  }
});

test("rollback --broken with FLAGS bound to another store, or a store that is down, rolls back", async () => {
  const world = await brokenWorld();
  const clone = cloneOf(DECLARED, { "wrangler.jsonc": wranglerText({ live: "d".repeat(32) }) });
  assertStoreUnread(await cli(main, world, ["rollback", "--env", "production", "--to", SHA_A, ...APPLY, "--repo", REPO, "--clone", clone, "--config", writeConfig()]), /binds FLAGS in production to a store that is not "demo-flags"/);
  const down = await brokenWorld();
  down.site.kvReadFails = true;
  assertStoreUnread(await rollback(down, SHA_A, APPLY), /service temporarily unavailable/);
});

test("rollback --broken under a repo name that has no store, while the Workers bind FLAGS, does not say that no switch is on", async () => {
  const world = await brokenWorld();
  const renamed = { repo: "owner/renamed" };
  const error = /no switch store "renamed-flags" exists .* wrangler\.jsonc binds FLAGS in production/;
  assert.match((await ok(rollback(world, SHA_A, undefined, renamed))).out, error);
  const r = await rollback(world, SHA_A, APPLY, renamed);
  assertStoreUnread(r, error);
  assert.doesNotMatch(r.out, /has no switch store/);
  await ok(rollback(world, SHA_A, APPLY));
  assert.deepEqual(onNames(world), ["mp-attendance"], "with the repo the store was made for, the same command finishes");
});

test("rollback --broken: a log entry that cannot be read is never passed over for an older one", async () => {
  // The newest entry of A's time live switched mp-attendance off; under B it was turned on again.
  const switchedOff = async () => {
    const world = flagsWorld();
    world.site.workers.demo = worker([workerVersion("v-a", SHA_A)]);
    await ok(live(world, ["release", "--sha", SHA_A, "--word", "release a with attendance", "--flag", "mp-attendance"]));
    await ok(live(world, ["off", "--flag", "mp-attendance", ...BROKEN]));
    const key = Object.keys(world.site.kv.values[LIVE_STORE]).filter((k) => k.startsWith("log/")).sort().at(-1);
    goesLive(world, SHA_B);
    await ok(run(world, ["flags", "release", "--env", "production", "--sha", SHA_B, "--word", "release b with attendance", "--flag", "mp-attendance", "--by", "first-mate"]));
    return { world, key };
  };
  for (const garbled of ["{oops", "null", "{}"]) {
    const { world, key } = await switchedOff();
    const values = world.site.kv.values[LIVE_STORE];
    const sound = values[key];
    values[key] = garbled;
    const r = await rollback(world, SHA_A, APPLY);
    assertStoreUnread(r, /the store's "log\/2027-/);
    assert.ok(r.out.includes(key), "the entry is named");
    values[key] = sound;
    await ok(rollback(world, SHA_A, APPLY));
    assert.deepEqual(onNames(world), [], "what was off when A was last live goes off");
  }
});

test("rollback --broken: a switch-off made while live's commit was unknown counts as made under the version returned to", async () => {
  const world = flagsWorld();
  world.site.workers.demo = worker([workerVersion("v-a", SHA_A)]);
  await ok(live(world, ["release", "--sha", SHA_A, "--word", "release a with both", "--flag", "mp-attendance", "--flag", "bill-search"]));
  // A secret set on the Worker leaves a version with no commit tag; bill-search breaks and is switched off then.
  world.site.workers.demo = worker([workerVersion("v-secret", null, 2), workerVersion("v-a", SHA_A, 1)]);
  await ok(live(world, ["off", "--flag", "bill-search", ...BROKEN]));
  assert.equal(logEntries(world, LIVE_STORE).at(-1).commit, null);
  goesLive(world, SHA_B);
  await ok(live(world, ["release", "--sha", SHA_B, "--word", "release b with search", "--flag", "bill-search"]));
  assert.deepEqual(onNames(world), ["bill-search", "mp-attendance"]);

  const done = await ok(rollback(world, SHA_A, APPLY));
  assert.deepEqual(onNames(world), ["mp-attendance"], "what was on throughout stays, what was switched off goes off");
  assert.match(done.out, /3\. Switched off with it, .*: bill-search\n/);
  assert.deepEqual(logEntries(world, LIVE_STORE).at(-1).on_then, ["mp-attendance"]);
});

test("rollback --broken prints a name with a space so that the command can be pasted", async () => {
  const by = [...BROKEN, "--by", "First Mate", "--apply"];
  const unread = await brokenWorld();
  unread.site.kvReadFails = true;
  assert.match((await rollback(unread, SHA_A, by)).out, /run: portfolio-app rollback .* --by "First Mate" --apply\n/);
  const refused = await brokenWorld();
  refused.site.kvDeny = { deploy: "write" };
  const { out } = await rollback(refused, SHA_A, by);
  assert.match(out, /portfolio-app flags off .* --by "First Mate" --broken/);
  assert.match(out, /portfolio-app flags rolled-back .* --by "First Mate" --broken/);
});

test("rollback --broken: when what live runs cannot be read after the Workers went back, the switches still go off and the report is printed", async () => {
  const world = await brokenWorld();
  world.site.blindAfterDeploy = true;
  const r = await rollback(world, SHA_A, APPLY);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(onNames(world), ["mp-attendance"]);
  assert.match(r.out, /! live could not be confirmed to run a{40} after the rollback \(.*service temporarily unavailable\), so the release record is left as it is\. Run the same command again: portfolio-app rollback/);
  assert.match(r.out, /3\. Switched off with it, .*: bill-search\n4\. Live now: commit unknown \(/);
  assert.doesNotMatch(r.out, /done$/);
  assert.ok(!r.out.includes(ACCOUNT), "no account id is printed");
  assert.ok(!JSON.stringify(logEntries(world, LIVE_STORE)).includes(ACCOUNT), "nor kept");

  world.site.blindAfterDeploy = world.site.deploymentsUnreadable = false;
  await ok(rollback(world, SHA_A, APPLY));
  assert.equal(stored(world, LIVE_STORE, "releases").live, SHA_A, "the same command records the rollback");

  // With no store the report is kept nowhere, so it must be printed on this run.
  const none = flagsWorld({ stores: false });
  none.site.workers.demo = worker([workerVersion("v-b", SHA_B), workerVersion("v-a", SHA_A)]);
  none.site.blindAfterDeploy = true;
  const blind = await rollback(none, SHA_A, APPLY, unbound());
  assert.equal(blind.code, 1, blind.out);
  assert.match(blind.out, /4\. Live now: commit unknown \(.*; the app has no switch store, so no switch is on/);
});

test("rollback --broken: a Worker that refuses leaves the others back, named, and the same command finishes", async () => {
  const world = await brokenWorld();
  const second = wranglerText().replace('"name": "demo"', '"name": "demo-api"');
  world.site.workers["demo-api"] = worker([workerVersion("w-b", SHA_B, 2), workerVersion("w-a", SHA_A, 1)]);
  const clone = cloneOf(DECLARED, { "wrangler-api.jsonc": second });
  const both = (extra) => cli(main, world, ["rollback", "--env", "production", "--to", SHA_A, ...extra, "--repo", REPO, "--clone", clone, "--wrangler", "wrangler.jsonc", "--wrangler", "wrangler-api.jsonc", "--config", writeConfig()]);
  world.site.refusesDeploy = ["demo-api"];
  const stopped = await both(APPLY);
  assert.equal(stopped.code, 1, stopped.out);
  assert.match(stopped.out, /✗ the rollback stopped at Worker "demo-api": .*service temporarily unavailable\. Rolled back so far: "demo"\. NOT rolled back: "demo-api"\. Run the same command again/);
  assert.match(stopped.out, /No switch was switched off and no report is printed yet/);
  assert.deepEqual(kvWrites(stopped), []);
  assert.ok(!stopped.out.includes(ACCOUNT), "no account id is printed");
  const plain = await both(["--apply"]);
  assert.equal(plain.code, 1, plain.out);
  assert.match(plain.out, /Rolled back so far: none\. NOT rolled back: "demo-api"\. Run the same command again/);

  world.site.refusesDeploy = [];
  const done = await ok(both(APPLY));
  assert.equal(deployments(done).length, 1);
  assert.deepEqual(onNames(world), ["mp-attendance"]);
  assert.match(done.out, /1\. Rolled back at /);
});

test("a store that cannot be read back after the write does not cost the after-report", async () => {
  const world = await brokenWorld();
  world.site.kvBlindAfterWrite = true;
  const r = await rollback(world, SHA_A, APPLY);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ it was written, but the store could not be read back: .*service temporarily unavailable/);
  assert.match(r.out, /3\. Switched off with it, .*: bill-search\n/);
  assert.deepEqual(onNames(world), ["mp-attendance"]);

  const flip = await brokenWorld();
  flip.site.kvBlindAfterWrite = true;
  const off = await live(flip, ["off", "--flag", "bill-search", ...BROKEN]);
  assert.equal(off.code, 1, off.out);
  assert.match(off.out, /AFTER-REPORT[\s\S]*1\. Switched off at .*: bill-search/);
});

test("rollback --broken: when the store refuses the write, the Workers are back, and the command says exactly what is left to do", async () => {
  const world = await brokenWorld();
  world.site.kvDeny = { deploy: "write" };
  const r = await rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]);
  assert.equal(r.code, 1, r.out);
  assert.equal(deployments(r).length, 1, "the release is rolled back all the same");
  assert.match(r.out, /✗ the Workers are rolled back, but the switch store was NOT written: the deploy token .* may not write to the switch store "demo-flags" — add "Workers KV Storage: Edit" to it/);
  assert.match(r.out, /NOT switched off: bill-search\. Do it now: portfolio-app flags off --env production --flag bill-search --by "first-mate" --broken "<what broke>" --seen <what showed it>/);
  assert.match(r.out, /Then record the rollback: portfolio-app flags rolled-back --env production --to a{40} --by "first-mate" --broken/);
  assert.match(r.out, /AFTER-REPORT: owner\/demo, live\./);
  assert.match(r.out, /3\. Switched off with it, because it was not on when aaaaaaa was last live: nothing \(NOT switched off, the store could not be written: bill-search\)/);
  assert.match(r.out, /4\. Live now: commit a{40}; switches on: bill-search, mp-attendance\n/);
  assert.match(r.out, /\(This report is not kept in the log: the store could not be written\. Send it now\.\)/);
  assert.doesNotMatch(r.out, /done$/);
  assert.deepEqual(onNames(world), ["bill-search", "mp-attendance"]);
});

test("rollback --broken is not held up by a clone that lacks the commit returned to", async () => {
  // A shallow checkout: the older commit's flags.json cannot be read, so what live serves is not known. The stored states still are.
  const world = await brokenWorld();
  delete world.local.commits[SHA_A];
  const done = await ok(rollback(world, SHA_A, [...BROKEN, "--by", "first-mate", "--apply"]));
  assert.equal(deployments(done).length, 1);
  assert.deepEqual(onNames(world), ["mp-attendance"]);
  assert.match(done.out, /3\. Switched off with it, because it was not on when aaaaaaa was last live: bill-search\n4\. Live now: commit a{40}; switches stored as on: mp-attendance \(which of them it serves could not be read\)/);
  assert.equal(stored(world, LIVE_STORE, "releases").live, SHA_A, "the record needs no flags.json to place the commit");
  assert.match(done.out, /done$/);
});

test("rollback --broken of an app with no switch store rolls back and still prints the report", async () => {
  const world = flagsWorld({ stores: false });
  world.site.workers.demo = worker([workerVersion("v-b", SHA_B), workerVersion("v-a", SHA_A)]);
  const plan = await ok(rollback(world, SHA_A, undefined, unbound()));
  assert.match(plan.out, /Switches: owner\/demo has no switch store, so there is none to switch off/);
  const done = await ok(rollback(world, SHA_A, APPLY, unbound()));
  assert.equal(deployments(done).length, 1);
  assert.deepEqual(kvWrites(done), []);
  assert.match(done.out, /1\. Rolled back at .* live went from b{40} back to a{40}\.\n2\. What was seen: "MP pages are blank"/);
  assert.match(done.out, /3\. Switched off with it, because it was not on when aaaaaaa was last live: nothing\n4\. Live now: commit a{40}; the app has no switch store, so no switch is on/);
  assert.match(done.out, /6\. To put it back, which needs the owner's word: a new release \(release\.yml\) of a commit that fixes it\n/);
  assert.match(done.out, /\(This report is not kept anywhere: the app has no switch store\. Send it now\.\)\ndone$/);
  const twice = await ok(rollback(world, SHA_A, APPLY, unbound()));
  assert.match(twice.out, /live is already running a{40}; nothing was changed/);
  assert.doesNotMatch(twice.out, /AFTER-REPORT/);
});
