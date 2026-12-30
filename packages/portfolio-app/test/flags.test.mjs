// Showing and turning switches, the release view, the release record and the release notes.
// Every run goes through `main` against a fake account; nothing here reaches Cloudflare.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { nextNotes, planFlip, removalCandidates } from "../skills/portfolio-app/scripts/lib/flags.mjs";
import { createFlagsProvider } from "../skills/portfolio-app/reader/flags-provider.mjs";
import { parseFlagsFile } from "../skills/portfolio-app/scripts/lib/flags-file.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { SHA_A, SHA_B, workerVersion, worker } from "./preprod-helpers.mjs";
import {
  DECLARED, LIVE_STORE, NOW, PREPROD_STORE, REPO, cli, cloneOf, flag, flagsJson, flagsWorld, isWrite, logEntries, seedCheck, stored, wranglerText, writeConfig,
} from "./flags-helpers.mjs";
import { cloneWith } from "./preprod-helpers.mjs";

const WORD = "release it and turn on mp-attendance";
const run = (world, argv, opts) => cli(main, world, [...argv, "--repo", REPO, "--clone", opts?.clone ?? cloneOf(), "--config", writeConfig()], opts);
const on = (world, env, names, extra = []) => run(world, ["flags", "on", "--env", env, ...names.flatMap((n) => ["--flag", n]), "--by", "first-mate", ...extra]);
const off = (world, env, names, extra = []) => run(world, ["flags", "off", "--env", env, ...names.flatMap((n) => ["--flag", n]), "--by", "first-mate", ...extra]);
const onNames = (world, store) => Object.entries(stored(world, store, "state")?.flags ?? {}).filter(([, f]) => f.on).map(([n]) => n).sort();
const noSecrets = (out) => {
  for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, ACCOUNT, ...config.allowedEmails]) assert.ok(!out.includes(secret), "no token, account id or email is printed");
};

// --- pre-prod ---------------------------------------------------------------------------------

test("pre-prod: a switch goes on and off with no owner's word, and each flip is logged", async () => {
  const world = flagsWorld();
  const turned = await on(world, "preprod", ["mp-attendance"]);
  assert.equal(turned.code, 0, turned.out);
  assert.match(turned.out, /\+ mp-attendance: off → on/);
  assert.deepEqual(onNames(world, PREPROD_STORE), ["mp-attendance"]);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {}, "live's store is not touched by a pre-prod flip");
  const [entry] = logEntries(world, PREPROD_STORE);
  assert.deepEqual({ kind: entry.kind, by: entry.by, word: entry.word, commit: entry.commit, environment: entry.environment, changes: entry.changes },
    { kind: "flip", by: "first-mate", word: null, commit: SHA_B, environment: "preprod", changes: [{ name: "mp-attendance", from: "off", to: "on" }] });
  assert.equal(entry.at, "2027-01-20T12:00:00Z");
  assert.equal(turned.http.calls.filter(isWrite).length, 1, "one write for the log entry, the state and the notes");
  assert.ok(turned.http.calls.every((c) => c.token === "deploy"), "only the deploy token is used");

  const back = await off(world, "preprod", ["mp-attendance"]);
  assert.equal(back.code, 0, back.out);
  assert.deepEqual(onNames(world, PREPROD_STORE), []);
  assert.equal(logEntries(world, PREPROD_STORE).length, 2, "the log keeps both entries");
  noSecrets(turned.out + back.out);
});

test("a dependency is enforced at the flip: B cannot go on while A is off, in either environment", async () => {
  const world = flagsWorld();
  const refused = await on(world, "preprod", ["mp-attendance-chart"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /✗ "mp-attendance-chart" needs "mp-attendance", which is off in pre-prod/);
  assert.match(refused.out, /nothing was changed — refusing/);
  assert.deepEqual(refused.http.calls.filter(isWrite), []);

  const both = await on(world, "preprod", ["mp-attendance-chart", "mp-attendance"]);
  assert.equal(both.code, 0, both.out);
  assert.deepEqual(onNames(world, PREPROD_STORE), ["mp-attendance", "mp-attendance-chart"]);

  // Independent switches do not hold each other: the owner's second case.
  const alone = await on(flagsWorld(), "preprod", ["bill-search"]);
  assert.equal(alone.code, 0, alone.out);
});

test("a switch the running commit does not declare, a retired one and a misspelt one are refused", async () => {
  // Live's commit does not have bill-search yet; pre-prod's does.
  const { "bill-search": _later, ...older } = DECLARED;
  const world = flagsWorld({ liveDeclared: older });
  const early = await on(world, "production", ["bill-search"], ["--word", WORD]);
  assert.equal(early.code, 1);
  assert.match(early.out, /the commit live is running does not declare "bill-search" in flags\.json/);
  const typo = await off(world, "production", ["mp-atendance"], ["--word", "turn it off"]);
  assert.equal(typo.code, 1);
  assert.match(typo.out, /"mp-atendance" is not a switch of live/);
  const plan = planFlip({ declaration: parseFlagsFile(flagsJson({}, [{ name: "old", settled: "on", removed: "2026-12-01", pr: "https://github.com/owner/demo/pull/4" }])).declaration, state: { flags: {} }, names: ["old"], to: "on", environment: "production" });
  assert.match(plan.problems[0], /"old" was retired; a retired switch is never turned on again/);
});

// --- live -------------------------------------------------------------------------------------

test("live: on needs the owner's words, and the record holds who, when, the words and the commit", async () => {
  const world = flagsWorld({ on: { preprod: ["mp-attendance"] } });
  const wordless = await on(world, "production", ["mp-attendance"]);
  assert.equal(wordless.code, 2);
  assert.match(wordless.out, /turning a switch on in live needs the owner's words for it: --word/);
  assert.deepEqual(wordless.http.calls, [], "refused before a credential is read or a request made");

  const emergencyOn = await on(world, "production", ["mp-attendance"], ["--broken", "the page is blank", "--seen", "https://example.com/demo"]);
  assert.equal(emergencyOn.code, 2);
  assert.match(emergencyOn.out, /--broken and --seen are for switching off something broken; nothing is turned on by them/);
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {});

  const turned = await on(world, "production", ["mp-attendance"], ["--word", WORD]);
  assert.equal(turned.code, 0, turned.out);
  assert.deepEqual(onNames(world, LIVE_STORE), ["mp-attendance"]);
  const [entry] = logEntries(world, LIVE_STORE);
  assert.deepEqual({ by: entry.by, at: entry.at, word: entry.word, commit: entry.commit, kind: entry.kind },
    { by: "first-mate", at: "2027-01-20T12:00:00Z", word: WORD, commit: SHA_A, kind: "flip" });
  assert.match(turned.out, /on the owner's word: "release it and turn on mp-attendance"; live was running a{40}/);
  assert.deepEqual(onNames(world, PREPROD_STORE), ["mp-attendance"], "pre-prod's store is not touched by a live flip");
  noSecrets(turned.out);
});

test("who ran it is required, and is a name: an email address is refused", async () => {
  const world = flagsWorld();
  const anonymous = await run(world, ["flags", "on", "--env", "preprod", "--flag", "bill-search"]);
  assert.equal(anonymous.code, 2);
  assert.match(anonymous.out, /say who is running this: --by <name>/);
  const email = await run(world, ["flags", "on", "--env", "preprod", "--flag", "bill-search", "--by", "someone@example.com"]);
  assert.equal(email.code, 2);
  assert.match(email.out, /--by is a name on one line, not an email address/);
  const fromEnv = await run(world, ["flags", "on", "--env", "preprod", "--flag", "bill-search"], { env: { PORTFOLIO_APP_OPERATOR: "first-mate" } });
  assert.equal(fromEnv.code, 0, fromEnv.out);
});

test("live: an ordinary switch-off needs the owner's words and will not strand what depends on it", async () => {
  const world = flagsWorld({ on: { production: ["mp-attendance", "mp-attendance-chart", "bill-search"] } });
  const wordless = await off(world, "production", ["mp-attendance"]);
  assert.equal(wordless.code, 2);
  assert.match(wordless.out, /switching off in live needs the owner's words .* or, if it is broken, --broken/);

  const stranded = await off(world, "production", ["mp-attendance"], ["--word", "turn attendance off"]);
  assert.equal(stranded.code, 1);
  assert.match(stranded.out, /✗ "mp-attendance" is needed by "mp-attendance-chart", which is stored as on in live: name it too, or pass --with-dependants/);
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search", "mp-attendance", "mp-attendance-chart"]);

  const withThem = await off(world, "production", ["mp-attendance"], ["--word", "turn attendance off", "--with-dependants"]);
  assert.equal(withThem.code, 0, withThem.out);
  assert.match(withThem.out, /- mp-attendance-chart: on → off \(it depends on mp-attendance\)/);
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search"], "the independent switch stays on");
  assert.doesNotMatch(withThem.out, /AFTER-REPORT/, "an ordinary switch-off owes no after-report");
});

test("live: an emergency switch-off needs what broke and what showed it, takes dependants with it, and prints the after-report", async () => {
  const world = flagsWorld({ on: { production: ["mp-attendance", "mp-attendance-chart", "bill-search"] } });
  const half = await off(world, "production", ["mp-attendance"], ["--broken", "MP pages are blank"]);
  assert.equal(half.code, 2);
  assert.match(half.out, /an emergency switch-off needs both --broken "<what broke>" and --seen/);
  const mixed = await off(world, "production", ["mp-attendance"], ["--broken", "x", "--seen", "y", "--word", "z"]);
  assert.equal(mixed.code, 2);

  const done = await off(world, "production", ["mp-attendance"], ["--broken", "MP pages are blank", "--seen", "https://example.com/demo/mp/"]);
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search"]);
  assert.equal(done.http.calls.filter(isWrite).length, 1, "the switch and its dependant go off in one write");
  const [entry] = logEntries(world, LIVE_STORE);
  assert.equal(entry.kind, "emergency-off");
  assert.equal(entry.report_owed, true);
  assert.deepEqual(entry.changes, [{ name: "mp-attendance", from: "on", to: "off" }, { name: "mp-attendance-chart", from: "on", to: "off", because: "mp-attendance" }]);
  const report = done.out.slice(done.out.indexOf("AFTER-REPORT"));
  assert.match(report, /^AFTER-REPORT: owner\/demo, live\. The owner is owed this now\.$/m);
  assert.match(report, /^1\. Switched off at 2027-01-20 12:00 UTC: mp-attendance$/m);
  assert.match(report, /^2\. What was seen: "MP pages are blank" \(https:\/\/example\.com\/demo\/mp\/\)$/m);
  assert.match(report, /^3\. Switched off with it, because it depends on it: mp-attendance-chart$/m);
  assert.match(report, /^4\. Live now: commit a{40}; switches on: bill-search$/m);
  assert.match(report, /^5\. Not touched: the app's data, every other switch, pre-prod/m);
  assert.match(report, /^6\. To put it back, which needs the owner's word: portfolio-app flags on --env production --flag mp-attendance --flag mp-attendance-chart --by <name> --word/m);
  assert.match(report, /^7\. Next: the fix goes to main, then to pre-prod, then back to the owner\.$/m);

  // The report is kept: it can be printed again from the log.
  const again = await run(world, ["flags", "log", "--env", "production", "--entry", entry.id]);
  assert.equal(again.code, 0, again.out);
  assert.ok(again.out.includes(report.trim().split("\n")[1]));
  // Turning A back on, on the owner's word for A, does not bring B back.
  const back = await on(world, "production", ["mp-attendance"], ["--word", "attendance can go back on"]);
  assert.equal(back.code, 0, back.out);
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search", "mp-attendance"]);
  noSecrets(done.out + again.out);
});

test("a switch-off is never blocked by a commit that cannot be read; a turn-on is", async () => {
  const world = flagsWorld({ on: { production: ["mp-attendance"] } });
  world.site.workers.demo = worker([workerVersion("v-untagged", null)]);
  const refused = await on(world, "production", ["bill-search"], ["--word", WORD]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /what live is running could not be read: Worker "demo" is running a version with no commit tag/);
  const done = await off(world, "production", ["mp-attendance"], ["--broken", "blank page", "--seen", "smoke.py"]);
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(onNames(world, LIVE_STORE), []);
  assert.equal(logEntries(world, LIVE_STORE)[0].commit, null);
  assert.match(logEntries(world, LIVE_STORE)[0].commit_problem, /no commit tag/);
});

test("the store is the app's own for that environment: a missing store, another id in the config, and a token without the permission are each refused plainly", async () => {
  const missing = await on(flagsWorld({ stores: false }), "preprod", ["bill-search"]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /no switch store "demo-flags-preprod" exists — create it with: portfolio-app bootstrap --env preprod --flags-only --repo owner\/demo/);

  // The clone's config binds pre-prod's FLAGS to the live store: the tool turns nothing through it.
  const swapped = await run(flagsWorld(), ["flags", "on", "--env", "preprod", "--flag", "bill-search", "--by", "first-mate"],
    { clone: cloneWith({ "wrangler.jsonc": wranglerText({ preprod: LIVE_STORE }), "flags.json": flagsJson(DECLARED) }) });
  assert.equal(swapped.code, 1);
  assert.match(swapped.out, /wrangler\.jsonc binds FLAGS in preprod to a store that is not "demo-flags-preprod"/);
  assert.deepEqual(swapped.http.calls.filter(isWrite), []);

  const readOnly = flagsWorld();
  readOnly.site.kvDeny = { deploy: "write" };
  const refused = await on(readOnly, "preprod", ["bill-search"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /the deploy token \(keychain account cloudflare-deploy-token, or CLOUDFLARE_API_TOKEN\) may not write to the switch store "demo-flags-preprod" — add "Workers KV Storage: Edit" to it/);
  const blind = flagsWorld();
  blind.site.kvDeny = { deploy: "all" };
  const unread = await run(blind, ["flags", "status", "--env", "preprod"]);
  assert.equal(unread.code, 1);
  assert.match(unread.out, /may not read the account's key-value stores — add "Workers KV Storage: Edit" to it/);
  noSecrets(refused.out + unread.out + missing.out);
});

test("an API failure is reported without the account id, and a write the store did not take is not called done", async () => {
  const world = flagsWorld();
  world.site.kvReadFails = true;
  const failed = await run(world, ["flags", "status", "--env", "preprod"]);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /Cloudflare GET \/namespaces\/b{32}\/values\/state \(key-value store\) failed — 10001/);
  noSecrets(failed.out);

  // An error from a part of the tool that names the whole path: the account id is masked there too.
  const noVersion = flagsWorld();
  noVersion.site.workers.demo.deployments[0].versions[0].version_id = "v-gone";
  const lost = await run(noVersion, ["flags", "status", "--env", "production"]);
  assert.equal(lost.code, 1);
  assert.match(lost.out, /Cloudflare GET \/accounts\/<account>\/workers\/scripts\/demo\/versions\/v-gone failed/);
  noSecrets(lost.out);

  const partial = flagsWorld();
  partial.site.kvUnsuccessful = ["state"];
  const notTaken = await on(partial, "preprod", ["bill-search"]);
  assert.equal(notTaken.code, 1);
  assert.match(notTaken.out, /the store did not take "state"/);

  const dropped = flagsWorld();
  dropped.site.kvDropsWrites = true;
  const unconfirmed = await on(dropped, "preprod", ["bill-search"]);
  assert.equal(unconfirmed.code, 1);
  assert.match(unconfirmed.out, /written\. Waiting for the store to show it, up to 180 seconds/);
  assert.match(unconfirmed.out, /✗ it was written, but after 180 seconds the store still does not show "log\/[^"]+", "versions\/state\/[^"]+", "state"/);
  assert.doesNotMatch(unconfirmed.out, /pre-prod now: switches on/, "what is on is not stated from a write that was not seen");
  assert.match(unconfirmed.out, /written, but not confirmed$/);
  assert.equal(unconfirmed.slept, 180_000, "it asked again for three minutes, and no longer");
});

// --- showing ----------------------------------------------------------------------------------

test("flags status shows every switch of one environment, what holds one off, and writes nothing", async () => {
  const world = flagsWorld({ on: { preprod: ["mp-attendance-chart", "bill-search"] } });
  world.site.kv.values[PREPROD_STORE].state = JSON.stringify({ version: 1, flags: { "mp-attendance-chart": { on: true }, "bill-search": { on: true, since: "2027-01-10T12:00:00Z", entry: "x" }, "old-thing": { on: true, since: "2026-12-01T00:00:00Z", entry: "y" } } });
  const r = await run(world, ["flags", "status", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /owner\/demo: switches in pre-prod \(store "demo-flags-preprod"\)/);
  assert.match(r.out, /pre-prod is running b{40}/);
  assert.match(r.out, /bill-search\s+ON  since 2027-01-10 12:00 UTC \(10 days\)/);
  assert.match(r.out, /mp-attendance\s+OFF$/m);
  assert.match(r.out, /mp-attendance-chart\s+OFF\s+STORED ON, HELD OFF: needs mp-attendance\s+\(no log entry: changed outside the tool\)/);
  assert.match(r.out, /old-thing  stored on; not declared by the commit pre-prod runs, so nothing reads it/);
  assert.deepEqual(r.http.calls.filter(isWrite), []);
  assert.ok(r.http.calls.every((c) => c.token === "deploy"));
  noSecrets(r.out);
});

test("flags report: each feature, its state in both places, what the release changes, what stays off, and the removal candidates", async () => {
  const { "bill-search": _later, ...older } = DECLARED;
  const world = flagsWorld({ liveDeclared: older, on: { preprod: ["mp-attendance", "mp-attendance-chart"], production: [] } });
  world.local.github.onBranch = [SHA_B];
  world.local.github.deployments = [{ id: 1, sha: SHA_B, environment: "preprod", statuses: ["success"] }];
  world.local.merged = ["open every seat's MP page", { subject: "add attendance figures behind a switch", body: "Each MP's page gets the figures.\n\nFlag: mp-attendance" }];
  const r = await run(world, ["flags", "report"]);
  assert.equal(r.code, 0, r.out);
  const expected = `owner/demo: what a release would do. Read 2027-01-20 12:00 UTC.

Pre-prod is running   bbbbbbb   deployed 2026-12-28 06:25 UTC
                      release gate: passes
Live is running       aaaaaaa   deployed 2026-12-28 06:25 UTC

A release would move live from aaaaaaa to bbbbbbb. 2 merged changes:
  not behind a switch (goes live with the release): 1
    - open every seat's MP page   (no "Flag:" line)
  behind a switch (shows only where its switch is on): 1
    - add attendance figures behind a switch   [mp-attendance]
  A change counts as behind a switch only when its commit message says so, on a line "Flag: <name>". One with no such line is counted as not behind a switch.

Features behind a switch
  Feature               What a visitor will see                       Pre-prod   Live now   After this release
  bill-search           A search box on each state's bill list.       OFF        -          OFF                  code arrives, stays off
  mp-attendance         Each MP's attendance figures on their page.   ON         OFF        OFF                  code is already live, switched off
  mp-attendance-chart   Those figures as a chart.                     ON         OFF        OFF                  code is already live, switched off

The release turns nothing on. To turn a feature on in live, name it.
  Can be turned on after this release:   mp-attendance; mp-attendance-chart (only together with, or after, mp-attendance)
  Cannot be turned on yet:               bill-search (off in pre-prod, so it has not been judged)
Since the last release:                  no emergency switch-off, no rollback
Candidates for removal (the owner decides; the tool removes nothing): none
Look here (pre-prod):
    mp-attendance: https://preprod.example.com/demo/mp/`;
  assert.equal(r.out.replace(/deployed \d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "deployed 2026-12-28 06:25 UTC"), expected);
  assert.deepEqual(r.http.calls.filter(isWrite), [], "the view reads only");
  noSecrets(r.out);
});

test("flags report: a refused gate, an emergency since the last release, a switch a release would hold off, and the candidates", async () => {
  // In pre-prod's commit bill-search has come to depend on mp-attendance, which is off in live.
  const next = { ...DECLARED, "bill-search": flag({ description: "A search box.", depends_on: ["mp-attendance"], added: "2026-11-01" }), "never-used": flag({ description: "An idea.", added: "2026-12-01" }) };
  const world = flagsWorld({ declared: next, liveDeclared: DECLARED, on: { production: ["bill-search"], preprod: ["bill-search", "mp-attendance"] } });
  world.site.kv.values[LIVE_STORE]["log/2027-01-05T00:00:00Z-00000001"] = JSON.stringify({ id: "2027-01-05T00:00:00Z-00000001", at: "2027-01-05T00:00:00Z", kind: "release", environment: "production", changes: [], by: "x", released: SHA_A, notes: [] });
  world.site.kv.values[LIVE_STORE]["log/2027-01-09T00:00:00Z-00000002"] = JSON.stringify({ id: "2027-01-09T00:00:00Z-00000002", at: "2027-01-09T00:00:00Z", kind: "emergency-off", environment: "production", changes: [{ name: "mp-attendance", from: "on", to: "off" }], by: "x" });
  const r = await run(world, ["flags", "report"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /release gate: REFUSES \(.*\)\. This commit cannot be released yet\./);
  assert.match(r.out, /bill-search\s+A search box\.\s+ON\s+ON\s+OFF\s+WOULD GO OFF: it now needs mp-attendance, off in live/);
  assert.match(r.out, /WARNING: this release would switch off bill-search in live\. Turn on what it needs with the release/);
  assert.match(r.out, /The release turns nothing on\./);
  assert.match(r.out, /Since the last release:\s+1 emergency switch-off \(mp-attendance on 2027-01-09\)/);
  assert.match(r.out, /- never-used: off in both places for 50 days: finish it or scratch it/);

  const candidates = removalCandidates({ declaration: parseFlagsFile(flagsJson(DECLARED)).declaration, now: NOW,
    live: { flags: { "bill-search": { on: true, since: "2027-01-01T00:00:00Z" }, "mp-attendance": { on: true, since: "2027-01-10T00:00:00Z" } } }, preprod: { flags: {} } });
  assert.deepEqual(candidates.map((c) => c.name), ["bill-search"], "on in live for 14 days is one; on for 10 days, or off for 21, is not yet");
});

const REMOVED = (name) => ({ name, settled: "on", removed: "2027-01-15", pr: "https://github.com/owner/demo/pull/7" });
const without = (name) => Object.fromEntries(Object.entries(DECLARED).filter(([n]) => n !== name));

test("flags report: a release that turns a feature on in live says so, and never says it turns nothing on", async () => {
  const cases = {
    "live was rolled back past the switch, which is still stored on": {
      world: flagsWorld({ liveDeclared: without("bill-search"), on: { production: ["bill-search"] } }), name: "bill-search", row: /bill-search\s.*\s-\s+ON\s+WOULD GO ON: its switch is already on in live's store/ },
    "the new commit drops the dependency that held it off": {
      world: flagsWorld({ declared: { ...DECLARED, "mp-attendance-chart": flag() }, liveDeclared: DECLARED, on: { production: ["mp-attendance-chart"] } }), name: "mp-attendance-chart", row: /mp-attendance-chart\s.*\sOFF\s+ON\s+WOULD GO ON/ },
    "the new commit removes a switch that is off in live and keeps the feature": {
      world: flagsWorld({ declared: without("bill-search"), liveDeclared: DECLARED }), retired: "bill-search", name: "bill-search", row: /bill-search\s.*\sOFF\s+always on\s+WOULD GO ON: the switch is removed, the feature stays/ },
    "the same, for a switch live never had": {
      world: flagsWorld({ declared: without("bill-search"), liveDeclared: without("bill-search") }), retired: "bill-search", name: "bill-search", row: /bill-search\s+\(its switch was removed in https:\/\/github\.com\/owner\/demo\/pull\/7\)\s+-\s+-\s+always on\s+WOULD GO ON/ },
  };
  for (const [what, { world, name, row, retired }] of Object.entries(cases)) {
    if (retired) world.local.commits[SHA_B] = flagsJson(without(retired), [REMOVED(retired)]);
    const r = await run(world, ["flags", "report"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, row, what);
    assert.ok(r.out.includes(`WARNING: this release would turn on ${name} in live`), what);
    assert.doesNotMatch(r.out, /turns nothing on/, what);
  }
  // A feature that is on in live already, by its switch or without one, does not go on.
  for (const live of [flagsJson(DECLARED), flagsJson(without("bill-search"), [REMOVED("bill-search")])]) {
    const world = flagsWorld({ on: { production: ["bill-search"] } });
    world.local.commits = { [SHA_A]: live, [SHA_B]: flagsJson(without("bill-search"), [REMOVED("bill-search")]) };
    const r = await run(world, ["flags", "report"]);
    assert.doesNotMatch(r.out, /WOULD GO ON/);
    assert.match(r.out, /The release turns nothing on\./);
  }
});

test("flags report describes no release when the clone does not have the commit live runs", async () => {
  const world = flagsWorld();
  delete world.local.commits[SHA_A];
  const r = await run(world, ["flags", "report"]);
  assert.match(r.out, /Live is running\s+unknown: .*does not have commit a{40} \(git fetch, then run again\)/);
  assert.match(r.out, /A release cannot be described until both commits can be read, each with a sound flags\.json\./);
  assert.doesNotMatch(r.out, /turns nothing on/);
});

// --- the release record and the release notes ---------------------------------------------------

test("flags release records the commit, the approved notes and the switches turned on, on the owner's word", async () => {
  const world = flagsWorld({ on: { preprod: ["mp-attendance"] } });
  const release = (extra) => run(world, ["flags", "release", "--env", "production", "--by", "first-mate", ...extra]);
  assert.equal((await release(["--sha", SHA_A, "--note", "Faster first load."])).code, 2, "live needs the owner's words");
  const wrongCommit = await release(["--sha", SHA_B, "--word", WORD]);
  assert.equal(wrongCommit.code, 1);
  assert.match(wrongCommit.out, /live is not running b{40}: it is running a{40}\. Record a release after it has finished\./);
  assert.equal((await release(["--sha", SHA_A, "--word", WORD, "--note", "two\nlines"])).code, 2, "a note is one line");
  assert.deepEqual(world.site.kv.values[LIVE_STORE], {}, "nothing was recorded by a refused release");

  const done = await release(["--sha", SHA_A, "--word", WORD, "--note", "MP pages open for every seat.", "--flag", "mp-attendance"]);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /the release of a{40} to live is recorded/);
  const [entry] = logEntries(world, LIVE_STORE);
  assert.deepEqual({ kind: entry.kind, released: entry.released, notes: entry.notes, word: entry.word, by: entry.by, changes: entry.changes },
    { kind: "release", released: SHA_A, notes: ["MP pages open for every seat."], word: WORD, by: "first-mate", changes: [{ name: "mp-attendance", from: "off", to: "on" }] });
  assert.deepEqual(onNames(world, LIVE_STORE), ["mp-attendance"]);

  const log = await run(world, ["flags", "log", "--env", "production"]);
  assert.match(log.out, /release  by first-mate\n\s+released a{40}\n\s+mp-attendance: off → on\n\s+mp-attendance: relied on the pre-prod check \S+\n\s+note: MP pages open for every seat\./);
});

test("release notes: a switch that is off in live, or not yet released, never appears by name, description or note", async () => {
  const world = flagsWorld({ on: { preprod: ["mp-attendance", "mp-attendance-chart", "bill-search"] } });
  const live = (argv) => run(world, [...argv, "--env", "production"]);
  const served = async () => JSON.parse((await live(["flags", "notes"])).out);
  const everything = () => JSON.stringify(stored(world, LIVE_STORE, "release-notes")) + JSON.stringify(world.site.kv.values[LIVE_STORE].state ?? "");
  /** Nothing of `name` — its name, its description, its visitor-facing note — in what the page serves or in the stored document. */
  const absent = async (name) => {
    const page = JSON.stringify(await served());
    const doc = JSON.stringify(stored(world, LIVE_STORE, "release-notes"));
    for (const text of [name, DECLARED[name].description, DECLARED[name].release_note]) {
      assert.ok(!page.includes(text), `the page does not serve "${text}"`);
      assert.ok(!doc.includes(text), `the stored release notes do not hold "${text}"`);
    }
  };

  // 1. A release with a plain note and one switch. The two other switches are in live's code, and on in pre-prod, but off in live.
  assert.equal((await live(["flags", "release", "--sha", SHA_A, "--by", "first-mate", "--word", WORD, "--note", "MP pages open for every seat.", "--flag", "mp-attendance"])).code, 0);
  assert.deepEqual(await served(), { entries: [
    { date: "2027-01-20", note: "MP pages open for every seat." },
    { date: "2027-01-20", note: "MP pages now show attendance figures." },
  ], updated: "2027-01-20T12:00:00Z" });
  await absent("mp-attendance-chart");
  await absent("bill-search");
  assert.ok(!JSON.stringify(await served()).includes("mp-attendance"), "what the page serves names no switch at all, not even one that is on");
  assert.ok(!JSON.stringify(await served()).includes(DECLARED["mp-attendance"].description), "nor the reviewer's description of one");

  // 2. An emergency switch-off takes the feature's line away at once.
  assert.equal((await live(["flags", "off", "--flag", "mp-attendance", "--by", "first-mate", "--broken", "blank pages", "--seen", "smoke.py"])).code, 0);
  assert.deepEqual((await served()).entries, [{ date: "2027-01-20", note: "MP pages open for every seat." }]);
  await absent("mp-attendance");

  // 3. Turned on again with its dependant: both lines appear; the third switch still does not.
  assert.equal((await live(["flags", "on", "--flag", "mp-attendance", "--flag", "mp-attendance-chart", "--by", "first-mate", "--word", "both on"])).code, 0);
  assert.deepEqual((await served()).entries.map((e) => e.note).sort(), ["Attendance is also drawn as a chart.", "MP pages now show attendance figures.", "MP pages open for every seat."]);
  await absent("bill-search");

  // 4. A state changed outside the tool: the dependency is switched off in the store alone. The
  //    stored document still holds both lines; what is served holds neither feature.
  const state = stored(world, LIVE_STORE, "state");
  state.flags["mp-attendance"].on = false;
  world.site.kv.values[LIVE_STORE].state = JSON.stringify(state);
  assert.deepEqual((await served()).entries, [{ date: "2027-01-20", note: "MP pages open for every seat." }], "a switch held off by its dependency is off for the notes too");
  assert.ok(everything().includes("mp-attendance"), "(the stored document had it, so the filter at serving time is what kept it out)");

  // Pre-prod's own notes are pre-prod's: a flip there never reaches live's document.
  const before = world.site.kv.values[LIVE_STORE]["release-notes"];
  assert.equal((await run(world, ["flags", "off", "--env", "preprod", "--flag", "bill-search", "--by", "first-mate"])).code, 0);
  assert.equal(world.site.kv.values[LIVE_STORE]["release-notes"], before);
});

test("release notes: a removed switch keeps its line when the feature stayed, and loses it when the feature was scratched", () => {
  const at = "2027-02-01T00:00:00Z";
  const notes = { version: 1, updated: "x", entries: [
    { date: "2027-01-20", kind: "feature", flag: "kept", note: "Kept feature." },
    { date: "2027-01-20", kind: "feature", flag: "dropped", note: "Dropped feature." },
    { date: "2027-01-19", kind: "change", note: "A fix.", commit: SHA_A },
  ] };
  const record = { version: 1, live: SHA_A, releases: [{ sha: SHA_A, at: "2027-01-19T00:00:00Z", notes: [{ note: "A fix.", at: "2027-01-19T00:00:00Z", withdrawn: null }] }] };
  const retired = [{ name: "kept", settled: "on", removed: "2027-02-01", pr: "https://github.com/owner/demo/pull/7" }, { name: "dropped", settled: "scratched", removed: "2027-02-01", pr: "https://github.com/owner/demo/pull/8" }];
  const { declaration } = parseFlagsFile(flagsJson({}, retired));
  // The store still holds both as on: nothing is deleted from it, so a rollback finds them.
  const state = { flags: { kept: { on: true }, dropped: { on: true } } };
  const { doc } = nextNotes(notes, { declaration, state, record, at, refresh: true });
  assert.deepEqual(doc.entries, [{ date: "2027-01-20", kind: "feature", flag: "kept", note: "Kept feature." }, { date: "2027-01-19", kind: "change", note: "A fix.", commit: SHA_A }]);
});

/** Live's served notes, and ways to move live to a commit and record it. */
function liveNotes(world) {
  const record = (command, flag, sha, extra) => run(world, ["flags", command, "--env", "production", flag, sha, "--by", "first-mate", ...extra]);
  return {
    notes: async () => JSON.parse((await run(world, ["flags", "notes", "--env", "production"])).out).entries.map((e) => e.note).sort(),
    runs: (sha, flags = DECLARED, retired = []) => {
      world.local.commits[sha] = flagsJson(flags, retired);
      world.site.workers.demo = worker([workerVersion(`v-${sha[0]}`, sha)]);
      // A commit the world did not start with passed its checks on pre-prod too, with every switch on.
      if (!stored(world, PREPROD_STORE, `checks/${sha}`)) seedCheck(world, sha, Object.keys(flags));
    },
    release: (sha, extra = []) => record("release", "--sha", sha, ["--word", WORD, ...extra]),
    rolledBack: (sha, extra = BROKEN) => record("rolled-back", "--to", sha, extra),
  };
}
const ok = async (running) => { const r = await running; assert.equal(r.code, 0, r.out); return r; };
const SHA_C = "c".repeat(40);
const BROKEN = ["--broken", "blank page", "--seen", "smoke.py"];
const SEARCH = DECLARED["bill-search"].release_note;
const ATTENDANCE = DECLARED["mp-attendance"].release_note;
const CHART = DECLARED["mp-attendance-chart"].release_note;

test("release notes: a feature whose switch was removed, then rolled back and switched off, loses its line", async () => {
  const world = flagsWorld();
  const live = liveNotes(world);
  await ok(live.release(SHA_A, ["--flag", "bill-search"]));
  live.runs(SHA_B, without("bill-search"), [REMOVED("bill-search")]);
  await ok(live.release(SHA_B));
  assert.deepEqual(await live.notes(), [SEARCH], "the feature stayed, so its line does");
  live.runs(SHA_A);
  await ok(off(world, "production", ["bill-search"], BROKEN));
  assert.deepEqual(await live.notes(), []);
  assert.deepEqual(stored(world, LIVE_STORE, "release-notes").entries, []);
});

test("release notes: a switch-off while the running commit cannot be read takes away its own line and no other", async () => {
  const world = flagsWorld();
  await on(world, "production", ["bill-search", "mp-attendance"], ["--word", WORD]);
  const running = world.site.workers.demo;
  world.site.workers.demo = worker([workerVersion("v-untagged", null)]);
  // The clone's flags.json has moved on: bill-search is retired there and mp-attendance is not known.
  const clone = cloneWith({ "wrangler.jsonc": wranglerText(), "flags.json": flagsJson({}, [REMOVED("bill-search")]) });
  const done = await run(world, ["flags", "off", "--env", "production", "--flag", "bill-search", "--by", "first-mate", ...BROKEN], { clone });
  assert.equal(done.code, 0, done.out);
  world.site.workers.demo = running;
  assert.deepEqual(await liveNotes(world).notes(), [ATTENDANCE]);
});

const HELD = { ...DECLARED, "bill-search": flag({ release_note: SEARCH, depends_on: ["mp-attendance"] }) };

test("live: a switch that was held off goes on again only when it is named, and is recorded and dated as a turn-on", async () => {
  const world = flagsWorld({ on: { production: ["bill-search"] } });
  const live = liveNotes(world);
  await ok(live.release(SHA_A));
  assert.deepEqual(await live.notes(), [SEARCH]);
  live.runs(SHA_B, HELD);
  const held = await ok(live.release(SHA_B));
  assert.match(held.out, /- bill-search: on → off \(by the code that went live\)/);
  assert.deepEqual(await live.notes(), []);
  assert.deepEqual(logEntries(world, LIVE_STORE).at(-1).on_after, []);

  const before = JSON.stringify(world.site.kv.values[LIVE_STORE]);
  for (const attempt of [on(world, "production", ["mp-attendance"], ["--word", WORD]), live.release(SHA_B, ["--flag", "mp-attendance"])]) {
    const refused = await attempt;
    assert.equal(refused.code, 1);
    assert.match(refused.out, /✗ "bill-search" was off in live and would be on after this: .* Add --flag bill-search, or switch it off first/);
  }
  assert.equal(JSON.stringify(world.site.kv.values[LIVE_STORE]), before, "a refusal writes nothing");

  const both = await ok(on(world, "production", ["mp-attendance", "bill-search"], ["--word", "both on"]));
  assert.match(both.out, /\+ bill-search: off → on/);
  assert.doesNotMatch(both.out, /already on/);
  assert.deepEqual(logEntries(world, LIVE_STORE).at(-1).changes, [{ name: "mp-attendance", from: "off", to: "on" }, { name: "bill-search", from: "off", to: "on" }]);
  assert.deepEqual(await live.notes(), [SEARCH, ATTENDANCE].sort());
  assert.equal(stored(world, LIVE_STORE, "release-notes").entries.find((e) => e.flag === "bill-search").date, "2027-01-20");
});

test("pre-prod: a held switch that comes back on needs no naming, and the plan and the log show it", async () => {
  const world = flagsWorld({ declared: HELD, on: { preprod: ["bill-search"] } });
  const turned = await ok(on(world, "preprod", ["mp-attendance"]));
  assert.match(turned.out, /\+ bill-search: off → on \(it depends on mp-attendance\)/);
  assert.deepEqual(logEntries(world, PREPROD_STORE)[0].changes, [{ name: "mp-attendance", from: "off", to: "on" }, { name: "bill-search", from: "off", to: "on", because: "mp-attendance" }]);
});

test("flags release: a feature the release itself turns on must be named, with its switch or without one", async () => {
  // Live was rolled back past bill-search, which stayed stored on; then the code comes again.
  for (const again of [[DECLARED], [without("bill-search"), [REMOVED("bill-search")]]]) {
    const world = flagsWorld({ liveDeclared: without("bill-search") });
    const live = liveNotes(world);
    await ok(live.release(SHA_A));
    live.runs(SHA_B);
    await ok(live.release(SHA_B, ["--flag", "bill-search"]));
    live.runs(SHA_A, without("bill-search"));
    const back = await ok(live.rolledBack(SHA_A));
    assert.match(back.out, /- bill-search: on → off \(by the code that went live\)/);
    assert.deepEqual(await live.notes(), []);
    await ok(on(world, "production", ["mp-attendance"], ["--word", WORD]));
    live.runs(SHA_C, ...again);
    const unnamed = await live.release(SHA_C);
    assert.equal(unnamed.code, 1);
    assert.match(unnamed.out, /"bill-search" was off in live and would be on after this/);
    assert.match(unnamed.out, again.length > 1 ? /or roll back: a feature whose switch was removed cannot be switched off/ : /or switch it off first/);
    const named = await ok(live.release(SHA_C, ["--flag", "bill-search"]));
    assert.match(named.out, /\+ bill-search: off → on/);
    assert.deepEqual(await live.notes(), [ATTENDANCE, SEARCH].sort());
  }
});

test("flags rolled-back: a named switch the older code serves as off is turned on in the store, not called already on", async () => {
  const world = flagsWorld();
  const live = liveNotes(world);
  await ok(live.release(SHA_A));
  live.runs(SHA_C, without("bill-search"), [REMOVED("bill-search")]);
  await ok(live.release(SHA_C, ["--flag", "bill-search"]));
  assert.deepEqual(onNames(world, LIVE_STORE), [], "the feature is on by its code, not by the store");
  live.runs(SHA_A);
  const back = await ok(live.rolledBack(SHA_A, ["--word", "go back, and keep bill search on", "--flag", "bill-search"]));
  assert.match(back.out, /\+ bill-search: off → on/);
  assert.doesNotMatch(back.out, /already on|on → off/);
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search"]);
  assert.deepEqual(logEntries(world, LIVE_STORE).at(-1).on_after, ["bill-search"]);
  await assertServed(world, [SEARCH]);
});

test("flags release: a named switch that the release itself held off is turned on with what it now needs", async () => {
  const world = flagsWorld({ on: { production: ["bill-search"] } });
  const live = liveNotes(world);
  await ok(live.release(SHA_A));
  live.runs(SHA_B, HELD);
  const done = await ok(live.release(SHA_B, ["--flag", "mp-attendance", "--flag", "bill-search"]));
  assert.doesNotMatch(done.out, /already on/);
  assert.deepEqual(logEntries(world, LIVE_STORE).at(-1).on_after, ["bill-search", "mp-attendance"]);
  assert.deepEqual(await live.notes(), [SEARCH, ATTENDANCE].sort());
});

test("flags rolled-back to the release already recorded as live refuses a named switch and points to flags on", async () => {
  const world = flagsWorld();
  const live = liveNotes(world);
  await ok(live.release(SHA_A, ["--note", "From A."]));
  const before = JSON.stringify(world.site.kv.values[LIVE_STORE]);
  const refused = await live.rolledBack(SHA_A, ["--word", WORD, "--flag", "bill-search"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /no rollback to record: turn the switch on with flags on --env production --flag bill-search/);
  assert.equal(JSON.stringify(world.site.kv.values[LIVE_STORE]), before);
  await assertServed(world, ["From A."]);
  assert.match((await ok(live.rolledBack(SHA_A))).out, /already the release recorded as live in live; nothing was written/);
  await ok(on(world, "production", ["bill-search"], ["--word", WORD]));
  assert.deepEqual(onNames(world, LIVE_STORE), ["bill-search"]);
  await assertServed(world, ["From A.", SEARCH]);
});

test("flags off refuses a switch that was removed with its feature kept: nothing is written and its line is still served", async () => {
  // Stored on from before its removal, and never stored on at all: the feature is on either way.
  for (const switchedOn of [true, false]) {
    const world = flagsWorld();
    const live = liveNotes(world);
    await ok(live.release(SHA_A, switchedOn ? ["--flag", "bill-search"] : []));
    live.runs(SHA_B, without("bill-search"), [REMOVED("bill-search")]);
    await ok(live.release(SHA_B, switchedOn ? [] : ["--flag", "bill-search"]));
    const before = JSON.stringify(world.site.kv.values[LIVE_STORE]);
    const served = await live.notes();
    assert.deepEqual(served, switchedOn ? [SEARCH] : []);
    for (const why of [BROKEN, ["--word", "turn search off"]]) {
      const refused = await off(world, "production", ["bill-search"], why);
      assert.equal(refused.code, 1);
      assert.match(refused.out, /✗ "bill-search" was removed as a switch and its feature kept: it is always on .* Only a rollback or a new release does/);
      assert.doesNotMatch(refused.out, /AFTER-REPORT|already off/);
    }
    assert.equal(JSON.stringify(world.site.kv.values[LIVE_STORE]), before);
    assert.deepEqual(await live.notes(), served);
  }
});

test("flags report: a switch whose turn-on would bring another back is offered with that other one", async () => {
  const world = flagsWorld({ declared: HELD, liveDeclared: DECLARED, on: { production: ["bill-search"], preprod: ["bill-search", "mp-attendance"] } });
  const r = await ok(run(world, ["flags", "report"]));
  assert.match(r.out, /Can be turned on after this release: .*mp-attendance \(bill-search would come back on with it and must be named too\)/);
});

test("what is on is what is served: a switch scratched while stored on is in no report, and a store that cannot be judged says so", async () => {
  const scratched = { ...REMOVED("bill-search"), settled: "scratched" };
  const world = flagsWorld({ on: { production: ["bill-search", "mp-attendance", "mp-attendance-chart"] } });
  world.local.commits[SHA_A] = flagsJson(without("bill-search"), [scratched]);
  const done = await ok(off(world, "production", ["mp-attendance-chart"], BROKEN));
  assert.match(done.out, /live now: switches on: mp-attendance\. /);
  assert.match(done.out, /4\. Live now: commit a{40}; switches on: mp-attendance$/m);

  world.site.workers.demo = worker([workerVersion("v-untagged", null)]);
  const blind = await ok(off(world, "production", ["mp-attendance"], BROKEN));
  assert.match(blind.out, /4\. Live now: commit unknown \(.*\); switches stored as on: bill-search \(which of them it serves could not be read\)$/m);
});

test("a flags.json with a faulty entry: the report describes no release, notes and off say so, and a switch-off still goes through", async () => {
  const faulty = { ...DECLARED, "bill-search": flag({ release_note: "x".repeat(201) }) };
  const world = flagsWorld({ declared: faulty, liveDeclared: DECLARED, on: { production: ["bill-search"] } });
  const report = await ok(run(world, ["flags", "report"]));
  assert.match(report.out, /Pre-prod is running\s+unknown: the flags\.json of the commit pre-prod runs does not pass "flags check": switch "bill-search": "release_note" must be at most 200 characters/);
  assert.match(report.out, /A release cannot be described/);
  assert.doesNotMatch(report.out, /turns nothing on/);

  world.local.commits[SHA_A] = flagsJson(faulty);
  const doubt = /! the flags\.json of the commit live runs does not pass "flags check": switch "bill-search"/;
  assert.match((await ok(run(world, ["flags", "notes", "--env", "production"]))).out, doubt);
  const done = await ok(off(world, "production", ["bill-search"], BROKEN));
  assert.match(done.out, doubt);
  assert.deepEqual(onNames(world, LIVE_STORE), []);
});

// --- withdrawn notes --------------------------------------------------------------------------

/** What the page of an app serves from live's store, through the provider. */
const provided = async (world) => (await createFlagsProvider({
  declared: JSON.parse(flagsJson(DECLARED)), memoMs: 0, store: { get: async (key) => stored(world, LIVE_STORE, key) },
}).releaseNotes()).entries.map((e) => e.note).sort();
/** Live's plain notes, the same in the stored public document, in the tool's output and in the provider's. */
async function assertServed(world, expected) {
  const sorted = [...expected].sort();
  assert.deepEqual(stored(world, LIVE_STORE, "release-notes").entries.map((e) => e.note).sort(), sorted);
  assert.deepEqual(await liveNotes(world).notes(), sorted);
  assert.deepEqual(await provided(world), sorted);
}

test("a recorded rollback withdraws the notes of the later releases, and recording one of them again serves its own", async () => {
  const world = flagsWorld();
  const live = liveNotes(world);
  await ok(live.release(SHA_A, ["--note", "From A."]));
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--note", "From B."]));
  live.runs(SHA_C);
  await ok(live.release(SHA_C, ["--note", "From C."]));
  await assertServed(world, ["From A.", "From B.", "From C."]);

  live.runs(SHA_A);
  assert.equal((await live.rolledBack(SHA_A, [])).code, 2, "live needs the owner's words, or what broke");
  assert.equal((await live.rolledBack(SHA_A, [...BROKEN, "--flag", "bill-search"])).code, 2, "nothing is turned on by --broken");
  const wrongWay = await live.release(SHA_A);
  assert.equal(wrongWay.code, 1);
  assert.match(wrongWay.out, /is an earlier release than c{40}, .*: record a rollback with flags rolled-back/);
  const back = await ok(live.rolledBack(SHA_A));
  assert.match(back.out, /no longer served: From B\.\n\s+no longer served: From C\./);
  await assertServed(world, ["From A."]);
  const [entry] = logEntries(world, LIVE_STORE).slice(-1);
  assert.deepEqual({ kind: entry.kind, released: entry.released, withdrawn: entry.withdrawn, broken: entry.broken }, { kind: "rollback", released: SHA_A, withdrawn: ["From B.", "From C."], broken: "blank page" });
  const kept = stored(world, LIVE_STORE, "releases").releases.at(-1).notes[0];
  assert.deepEqual({ note: kept.note, at: kept.withdrawn.at, why: kept.withdrawn.why, entry: kept.withdrawn.entry }, { note: "From C.", at: entry.at, why: `live was rolled back to ${SHA_A}: blank page`, entry: entry.id });

  // A flip rebuilds the document and brings no withdrawn note back.
  await ok(on(world, "production", ["bill-search"], ["--word", WORD]));
  await assertServed(world, ["From A.", SEARCH]);

  live.runs(SHA_C);
  const later = await live.rolledBack(SHA_C);
  assert.equal(later.code, 1);
  assert.match(later.out, /is a later release than a{40}/);
  assert.match((await ok(live.release(SHA_C))).out, /served again: From C\./);
  await assertServed(world, ["From A.", "From C.", SEARCH]);
});

test("a rollback to a commit the release record has never seen is refused, and so is one live is not running", async () => {
  const world = flagsWorld();
  const live = liveNotes(world);
  live.runs(SHA_B);
  await ok(live.release(SHA_B, ["--note", "From B."]));
  const early = await live.rolledBack(SHA_B.replaceAll("b", "a"));
  assert.match(early.out, /live is not running a{40}: it is running b{40}\. Record a rollback after it has finished\./);
  live.runs(SHA_A);
  const before = JSON.stringify(world.site.kv.values[LIVE_STORE]);
  const unseen = await live.rolledBack(SHA_A);
  assert.equal(unseen.code, 1);
  assert.match(unseen.out, /✗ the release record of live has never seen a{40}/);
  assert.equal(JSON.stringify(world.site.kv.values[LIVE_STORE]), before);
});

test("flags withdraw-note takes one note away for a stated reason, for good, and a replacement is recorded the normal way", async () => {
  const world = flagsWorld();
  const live = liveNotes(world);
  await ok(live.release(SHA_A, ["--note", "MP pages opne.", "--note", "Faster first load."]));
  const withdraw = (note, extra = ["--reason", "a typing mistake"]) => run(world, ["flags", "withdraw-note", "--env", "production", "--note", note, "--by", "first-mate", ...extra]);
  assert.match((await withdraw("MP pages opne.", [])).out, /say why the note is withdrawn: --reason/);
  assert.equal((await withdraw("Never recorded.")).code, 1);
  await ok(withdraw("MP pages opne."));
  await assertServed(world, ["Faster first load."]);
  const [entry] = logEntries(world, LIVE_STORE).slice(-1);
  assert.deepEqual({ kind: entry.kind, by: entry.by, withdrawn: entry.withdrawn, reason: entry.reason }, { kind: "note-withdrawn", by: "first-mate", withdrawn: ["MP pages opne."], reason: "a typing mistake" });
  assert.match((await ok(run(world, ["flags", "log", "--env", "production"]))).out, /withdrawn note: MP pages opne\.\n\s+reason: a typing mistake/);
  assert.equal((await withdraw("MP pages opne.")).code, 1, "it was withdrawn already");

  await ok(live.release(SHA_A, ["--note", "MP pages open."]));
  await assertServed(world, ["Faster first load.", "MP pages open."]);
  live.runs(SHA_B);
  await ok(live.release(SHA_B));
  live.runs(SHA_A);
  await ok(live.rolledBack(SHA_A));
  await assertServed(world, ["Faster first load.", "MP pages open."]);
});
