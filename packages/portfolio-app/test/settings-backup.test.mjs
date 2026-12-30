// The settings-store backup: the Worker's code against stand-in bindings, its setup by
// bootstrap-site and by the bootstrap that creates a store, and `flags restore`. Stand-ins only:
// that Cloudflare takes these calls, runs the Worker on its timer and refuses a locked delete
// is shown only by a real run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { applyBackup, backupSource, planBackup } from "../skills/portfolio-app/scripts/lib/backup.mjs";
import * as entry from "../skills/portfolio-app/scripts/worker/settings-backup.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN } from "./helpers.mjs";
import { backupFetch, bucketBinding, kvBinding, takeSnapshot } from "./backup-helpers.mjs";
import { LIVE_STORE, NOW, PREPROD_STORE, REPO, cloneOf, delayed, flagsRun, flagsWorld, logEntries, stored, wait, writeConfig } from "./flags-helpers.mjs";

const { backup, snapshotName, default: worker } = entry;
const AT = Date.UTC(2027, 0, 19, 3, 23, 0);
const DAY = "2027-01-19";

// --- the Worker ---------------------------------------------------------------------------------

function bindings(stores, objects = {}, options = {}) {
  const env = { STORES: JSON.stringify(Object.keys(stores).map((title) => ({ title, binding: title }))), BACKUP: bucketBinding(objects) };
  for (const [title, values] of Object.entries(stores)) env[title] = kvBinding(values, options);
  return env;
}
const parsed = (objects, name) => JSON.parse(objects[name]);

test("one dated object for each store holds every key as the store has it, however many pages the list takes", async () => {
  const objects = {};
  const stores = { "a-flags": { state: '{"v":1}', "log/x": "{}", "versions/state/x~0": "{}" }, "a-flags-preprod": {} };
  const done = await backup(bindings(stores, objects, { page: 1 }), { now: () => AT });
  assert.deepEqual(done.written, ["a-flags.2027-01-19T032300Z.json", "a-flags-preprod.2027-01-19T032300Z.json"]);
  const live = parsed(objects, done.written[0]);
  assert.equal(live.complete, true);
  assert.deepEqual({ ...live.keys }, stores["a-flags"]);
  assert.deepEqual({ ...parsed(objects, done.written[1]).keys }, {});
  // Three list pages, three reads and one write; one list and one write.
  assert.equal(done.operations, 9);
});

test("over the operation limit a snapshot is named partial, says so, reads the documents first, and the run fails; later stores still get theirs", async () => {
  const objects = {};
  const big = { "versions/state/x~0": "{}", "log/x": "{}", state: "{}", releases: "{}" };
  const env = bindings({ "a-flags": big, "b-flags": { state: "{}" } }, objects);
  await assert.rejects(backup(env, { now: () => AT, limit: 6 }), /a-flags: the snapshot is NOT complete \(2 key\(s\) not read\)/);
  const partial = parsed(objects, snapshotName("a-flags", "2027-01-19T03:23:00Z", false));
  assert.equal(partial.complete, false);
  assert.deepEqual(Object.keys(partial.keys).sort(), ["releases", "state"]);
  assert.deepEqual(partial.unread.sort(), ["log/x", "versions/state/x~0"]);
  // b-flags had one list and one write kept for it, and no read: it says so too.
  assert.equal(parsed(objects, "b-flags.2027-01-19T032300Z.partial.json").complete, false);
});

test("a listing that cannot be finished, a key that is listed and not given, and a store that fails each leave the run failed", async () => {
  const objects = {};
  await assert.rejects(backup(bindings({ "a-flags": { a: "1", b: "2", c: "3" } }, objects, { page: 1 }), { now: () => AT, limit: 3 }), /not all listed/);

  const gone = bindings({ "a-flags": { state: "{}" } }, {});
  gone["a-flags"].get = async () => null;
  await assert.rejects(backup(gone, { now: () => AT }), /1 key\(s\) not read/);

  const broken = {};
  const env = bindings({ "a-flags": { state: "{}" }, "b-flags": { state: "{}" } }, broken);
  env["a-flags"].list = async () => { throw new Error("namespace not found"); };
  await assert.rejects(backup(env, { now: () => AT }), /a-flags: namespace not found/);
  assert.equal(parsed(broken, "b-flags.2027-01-19T032300Z.json").complete, true, "the other store is still copied");
});

test("a key whose read fails is named as unread, and every other key is still copied", async () => {
  const objects = {};
  const env = bindings({ "a-flags": { releases: "{}", state: '{"v":1}', "log/x": "{}" } }, objects);
  const { get } = env["a-flags"];
  env["a-flags"].get = async (name) => {
    if (name === "releases") throw new Error("read timed out");
    return await get(name);
  };
  await assert.rejects(backup(env, { now: () => AT }), (err) => {
    assert.match(err.message, /a-flags: read timed out/);
    assert.match(err.message, /1 key\(s\) not read/);
    assert.doesNotMatch(err.message, /not all listed/);
    return true;
  });
  const partial = parsed(objects, "a-flags.2027-01-19T032300Z.partial.json");
  assert.deepEqual(partial.unread, ["releases"]);
  assert.deepEqual({ ...partial.keys }, { state: '{"v":1}', "log/x": "{}" });
});

test("the Worker has a timer handler and no other, and a run makes no request and touches its bindings only", async (t) => {
  assert.deepEqual(Object.keys(worker), ["scheduled"]);
  // workerd refuses to start an entry module that exports anything but a handler or a function.
  for (const [name, value] of Object.entries(entry)) assert.ok(name === "default" || typeof value === "function", name);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("the Worker made a request"); });
  t.mock.method(console, "log", () => {});
  const read = new Set();
  const objects = {};
  const env = new Proxy(bindings({ "a-flags": { state: "{}" } }, objects), { get: (target, name) => (read.add(name), target[name]) });
  await worker.scheduled({}, env);
  assert.equal(Object.keys(objects).length, 1);
  assert.deepEqual([...read].sort(), ["BACKUP", "STORES", "a-flags"]);
});

// --- bootstrap ----------------------------------------------------------------------------------

// Each write draws its own "random" bytes, across commands, as two log entries' ids differ.
let draws = 100;

async function cli(world, argv) {
  const http = backupFetch(world.site);
  const proc = flagsRun(world.local);
  const out = [];
  const code = await main(argv, {
    fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {},
    sleep: async (ms) => wait(world, ms),
    now: () => NOW + (world.site.kv?.clock ?? 0), randomBytes: (n) => Buffer.alloc(n, (draws += 1) % 256),
  });
  return { code, out: out.join("\n"), http, proc };
}
const site = (world, ...extra) => cli(world, ["bootstrap-site", "--env", "preprod", "--config", writeConfig(), ...extra]);
const writes = (r) => r.http.calls.filter((c) => c.method !== "GET");
const bindingsOfWorker = (world) => world.site.backup.worker.metadata.bindings;

test("bootstrap-site plans the bucket, its lock, its expiry and the Worker, and --apply sets them up with no API key in the Worker", async () => {
  const world = flagsWorld();
  const plan = await site(world);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /Backup of the switch stores/);
  assert.match(plan.out, /\+ create private bucket "site-settings-backup"/);
  assert.match(plan.out, /bound to the bucket and to "demo-flags", "demo-flags-preprod"/);
  assert.deepEqual(writes(plan), []);

  const applied = await site(world, "--apply");
  assert.equal(applied.code, 0, applied.out);
  const held = world.site.backup;
  assert.ok(world.site.r2.some((b) => b.name === "site-settings-backup"));
  assert.deepEqual(held.lock.map((r) => [r.enabled, r.prefix, r.condition]), [[true, "", { type: "Age", maxAgeSeconds: 90 * 86400 }]]);
  assert.deepEqual(held.lifecycle.map((r) => r.deleteObjectsTransition.condition), [{ type: "Age", maxAge: 400 * 86400 }]);
  assert.equal(held.worker.source, backupSource());
  assert.deepEqual(bindingsOfWorker(world).map((b) => b.type).sort(), ["kv_namespace", "kv_namespace", "plain_text", "plain_text", "r2_bucket"]);
  assert.deepEqual(held.subdomain, { enabled: false, previews_enabled: false });
  assert.deepEqual(held.crons, ["23 3 * * *"]);
  assert.ok(!applied.http.calls.some((c) => c.url.includes("/workers/routes") && c.method !== "GET"), "no route");
  for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN]) {
    assert.ok(!JSON.stringify(held.worker).includes(secret));
    assert.ok(!applied.out.includes(secret));
  }
  assert.ok(!applied.out.includes(ACCOUNT));

  const again = await site(world);
  assert.match(again.out, /✓ Worker "site-settings-backup" is bound/);
  assert.match(again.out, /nothing to change/);
});

test("rules a bucket already has are kept; a public bucket, an early delete, a foreign Worker and a refused token are conflicts", async () => {
  const base = () => {
    const world = flagsWorld();
    world.site.r2.push({ name: "site-settings-backup" });
    world.site.backup = { objects: {} };
    return world;
  };
  const abort = { id: "Default Multipart Abort Rule", enabled: true, conditions: { prefix: "" }, abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } } };
  const kept = base();
  kept.site.backup.lifecycle = [abort];
  kept.site.backup.lock = [{ id: "short", enabled: true, prefix: "", condition: { type: "Age", maxAgeSeconds: 60 } }];
  assert.equal((await site(kept, "--apply")).code, 0);
  assert.deepEqual(kept.site.backup.lifecycle.map((r) => r.id), ["Default Multipart Abort Rule", "portfolio-app settings backup"]);
  assert.deepEqual(kept.site.backup.lock.map((r) => r.id), ["short", "portfolio-app settings backup"]);

  const cases = [
    [(w) => { w.site.backup.managed = true; }, /is public at pub-test\.r2\.dev/],
    [(w) => { w.site.backup.lifecycle = [{ id: "purge", enabled: true, conditions: { prefix: "" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } }]; }, /deletes objects before 400 days \("purge"\)/],
    [(w) => { w.site.backup.worker = { metadata: { bindings: [] } }; }, /was not made by this tool; it is not overwritten/],
    [(w) => { w.site.backupDeny = { setup: ["r2"] }; }, /add "Workers R2 Storage: Edit"/],
    [(w) => { w.site.backupDeny = { setup: ["workers"] }; }, /add "Workers Scripts: Edit"/],
    [(w) => { w.site.kvDeny = { setup: true }; }, /add "Workers KV Storage: Edit"/],
  ];
  for (const [change, says] of cases) {
    const world = base();
    change(world);
    const run = await site(world, "--apply");
    assert.equal(run.code, 2, run.out);
    assert.match(run.out, says);
    assert.deepEqual(writes(run), [], "nothing at all is applied, the sign-in gate included");
  }
});

test("applyBackup refuses a plan with a conflict", async () => {
  const world = flagsWorld();
  world.site.backup = { objects: {}, worker: { metadata: { bindings: [] } } };
  const cf = { fetch: backupFetch(world.site).fetch, token: SETUP_TOKEN, accountId: ACCOUNT };
  await assert.rejects(applyBackup({ cf, log: () => {} }, await planBackup({ cf })), /refusing to apply: 1 conflict/);
});

test("the bootstrap that creates a store gives it to the backup Worker; with no Worker yet it says how to get one", async () => {
  const flagsOnly = (world, clone) => cli(world, ["bootstrap", "--flags-only", "--repo", "owner/other", "--clone", clone, "--config", writeConfig(), "--apply"]);
  // An app whose configs do not bind the store yet.
  const other = () => cloneOf(undefined, { "wrangler.jsonc": JSON.stringify({ name: "other", main: "src/index.mjs" }) });
  const none = flagsWorld();
  const without = await flagsOnly(none, other());
  assert.match(without.out, /there is no backup Worker yet, so "other-flags" is not backed up: run bootstrap-site/);
  assert.equal(none.site.backup.worker, undefined);

  const world = flagsWorld();
  assert.equal((await site(world, "--apply")).code, 0);
  const run = await flagsOnly(world, other());
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /\+ add "other-flags" to the backup Worker/);
  assert.match(run.out, /the backup Worker now copies "demo-flags", "demo-flags-preprod", "other-flags"/);
  assert.equal(bindingsOfWorker(world).filter((b) => b.type === "kv_namespace").length, 3);
  assert.deepEqual(world.site.backup.crons, ["23 3 * * *"], "the timer is as it was");
});

test("a live bootstrap whose backup step is refused has still created the app's Workers, and says what is left", async () => {
  const world = flagsWorld({ stores: false });
  assert.equal((await site(world, "--apply")).code, 0);
  delete world.site.workers.demo;
  world.site.backupDeny = { setup: ["workers-write"] };
  const argv = ["bootstrap", "--repo", REPO, "--path", "/demo", "--clone", cloneOf(undefined, { "wrangler.jsonc": JSON.stringify({ name: "demo", main: "src/index.mjs" }) }), "--wrangler", "wrangler.jsonc", "--config", writeConfig(), "--apply"];
  const run = await cli(world, argv);
  assert.equal(run.code, 1, run.out);
  assert.ok(world.site.workers.demo, run.out);
  assert.deepEqual(world.site.kv.stores.map((s) => s.title), ["demo-flags"]);
  assert.match(run.out, /everything else of this bootstrap is set up, but the backup Worker could not be given the store .*bootstrap-site --env preprod --apply/);
  world.site.backupDeny = {};
  const again = await cli(world, argv);
  assert.equal(again.code, 0, again.out);
  assert.equal(bindingsOfWorker(world).filter((b) => b.type === "kv_namespace").length, 1);
});

// --- flags restore ------------------------------------------------------------------------------

const flags = (world, clone, command, ...extra) => cli(world, ["flags", command, "--repo", REPO, "--clone", clone, "--config", writeConfig(), ...extra]);
const live = ["--env", "production"];
const by = ["--by", "first-mate"];
const word = ["--word", "restore it"];
const restore = (world, clone, ...extra) => flags(world, clone, "restore", ...live, "--from", DAY, ...extra);
const switchOn = async (world, clone, env) => {
  const run = await flags(world, clone, "on", "--env", env, "--flag", "bill-search", ...by, ...word);
  assert.equal(run.code, 0, run.out);
};
const switchOff = async (world, clone) => {
  const run = await flags(world, clone, "off", ...live, "--flag", "bill-search", ...by, ...word);
  assert.equal(run.code, 0, run.out);
};
const isOn = async (world, clone) => {
  const run = await flags(world, clone, "status", ...live);
  assert.equal(run.code, 0, run.out);
  assert.doesNotMatch(run.out, /^!/m, run.out);
  return /bill-search\s+ON/.test(run.out);
};

/** Live with bill-search on, a snapshot of it, and the switch off again. */
async function flipped() {
  const world = flagsWorld();
  const clone = cloneOf();
  await switchOn(world, clone, "preprod");
  await switchOn(world, clone, "production");
  await takeSnapshot(world, AT);
  await switchOff(world, clone);
  return { world, clone };
}

test("restore plans by default: which keys differ, and nothing is written", async () => {
  const { world, clone } = await flipped();
  const before = JSON.stringify(world.site.kv);
  const plan = await restore(world, clone);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /plan only; nothing changes without --apply/);
  assert.match(plan.out, /snapshot demo-flags\.2027-01-19T032300Z\.json/);
  assert.match(plan.out, /~ "state" differs from the snapshot/);
  assert.match(plan.out, /\+ switch bill-search: off → on/);
  assert.ok(plan.http.calls.length > 0 && plan.http.calls.every((c) => c.token === "setup"), "the deploy token is not used");
  assert.match(plan.out, /are not in the snapshot and are left as they are/);
  assert.deepEqual(writes(plan), []);
  assert.equal(JSON.stringify(world.site.kv), before);
});

test("--apply needs who is running it, and in live the owner's word", async () => {
  const { world, clone } = await flipped();
  for (const [extra, says] of [[["--apply"], /--by <name>/], [["--apply", ...by], /needs the owner's words/]]) {
    const run = await restore(world, clone, ...extra);
    assert.equal(run.code, 2, run.out);
    assert.match(run.out, says);
    assert.deepEqual(writes(run), []);
  }
});

test("a restored switch is what every later command reads, the log says so, and the store can be flipped again", async () => {
  const { world, clone } = await flipped();
  const run = await restore(world, clone, "--apply", ...by, ...word);
  assert.equal(run.code, 0, run.out);
  assert.equal(writes(run).length, 1, "one bulk write");
  assert.equal(stored(world, LIVE_STORE, "state").flags["bill-search"].on, true);
  assert.equal(await isOn(world, clone), true);
  const entry = logEntries(world, LIVE_STORE).find((e) => e.kind === "restore");
  assert.equal(entry.word, "restore it");
  assert.ok(entry.commit, "it names the commit live ran, as a rollback needs");
  assert.deepEqual(entry.stored_on_after, ["bill-search"]);
  assert.deepEqual(entry.changes, [{ name: "bill-search", from: "off", to: "on" }]);
  assert.ok(run.http.calls.every((c) => c.token === "setup"));
  assert.match((await flags(world, clone, "log", ...live)).out, /bill-search: off → on/);
  assert.match((await flags(world, clone, "log", ...live)).out, /restored from the snapshot demo-flags\.2027-01-19T032300Z\.json/);
  assert.match((await restore(world, clone)).out, /nothing to restore/);
  await switchOff(world, clone);
  assert.equal(await isOn(world, clone), false);
});

/** Live's store holding `names` as on, written as the tool's first versions did: no copies. */
const holdOn = (world, names) => {
  world.site.kv.values[LIVE_STORE] = { state: JSON.stringify({ version: 1, flags: Object.fromEntries(names.map((n) => [n, { on: true, since: "2027-01-01T00:00:00Z", entry: "seeded" }])), updated: "2027-01-01T00:00:00Z" }) };
};

test("the plan names a switch that goes off, and one that only goes on with what it depends on", async () => {
  const world = flagsWorld();
  const clone = cloneOf();
  holdOn(world, ["mp-attendance", "mp-attendance-chart"]);
  await takeSnapshot(world, AT);
  holdOn(world, ["mp-attendance-chart", "bill-search"]);
  const plan = await restore(world, clone);
  assert.match(plan.out, /- switch bill-search: on → off/);
  assert.match(plan.out, /\+ switch mp-attendance: off → on/);
  assert.match(plan.out, /\+ switch mp-attendance-chart: stored on → on/);

  world.site.workers = {};
  const unknown = await restore(world, clone);
  assert.equal(unknown.code, 0, unknown.out);
  assert.match(unknown.out, /which of them are served is not known/);
  assert.match(unknown.out, /\+ switch mp-attendance: off → stored on/);
});

test("a restore whose write cannot be read back says it was written, and what a new store still needs", async () => {
  const { world, clone } = await flipped();
  world.site.kv.stores = world.site.kv.stores.filter((s) => s.id !== LIVE_STORE);
  delete world.site.kv.values[LIVE_STORE];
  world.site.kvBlindAfterWrite = true;
  const run = await restore(world, clone, "--apply", ...by, ...word);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /it was written, but the store could not be read back/);
  assert.match(run.out, /the store's id is [0-9a-f]{32}, and wrangler\.jsonc binds another/);
  assert.match(run.out, /bootstrap-site --env preprod/);
  assert.match(run.out, /written, but not confirmed$/);
});

test("a restore refused the write names the token and the permission", async () => {
  const { world, clone } = await flipped();
  world.site.kvDeny = { setup: "write" };
  const run = await restore(world, clone, "--apply", ...by, ...word);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /the setup token may not write to the switch store "demo-flags" — add "Workers KV Storage: Edit"/);
});

test("a document damaged by hand, with its copies deleted, comes back whole", async () => {
  const { world, clone } = await flipped();
  const values = world.site.kv.values[LIVE_STORE];
  for (const key of Object.keys(values)) if (key.startsWith("versions/")) delete values[key];
  values.state = "not JSON";
  const run = await restore(world, clone, "--apply", ...by, ...word);
  assert.equal(run.code, 0, run.out);
  assert.equal(await isOn(world, clone), true);
  await switchOff(world, clone);
});

test("restore waits out a store that answers reads with what a key held before", async () => {
  const { world, clone } = await flipped();
  wait(world, 0);
  delayed(world);
  const run = await restore(world, clone, "--apply", ...by, ...word);
  assert.equal(run.code, 0, run.out);
  wait(world, 61_000);
  assert.equal(await isOn(world, clone), true);
});

test("a store that was deleted is created again, under a new id that the run names", async () => {
  const { world, clone } = await flipped();
  world.site.kv.stores = world.site.kv.stores.filter((s) => s.id !== LIVE_STORE);
  delete world.site.kv.values[LIVE_STORE];
  const plan = await restore(world, clone);
  assert.match(plan.out, /the store "demo-flags" does not exist: it is created, with a new id/);
  assert.match(plan.out, /\+ switch bill-search: off → on/);
  assert.deepEqual(writes(plan), []);
  const run = await restore(world, clone, "--apply", ...by, ...word);
  assert.equal(run.code, 0, run.out);
  const made = world.site.kv.stores.find((s) => s.title === "demo-flags");
  assert.ok(run.out.includes(`the store's id is ${made.id}, and wrangler.jsonc binds another`), run.out);
  assert.match(run.out, /bootstrap-site --env preprod/);
  assert.equal(stored(world, made.id, "state").flags["bill-search"].on, true);
  assert.ok(world.site.kv.values[PREPROD_STORE].state, "the other store is untouched");
});

test("restore takes only a complete snapshot of the day asked for, and names what there is", async () => {
  const { world, clone } = await flipped();
  const other = await flags(world, clone, "restore", ...live, "--from", "2027-01-02");
  assert.equal(other.code, 1);
  assert.match(other.out, /holds no snapshot of "demo-flags" from 2027-01-02; the newest dates it holds: 2027-01-19/);

  const objects = world.site.backup.objects;
  objects["demo-flags.2027-01-18T032300Z.partial.json"] = objects["demo-flags.2027-01-19T032300Z.json"];
  const partial = await flags(world, clone, "restore", ...live, "--from", "2027-01-18");
  assert.equal(partial.code, 1);
  assert.match(partial.out, /are not complete/);

  assert.equal((await flags(world, clone, "restore", ...live)).code, 2, "--from is needed");
  assert.equal((await flags(world, clone, "restore", ...live, "--from", `${DAY}T032300Z`)).code, 2, "a day, not a stamp");
  world.site.backupDeny = { setup: ["r2"] };
  assert.match((await restore(world, clone)).out, /the setup token may not read the bucket .* add "Workers R2 Storage: Edit"/);
});
