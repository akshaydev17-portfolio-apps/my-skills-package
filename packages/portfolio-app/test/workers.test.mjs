// A Worker exists before its first deploy: the Workers step of both bootstraps, and the
// check-workers guard a deploy job runs before it migrates anything.
//
// Everything here runs against a fake account (workers-fake.mjs), which lags as Cloudflare
// does: after a create its reads answer "This Worker does not exist" and "found" in turn for
// a while. So these show what the tool asks and what it does with the answers. They do not
// show that Cloudflare accepts the placeholder upload with the deploy token, or that
// wrangler deploys over it: no call here has been sent to the real account.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PLACEHOLDER_MESSAGE, PLACEHOLDER_SOURCE, WORKER_WAIT, applyWorker, checkWorkers, planWorkers, waitForWorker, withRequestTimeout, workerServes,
} from "../skills/portfolio-app/scripts/lib/workers.mjs";
import { applyPreprodBootstrap, formatPreprodPlan } from "../skills/portfolio-app/scripts/lib/preprod.mjs";
import { ACTION_COMMANDS, main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, WRANGLER_PUBLIC, WRANGLER_WITH_PLACEHOLDER, config, fakeFetch, fakeRun, freshPublicWorld, freshWorld } from "./helpers.mjs";
import { SHA_A, SHA_B, cloneWith, fixtureText, isWrite, preprodFetch, preprodRun, preprodWorld, worker, workerVersion } from "./preprod-helpers.mjs";
import { answerWorkers, isWorkerCall, isWorkerWrite, workerUploads } from "./workers-fake.mjs";

const NAME = "demo-backend-preprod";
const FRONT = fixtureText("t2.wrangler.jsonc");
const BACK = FRONT.replaceAll("demo-frontend", "demo-backend");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";
const TWIN_ID = "22222222-2222-2222-2222-222222222222";

/** A fake account, the deploy token's `cf` for it, and what was logged. */
function account(site = preprodWorld().site) {
  const http = preprodFetch(site);
  const logs = [];
  const cf = { fetch: http.fetch, token: DEPLOY_TOKEN, accountId: ACCOUNT };
  return { site, http, cf, logs, log: (l) => logs.push(l), deployCf: () => cf };
}
/** A clock that moves only when the code sleeps, so a five-minute wait takes no time. */
function clock() {
  let t = 1_000_000;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}
/** A Worker as an app's deploys leave it: two tagged versions and a secret. */
const deployedWorker = () => worker([workerVersion("v2", SHA_A), workerVersion("v1", SHA_B)], { secrets: ["KEY_ENCRYPTION_KEY"] });
const never = (n = 500) => Array(n).fill(false);
const plan = (a, names = [NAME]) => planWorkers({ deployCf: a.deployCf }, names);
const apply = (a, action, c = clock()) => applyWorker({ cf: a.cf, sleep: c.sleep, now: c.now, log: a.log }, action);

// --- the plan --------------------------------------------------------------------------

test("the plan creates a Worker Cloudflare reports nowhere, leaves alone one it reports everywhere, and only reads", async () => {
  const a = account();
  a.site.workers["demo-frontend-preprod"] = deployedWorker();
  const actions = await plan(a, [NAME, "demo-frontend-preprod", NAME]);
  assert.deepEqual(actions.map((x) => [x.name, x.state]), [[NAME, "create"], ["demo-frontend-preprod", "ok"]], "one action for each name");
  assert.equal(actions[0].summary, `create Worker "${NAME}" as an inert placeholder (no route, workers.dev and previews off) and wait until Cloudflare reports it, so that its first deploy does not create it`);
  assert.equal(actions[1].summary, 'Worker "demo-frontend-preprod" exists (Cloudflare reports it on all three endpoints a deploy asks); it is left exactly as it is');

  const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers`;
  assert.deepEqual(a.http.calls.map((c) => `${c.token} ${c.method} ${c.url.slice(base.length)}`), [
    // The three endpoints wrangler's deploy asks, then the account's list as one more witness before anything is planned.
    `deploy GET /services/${NAME}`, `deploy GET /workers/${NAME}`, `deploy GET /scripts/${NAME}/subdomain`, "deploy GET /scripts",
    "deploy GET /services/demo-frontend-preprod", "deploy GET /workers/demo-frontend-preprod", "deploy GET /scripts/demo-frontend-preprod/subdomain",
    "deploy GET /scripts/demo-frontend-preprod/deployments", "deploy GET /scripts/demo-frontend-preprod/versions?per_page=100",
  ]);
  assert.deepEqual(workerUploads(a.site), []);
  assert.deepEqual(await plan(a, []), [], "an app with no Worker asks nothing");
});

test("a Worker the services endpoint reports without a script counts as not reported there, as wrangler reads it", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  a.site.scriptless = [NAME];
  const [action] = await plan(a);
  assert.equal(action.state, "warn");
  assert.match(action.summary, /exists, but Cloudflare does not report it everywhere yet \(it does on workers\/workers\/<name>, workers\/scripts\/<name>\/subdomain, not on workers\/services\/<name>\)/);
});

test("a deploy token that cannot be read, or that Cloudflare refuses, is a conflict; any other failure stops the plan", async () => {
  const a = account();
  const unreadable = await planWorkers({ deployCf: () => { throw new Error('no keychain entry service="portfolio-app" account="cloudflare-deploy-token"'); } }, [NAME]);
  assert.deepEqual(unreadable.map((x) => x.state), ["conflict"]);
  assert.match(unreadable[0].summary, /the Workers cannot be read, so none can be created or waited for: no keychain entry/);

  a.site.workerDeny = true;
  const [refused] = await plan(a);
  assert.equal(refused.state, "conflict");
  assert.match(refused.summary, /the deploy token may not read Worker "demo-backend-preprod" .* it needs "Account · Workers Scripts · Edit", as every deploy does/);
  assert.ok(!refused.summary.includes(ACCOUNT), "the account id is not printed");

  const b = account();
  b.site.workerLag = { [NAME]: { services: ["down"] } };
  await assert.rejects(plan(b), /Cloudflare GET .*\/workers\/services\/demo-backend-preprod failed/, "an answer that is neither found nor not-found is not read as either");
});

// --- creating one ----------------------------------------------------------------------

test("apply creates the Worker through the script upload, as an inert module with nothing attached, and turns workers.dev and previews off", async (t) => {
  const a = account();
  const c = clock();
  const [action] = await plan(a);
  await apply(a, action, c);

  const [upload, ...more] = workerUploads(a.site);
  assert.deepEqual(more, [], "one upload");
  assert.equal(upload.name, NAME);
  assert.equal(upload.replaced, false);
  // No binding, no route, no secret, no cron, no tag: the metadata is the entry file, a date and the message that marks it.
  assert.deepEqual(upload.metadata, { main_module: "placeholder.mjs", compatibility_date: "2026-12-01", annotations: { "workers/message": PLACEHOLDER_MESSAGE } });
  assert.deepEqual(upload.modules, { "placeholder.mjs": { type: "application/javascript+module", text: PLACEHOLDER_SOURCE } });
  assert.equal(upload.contentType, null, "the form's own multipart Content-Type is left to fetch; a JSON one would break the upload");
  const put = a.http.calls.find((x) => x.method === "PUT");
  assert.equal(new URL(put.url).pathname, `/client/v4/accounts/${ACCOUNT}/workers/scripts/${NAME}`, "the script upload call");
  assert.equal(put.token, "deploy");
  assert.ok(!a.http.calls.some((x) => x.method !== "GET" && /\/workers\/workers(\/|$)/.test(new URL(x.url).pathname)), "never the call that makes a Worker with no script: wrangler 4.152.0 crashes on one");

  assert.deepEqual(a.site.subdomainWrites, [{ name: NAME, enabled: false, previews_enabled: false }]);
  assert.deepEqual(a.site.workers[NAME].subdomain, { enabled: false, previews_enabled: false });
  assert.deepEqual(a.http.calls.filter(isWorkerWrite).map((x) => x.method), ["PUT", "POST"], "the upload, then the one setting; nothing else is written");
  assert.deepEqual(a.http.calls.filter((x) => !isWorkerCall(x)), [], "no route, no secret, no other call");
  assert.equal(await workerServes(a.cf, NAME), "placeholder", "and the version it serves says it is the placeholder");

  // The module itself: it answers 404, sends no request and reads nothing from its environment.
  const module = await import(`data:text/javascript,${encodeURIComponent(PLACEHOLDER_SOURCE)}`);
  const touched = [];
  const watched = (what) => new Proxy({}, Object.fromEntries(["get", "has", "ownKeys", "getOwnPropertyDescriptor"].map((trap) => [trap, (_t, key) => { touched.push(`${what}.${String(key)}`); throw new Error(`the placeholder touched ${what}`); }])));
  t.mock.method(globalThis, "fetch", async () => { touched.push("fetch"); throw new Error("the placeholder sent a request"); });
  const response = await module.default.fetch(new Request("https://example.com/anything"), watched("env"), watched("ctx"));
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not deployed yet.\n");
  assert.deepEqual(touched, []);

  assert.deepEqual(a.logs.map((l) => l.replace(/\d+\.\d s/g, "<t>")), [
    `  + created Worker "${NAME}" as an inert placeholder; waiting until Cloudflare reports it`,
    `  ✓ Cloudflare reports Worker "${NAME}" on all three endpoints a deploy asks: 5 rounds in a row, <t> after the upload was acknowledged (5 rounds asked); not-found answers on the way: none`,
    `  + workers.dev and previews are off on Worker "${NAME}"`,
  ]);
  const [second] = await plan(a);
  assert.deepEqual([second.state, second.serves, second.wait], ["ok", "placeholder", true], "a second run finds the placeholder and plans to wait for it again");
  assert.equal(second.summary, `Worker "${NAME}" exists and still serves the placeholder — --apply uploads nothing, waits until Cloudflare reports it 5 rounds in a row, and turns workers.dev and previews off if they are not`);
});

test("the wait rides out answers that alternate between found and not found, and reports how long it took and how many not-found answers it saw", async () => {
  const a = account();
  // Cloudflare after a create, as the failed deploy met it: the upload is acknowledged, and the reads disagree for a while.
  a.site.lagOnCreate = { services: [false, true, false, true], workers: [false, false, true, true, false], subdomain: [true, false], writes: [false] };
  const c = clock();
  const [action] = await plan(a);
  await apply(a, action, c);

  // Round 5 is the last with a not-found answer (workers/workers), so rounds 6 to 10 are the five in a row.
  const rounds = a.http.calls.filter((x) => x.method === "GET" && /\/workers\/services\//.test(x.url)).length - 2;
  assert.equal(rounds, 10, "two looks before the upload, then ten rounds");
  assert.deepEqual(c.sleeps, Array(9).fill(WORKER_WAIT.intervalMs), "a pause between rounds, none after the last");
  assert.equal(a.logs[1], `  ✓ Cloudflare reports Worker "${NAME}" on all three endpoints a deploy asks: 5 rounds in a row, 27.0 s after the upload was acknowledged (10 rounds asked); ` +
    "not-found answers on the way: 7 (workers/services/<name> 2, workers/workers/<name> 3, workers/scripts/<name>/subdomain 1, the write that turns workers.dev off 1), the last 12.0 s in");
  // The write that turns workers.dev off was answered "no such Worker" once, right after the create, and sent again at the end.
  assert.deepEqual(a.http.calls.filter(isWorkerWrite).map((x) => x.method), ["PUT", "POST", "POST"]);
  assert.deepEqual(a.site.subdomainWrites, [{ name: NAME, enabled: false, previews_enabled: false }]);
  assert.equal(a.logs[2], `  + workers.dev and previews are off on Worker "${NAME}"`);
  assert.deepEqual(workerUploads(a.site).length, 1, "the not-found answers never lead to a second upload");
});

test("one found answer is not enough: every not-found answer starts the count of rounds again", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  // Found on all three for four rounds, then one not-found on one endpoint.
  a.site.workerLag = { [NAME]: { subdomain: [true, true, true, true, false] } };
  const c = clock();
  const found = await waitForWorker({ cf: a.cf, sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT });
  assert.equal(found.ok, true);
  assert.equal(found.asked, 10, "four good rounds, the bad one, and five more");
  assert.deepEqual(found.notFound, { services: 0, workers: 0, subdomain: 1 });
  assert.equal(found.elapsedMs, 9 * WORKER_WAIT.intervalMs);
  assert.equal(found.lastNotFoundMs, 4 * WORKER_WAIT.intervalMs);
  assert.deepEqual(a.http.calls.filter(isWrite.http), [], "waiting for a Worker this run did not create writes nothing");
});

test("a read Cloudflare fails to answer is neither found nor not found: it is counted, and the count of rounds starts again", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  a.site.workerLag = { [NAME]: { workers: [true, "down"] } };
  const c = clock();
  const found = await waitForWorker({ cf: a.cf, sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT });
  assert.deepEqual([found.ok, found.asked, found.unanswered], [true, 7, 1]);
  assert.deepEqual(found.notFound, { services: 0, workers: 0, subdomain: 0 });
});

test("a Worker Cloudflare does not report within about five minutes fails the run, which says what happened and that running it again is safe", async () => {
  const a = account();
  a.site.lagOnCreate = { services: never(), workers: [], subdomain: [], writes: [] };
  const c = clock();
  const [action] = await plan(a);
  const started = c.now();
  await assert.rejects(apply(a, action, c), (err) => {
    assert.match(err.message, /^Cloudflare did not report Worker "demo-backend-preprod" on every endpoint a deploy asks, 5 rounds in a row, within 300\.0 s \(101 rounds asked; last answers: workers\/services\/<name> not found, workers\/workers\/<name> found, workers\/scripts\/<name>\/subdomain found; not-found answers: 101 \(workers\/services\/<name> 101, workers\/workers\/<name> 0, workers\/scripts\/<name>\/subdomain 0\), the last 300\.0 s in\)\./);
    assert.match(err.message, /The Worker was created by this run\. Do not deploy the app yet\. Run the same command again: it uploads nothing to a Worker Cloudflare reports anywhere, waits for the same 5 rounds in a row again as long as the Worker is not deployed, and turns workers\.dev and previews off if they are not$/);
    return true;
  });
  assert.equal(c.now() - started, WORKER_WAIT.timeoutMs, "five minutes, to the second");
  assert.equal(WORKER_WAIT.timeoutMs, 5 * 60 * 1000);

  // The run again: the Worker is reported in two places and the list, so it is waited for and nothing is uploaded.
  const [again] = await plan(a);
  assert.deepEqual([again.state, again.wait], ["warn", true]);
  a.site.workerLag[NAME].services = [false, false];
  await apply(a, again);
  assert.equal(workerUploads(a.site).length, 1, "still the one upload of the first run");
  assert.match(a.logs.at(-1), /5 rounds in a row, 18\.0 s after this run began to wait \(7 rounds asked\); not-found answers on the way: 2 \(workers\/services\/<name> 2, /);
});

test("the wait is bounded by its count of rounds too, so a clock that stands still cannot make it wait for ever", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  a.site.workerLag = { [NAME]: { workers: never() } };
  let slept = 0;
  const found = await waitForWorker({ cf: a.cf, sleep: async () => { slept += 1; }, now: () => 42 }, NAME, { ...WORKER_WAIT });
  assert.deepEqual([found.ok, found.asked, slept], [false, 101, 100]);
});

test("a write that Cloudflare does not confirm turned workers.dev and previews off stops the run, and says to look", async () => {
  const a = account();
  a.site.subdomainAnswer = { enabled: true, previews_enabled: true };
  const [action] = await plan(a);
  await assert.rejects(apply(a, action), /Worker "demo-backend-preprod" still serves the placeholder, but Cloudflare's answer does not say that workers\.dev and previews are off on it \(enabled: true, previews_enabled: true\); look at it in the Cloudflare dashboard before the app's first deploy/);
});

// --- a placeholder or a real deploy --------------------------------------------------------

const PLACEHOLDER_VERSION = { id: "p", number: 1, annotations: { "workers/message": PLACEHOLDER_MESSAGE, "workers/triggered_by": "upload" } };
/** A version a secret change made. It carries neither the message nor the tag of the one before it. */
const secretVersion = (id) => ({ id, number: 2, annotations: { "workers/triggered_by": "secret" } });
const ON = { enabled: true, previews_enabled: true };
const OFF = { enabled: false, previews_enabled: false };
/** `n` deploys newer than the ones a test is about. */
const newer = (n) => Array.from({ length: n }, (_, i) => workerVersion(`new-${i}`, SHA_B));
/** `cf` whose list of a Worker's versions holds the 100 newest only, as Cloudflare's does. */
const listingNewest = (cf) => ({ ...cf, fetch: async (url, init) => {
  const res = await cf.fetch(url, init);
  if (!/\/versions$/.test(new URL(url).pathname)) return res;
  const body = await res.json();
  return { ...res, json: async () => (body.result ? { ...body, result: { ...body.result, items: body.result.items.slice(0, 100) } } : body) };
} });

test("what a Worker serves is read from its serving version, and a version made by a secret change counts as the one before it", async () => {
  const deployed = workerVersion("d", SHA_A);
  for (const [what, versions, options, expected] of [
    ["the placeholder", [PLACEHOLDER_VERSION], {}, "placeholder"],
    ["secrets set on the placeholder", [secretVersion("s2"), secretVersion("s1"), PLACEHOLDER_VERSION], {}, "placeholder"],
    ["a deploy over the placeholder", [deployed, PLACEHOLDER_VERSION], {}, "deploy"],
    ["a deploy with no tag or message", [workerVersion("d"), PLACEHOLDER_VERSION], {}, "deploy"],
    ["a secret set after the deploy", [secretVersion("s"), deployed, PLACEHOLDER_VERSION], {}, "deploy"],
    ["a version uploaded but not serving", [deployed, PLACEHOLDER_VERSION], { deployed: "p" }, "placeholder"],
    ["a gradual deployment of a real version", [deployed, PLACEHOLDER_VERSION], { deployed: ["p", "d"] }, "deploy"],
    ["no deployment", [PLACEHOLDER_VERSION], { deployed: null }, "unread"],
    // Fewer than 100 listed are all there are, so one that is missing is an answer that may still change.
    ["a short list without the serving version", [PLACEHOLDER_VERSION], { deployed: "gone" }, "unread"],
    ["an empty list", [], { deployed: "gone" }, "unread"],
    ["a list of 99 without the serving version", newer(99), { deployed: "gone" }, "unread"],
    ["a short list that ends in secret changes", [secretVersion("s2"), secretVersion("s1")], {}, "unread"],
    ["a full list without the serving version, which cannot be read by its id", newer(100), { deployed: "gone" }, "unlisted"],
    // Cloudflare lists the newest versions only. A Worker rolled back a long way serves one the list no longer reaches.
    ["a deploy the list no longer reaches, read by its id", [...newer(100), deployed], { deployed: "d" }, "deploy"],
    ["the placeholder the list no longer reaches, read by its id", [...newer(100), PLACEHOLDER_VERSION], { deployed: "p" }, "placeholder"],
    ["a secret change the list no longer reaches", [...newer(100), secretVersion("s"), deployed], { deployed: "s" }, "unlisted"],
    ["a secret change whose earlier versions the list does not reach", [...Array.from({ length: 100 }, (_, i) => secretVersion(`s-${i}`)), PLACEHOLDER_VERSION], {}, "unlisted"],
    ["a gradual deployment of a real version and one that cannot be found", [deployed, PLACEHOLDER_VERSION], { deployed: ["gone", "d"] }, "deploy"],
  ]) {
    const a = account();
    a.site.workers[NAME] = worker(versions, options);
    assert.equal(await workerServes(listingNewest(a.cf), NAME), expected, what);
  }
  assert.equal(await workerServes(account().cf, NAME), "unread", "no such Worker");
});

test("a run after an interrupted wait waits all its rounds again, though one round of answers found the placeholder everywhere", async () => {
  const a = account();
  a.site.workers[NAME] = { ...worker([PLACEHOLDER_VERSION]), subdomain: { ...OFF } };
  // The plan's round finds it on all three; Cloudflare's answers are still alternating behind it.
  a.site.workerLag = { [NAME]: { workers: [true, true, false] } };
  const [action] = await plan(a);
  assert.deepEqual([action.state, action.wait], ["ok", true]);
  const c = clock();
  assert.deepEqual(await apply(a, action, c), { created: false });
  assert.equal(c.sleeps.length, 6, "two rounds, the second of them bad, and five more");
  assert.match(a.logs.at(-1), /5 rounds in a row, 18\.0 s after this run began to wait \(7 rounds asked\); not-found answers on the way: 1 /);
  assert.deepEqual(a.http.calls.filter(isWrite.http), [], "workers.dev and previews were off already, so nothing is written");
});

test("a placeholder an earlier run left with workers.dev or previews on has them turned off, even after a secret was set on it", async () => {
  for (const subdomain of [ON, { enabled: true, previews_enabled: false }, { enabled: false, previews_enabled: true }]) {
    const a = account();
    a.site.workers[NAME] = { ...worker([secretVersion("s"), PLACEHOLDER_VERSION], { secrets: ["KEY"] }), subdomain: { ...subdomain } };
    a.site.workerLag = { [NAME]: { writes: [false] } };
    const [action] = await plan(a);
    const c = clock();
    await apply(a, action, c);
    assert.deepEqual(a.site.workers[NAME].subdomain, OFF);
    assert.deepEqual(a.http.calls.filter(isWrite.http).map((x) => x.method), ["POST", "POST"], "the write Cloudflare did not take is sent again after five more rounds");
    assert.equal(c.sleeps.length, 9);
    assert.deepEqual(workerUploads(a.site), []);
    assert.equal(a.logs.at(-1), `  + workers.dev and previews are off on Worker "${NAME}"`);
  }
});

test("a placeholder that the app deploys over between the plan and the apply keeps its own workers.dev setting", async () => {
  const a = account();
  a.site.workers[NAME] = { ...worker([PLACEHOLDER_VERSION]), subdomain: { ...ON } };
  const [action] = await plan(a);
  a.site.workers[NAME] = { ...deployedWorker(), subdomain: { ...ON } };
  await apply(a, action);
  assert.deepEqual(a.http.calls.filter(isWrite.http), []);
  assert.deepEqual(a.site.workers[NAME].subdomain, ON);
});

const UNREAD = "Cloudflare reports no deployment of the Worker yet, or its list of versions does not yet hold the version the Worker serves (for one made by a secret change, the version before it too), so the tool cannot tell a placeholder from a real deploy";

test("a versions list Cloudflare answers with 'no such Worker' is its lag: the plan shows a wait, not a conflict, and the wait rides it out", async () => {
  const a = account();
  a.site.workers[NAME] = { ...worker([PLACEHOLDER_VERSION]), subdomain: { ...ON } };
  a.site.workerLag = { [NAME]: { versions: [false, false] } };
  const [action] = await plan(a);
  assert.deepEqual([action.state, action.wait, action.serves], ["warn", true, "unread"]);
  const c = clock();
  assert.deepEqual(await apply(a, action, c), { created: false });
  assert.equal(c.sleeps.length, 9, "five rounds, the versions list still lagging, and five more");
  assert.deepEqual(a.site.workers[NAME].subdomain, OFF);
  assert.deepEqual(workerUploads(a.site), []);

  // The same right after a create whose first workers.dev write Cloudflare did not take.
  const b = account();
  b.site.lagOnCreate = { writes: [false], versions: [false] };
  const [create] = await plan(b);
  assert.deepEqual(await apply(b, create), { created: true });
  assert.deepEqual(b.site.workers[NAME].subdomain, OFF);
});

for (const [what, record] of [
  ["Cloudflare reports no deployment of", () => worker([PLACEHOLDER_VERSION], { deployed: null })],
  ["that serves a version a short list does not hold", () => worker([PLACEHOLDER_VERSION], { deployed: "gone" })],
]) test(`a Worker ${what} is waited for, sent nothing, and fails the run after five minutes with the reason`, async () => {
  const a = account();
  a.site.workers[NAME] = { ...record(), subdomain: { ...ON } };
  const [action] = await plan(a);
  assert.deepEqual([action.state, action.wait], ["warn", true]);
  assert.equal(action.summary, `Worker "${NAME}" exists, but ${UNREAD} — --apply uploads nothing and waits, for at most 300.0 s, until it can`);
  const c = clock();
  const started = c.now();
  await assert.rejects(apply(a, action, c), (err) => {
    assert.match(err.message, /^Cloudflare did not report Worker "demo-backend-preprod" on every endpoint a deploy asks, 5 rounds in a row, and what it serves, within 300\.0 s \(101 rounds asked; /);
    assert.ok(err.message.includes(`; ${UNREAD}, and it wrote no setting of the Worker). Nothing was uploaded.`), err.message);
    return true;
  });
  assert.equal(c.now() - started, WORKER_WAIT.timeoutMs);
  assert.deepEqual(a.http.calls.filter(isWrite.http), []);
});

const UNLISTED = `Worker "${NAME}" exists, but the version it serves is not among the versions Cloudflare lists for it (the 100 newest) and could not be read by its id, ` +
  "so the tool cannot tell a placeholder from a real deploy. Waiting would not change that, so it does not wait, and it writes nothing to this Worker. " +
  "If the app is deployed there, deploy it again (its newest version then serves and is listed) and run this command again; " +
  "if you do not know what it serves, look at the Worker's deployments in the Cloudflare dashboard first";

test("a Worker whose serving version is not among 100 listed and cannot be read is a conflict in the plan, with the reason and what to do: nothing waits and nothing is written", async () => {
  const a = account();
  a.site.workers[NAME] = { ...worker(newer(100), { deployed: "gone" }), subdomain: { ...ON } };
  const [action] = await plan(a);
  assert.deepEqual([action.state, action.wait, action.unlisted], ["conflict", undefined, true]);
  assert.equal(action.summary, UNLISTED);
  assert.deepEqual(a.http.calls.filter((x) => x.method !== "GET"), [], "the plan only reads");

  // The whole command: exit 2 before anything is applied, and it does not sleep once.
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = { ...worker(newer(100), { deployed: "gone" }), subdomain: { ...ON } };
  let slept = 0;
  const out = [];
  const http = preprodFetch(world.site);
  const code = await main(["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone", twoWorkerClone(), "--config", writeConfig(), "--apply"],
    { fetch: http.fetch, run: preprodRun(world.local).run, log: (l) => out.push(l), error: (l) => out.push(l), env: {}, sleep: async () => { slept += 1; }, now: () => 0 });
  assert.equal(code, 2, out.join("\n"));
  assert.ok(out.join("\n").includes(`✗ ${UNLISTED}`), out.join("\n"));
  assert.equal(slept, 0, "it fails at once");
  assert.deepEqual(http.calls.filter(isWrite.http), [], "nothing is written, to Cloudflare or to GitHub");
  assert.deepEqual(world.site.workers["demo-backend-preprod"].subdomain, ON, "not even the workers.dev setting");
});

test("a Worker whose serving version stops being findable after the plan ends the wait at once, with the same reason, not after five minutes", async () => {
  const a = account();
  a.site.workers[NAME] = { ...worker([PLACEHOLDER_VERSION]), subdomain: { ...ON } };
  const [action] = await plan(a);
  assert.deepEqual([action.state, action.wait], ["ok", true]);
  a.site.workers[NAME] = { ...worker(newer(100), { deployed: "gone" }), subdomain: { ...ON } };
  const c = clock();
  await assert.rejects(apply(a, action, c), (err) => err.message === UNLISTED);
  assert.equal(c.sleeps.length, 4, "the five rounds that show the Worker is there, and no more");
  assert.deepEqual(a.http.calls.filter(isWrite.http), []);
  assert.deepEqual(a.site.workers[NAME].subdomain, ON);
});

// --- no wait without end -------------------------------------------------------------------

/** Answers of one kind for ever: far more of them than any wait asks for. */
const forEver = (answer) => Array(5000).fill(answer);
const alternating = () => Array.from({ length: 5000 }, (_, i) => i % 2 === 0);
/** `cf` that answers every request matching `which` with `answer()` and passes the others on. */
const answering = (cf, which, answer) => ({ ...cf, fetch: (url, init = {}) => (which(new URL(url).pathname, init.method ?? "GET") ? answer(url, init) : cf.fetch(url, init)) });
const status = (code) => async () => ({ ok: false, status: code, headers: new Map(), json: async () => ({ success: false, errors: [{ code: 10001, message: "unavailable" }] }) });
const dropped = async () => { throw new TypeError("fetch failed"); };
const silence = () => new Promise(() => {});
/** The headers of a 200 arrive, and then the body never does, or the connection drops while it is read. */
const stalled = async () => ({ ok: true, status: 200, headers: new Map(), json: () => new Promise(() => {}) });
const cutOff = async () => ({ ok: true, status: 200, headers: new Map(), json: async () => { throw new TypeError("terminated"); } });
const everything = () => true;

test("NO WAIT WITHOUT END: whatever Cloudflare answers, and when it does not answer at all, the wait stops at five minutes on the clock or 101 rounds", async () => {
  const placeholder = () => ({ ...worker([PLACEHOLDER_VERSION]), subdomain: { ...ON } });
  const cases = [
    ["every read alternates between found and not found for ever", deployedWorker, { services: alternating(), workers: alternating(), subdomain: alternating() }, (cf) => cf],
    ["one endpoint never reports the Worker", deployedWorker, { workers: forEver(false) }, (cf) => cf],
    ["every read is a server error for ever", deployedWorker, { services: forEver("down"), workers: forEver("down"), subdomain: forEver("down") }, (cf) => cf],
    ["every request is refused as too many (429) for ever", deployedWorker, {}, (cf) => answering(cf, everything, status(429))],
    ["every connection drops for ever", deployedWorker, {}, (cf) => answering(cf, everything, dropped)],
    ["no request is ever answered", deployedWorker, {}, (cf) => answering(cf, everything, silence)],
    ["every answer stalls after its headers", deployedWorker, {}, (cf) => answering(cf, everything, stalled)],
    ["every connection drops while the answer is read", deployedWorker, {}, (cf) => answering(cf, everything, cutOff)],
    ["one endpoint is never answered, the others are", deployedWorker, {}, (cf) => answering(cf, (path) => /\/workers\/workers\//.test(path), silence)],
    // What a Worker serves is asked only of one this run did not just create and switch off itself: `true` marks those.
    ["Cloudflare never reports a deployment", () => ({ ...worker([PLACEHOLDER_VERSION], { deployed: null }), subdomain: { ...ON } }), {}, (cf) => cf, true],
    ["the deployments read is a server error for ever", placeholder, {}, (cf) => answering(cf, (path) => /\/deployments$/.test(path), status(503)), true],
    ["the versions list is never answered", placeholder, {}, (cf) => answering(cf, (path) => /\/versions$/.test(path), silence), true],
    ["the write that turns workers.dev off is answered 'no such Worker' for ever", placeholder, { writes: forEver(false) }, (cf) => cf],
    ["the write that turns workers.dev off is a server error for ever", placeholder, { writes: forEver("down") }, (cf) => cf],
    ["the write that turns workers.dev off is never answered", placeholder, {}, (cf) => answering(cf, (path, method) => method === "POST", silence)],
  ];
  const maxRounds = Math.ceil(WORKER_WAIT.timeoutMs / WORKER_WAIT.intervalMs) + 1;
  assert.equal(maxRounds, 101);
  for (const [what, record, lag, wrap, endsWellAfterCreate = false] of cases) {
    for (const created of [false, true]) {
      for (const [which, clockOf] of [["a running clock", clock], ["a clock that stands still", () => ({ now: () => 42, sleep: async () => {}, sleeps: null })]]) {
        const a = account();
        a.site.workers[NAME] = record();
        a.site.workerLag = { [NAME]: JSON.parse(JSON.stringify(lag)) };
        const c = clockOf();
        const started = c.now();
        // A request is given up after 1 ms here instead of 10 s, so that the test takes no time; every other bound is the real one.
        const found = await waitForWorker({ cf: wrap(a.cf), sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT, requestTimeoutMs: 1, created });
        const label = `${what}, ${created ? "after a create" : "waiting only"}, ${which}`;
        // It came back, which is the point. It found no Worker it could call ready, except one it had just created and switched off.
        assert.equal(found.ok, created && endsWellAfterCreate, label);
        assert.ok(found.asked <= maxRounds, `${label}: ${found.asked} rounds`);
        assert.ok(c.now() - started <= WORKER_WAIT.timeoutMs, `${label}: ${c.now() - started} ms on the clock`);
        if (!found.ok) assert.equal(found.asked, maxRounds, `${label}: it used every round it had, and stopped`);
        assert.deepEqual(workerUploads(a.site), [], `${label}: nothing is uploaded by a wait`);
      }
    }
  }
});

test("NO WAIT WITHOUT END: a request Cloudflare never answers is given up, aborted and counted, and the error names the request without the account", async () => {
  const signals = [];
  const cf = withRequestTimeout({ token: DEPLOY_TOKEN, accountId: ACCOUNT, fetch: (url, init) => { signals.push(init.signal); return silence(); } }, 5);
  const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/workers/${NAME}?x=1`;
  await assert.rejects(cf.fetch(url, { method: "GET" }), (err) => {
    assert.equal(err.message, `Cloudflare did not answer GET /accounts/<account>/workers/workers/${NAME} within 0.0 s`);
    assert.equal(err.unanswered, true);
    return true;
  });
  assert.equal(signals[0].aborted, true, "the request itself is cancelled, not left open");

  // The bound holds until the body is read, and a connection that drops before that is no answer either.
  const answered = (answer) => withRequestTimeout({ fetch: (_, init) => { signals.push(init.signal); return answer(); } }, 5).fetch(url);
  await assert.rejects(answered(stalled), (err) => err.unanswered === true && /^Cloudflare did not answer GET \/accounts\/<account>\/.* within 0\.0 s$/.test(err.message));
  assert.equal(signals.at(-1).aborted, true, "a stalled answer is cancelled too");
  await assert.rejects(answered(cutOff), (err) => err.unanswered === true && /^Cloudflare did not answer GET \/accounts\/<account>\/.* in full: .*\(terminated\)$/.test(err.message));

  // An answer in time is passed on as it is, and so is a failure. A whole body that is not JSON is an answer: it is reported by its status.
  const html = async () => ({ ok: false, status: 502, headers: new Map(), json: async () => JSON.parse("<html>") });
  await assert.rejects(workerServes(withRequestTimeout({ fetch: html, accountId: ACCOUNT }, 1000), NAME), (err) => err.status === 502 && /HTTP 502/.test(err.message));
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  assert.equal(await workerServes(withRequestTimeout(a.cf, 1000), NAME), "deploy");
  await assert.rejects(withRequestTimeout({ fetch: dropped }, 1000).fetch(url), /fetch failed/);
  assert.equal(withRequestTimeout(a.cf, undefined), a.cf, "no bound given, no wrapper");
  assert.deepEqual([WORKER_WAIT.requestTimeoutMs, WORKER_WAIT.uploadTimeoutMs], [10_000, 30_000]);

  // In the wait such a request counts as not answered, like a server error.
  for (const answer of [silence, stalled, cutOff]) {
    const c = clock();
    const found = await waitForWorker({ cf: answering(a.cf, (path) => /\/services\//.test(path), answer), sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT, timeoutMs: 6000, requestTimeoutMs: 1 });
    assert.deepEqual([found.ok, found.asked, found.unanswered, found.last.services], [false, 3, 3, null]);
  }
});

test("NO WAIT WITHOUT END: the plan, the last look before an upload and the upload itself give up on a request that is never answered, or only in part", async () => {
  for (const answer of [silence, stalled]) {
    const a = account();
    await assert.rejects(planWorkers({ deployCf: () => answering(a.cf, everything, answer) }, [NAME], { requestTimeoutMs: 1 }), /Cloudflare did not answer GET \/accounts\/<account>\/workers\/services\/demo-backend-preprod within/);

    const [action] = await plan(a);
    assert.equal(action.state, "create");
    const c = clock();
    const quick = { ...WORKER_WAIT, requestTimeoutMs: 1, uploadTimeoutMs: 1 };
    await assert.rejects(applyWorker({ cf: answering(a.cf, (path, method) => method === "GET", answer), sleep: c.sleep, now: c.now, log: a.log }, action, quick), /did not answer GET /);
    assert.deepEqual(workerUploads(a.site), [], "no answer to the last look: nothing is uploaded");
    await assert.rejects(applyWorker({ cf: answering(a.cf, (path, method) => method === "PUT", answer), sleep: c.sleep, now: c.now, log: a.log }, action, { ...quick, requestTimeoutMs: 1000 }), /Cloudflare did not answer PUT \/accounts\/<account>\/workers\/scripts\/demo-backend-preprod within/);
    assert.equal(c.sleeps.length, 0, "and no wait is begun for a Worker the run cannot say it created");
  }
});

test("NO WAIT WITHOUT END: check-workers asks five rounds for each Worker and no more, and no answer fails the step", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-frontend-preprod"] = deployedWorker();
  const names = ["demo-backend-preprod", "demo-frontend-preprod"];
  for (const [what, lag, ok, pauses] of [
    // Found in the first round, missing in the second: refused there, after one pause for each Worker.
    ["answers that alternate for ever", { services: alternating(), workers: alternating(), subdomain: alternating() }, false, 2],
    ["a Worker reported everywhere", {}, true, 2 * (WORKER_WAIT.rounds - 1)],
  ]) {
    world.site.workerLag = Object.fromEntries(names.map((n) => [n, JSON.parse(JSON.stringify(lag))]));
    let slept = 0;
    const a = account(world.site);
    const checked = await checkWorkers({ cf: a.cf, sleep: async () => { slept += 1; } }, names);
    assert.equal(checked.ok, ok, what);
    assert.equal(slept, pauses, `${what}: ${slept} pauses`);
    assert.ok(a.http.calls.length <= names.length * WORKER_WAIT.rounds * 3, `${what}: ${a.http.calls.length} requests`);
    assert.deepEqual(a.http.calls.filter((x) => x.method !== "GET"), []);
  }
  const a = account(world.site);
  for (const answer of [silence, stalled]) {
    await assert.rejects(checkWorkers({ cf: answering(a.cf, everything, answer), sleep: async () => {} }, names, { ...WORKER_WAIT, requestTimeoutMs: 1 }), /Cloudflare did not answer GET \/accounts\/<account>\/workers\/services\/demo-backend-preprod within/);
  }
});

// --- never over a Worker that exists -----------------------------------------------------

test("the fake's upload replaces a Worker of the same name, as Cloudflare's does: an upload to a deployed Worker would show in these tests", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  const form = new FormData();
  form.set("metadata", JSON.stringify({ main_module: "x.mjs" }));
  form.set("x.mjs", new Blob(["export default {};"], { type: "application/javascript+module" }), "x.mjs");
  await answerWorkers(a.site, "PUT", `/accounts/${ACCOUNT}/workers/scripts/${NAME}`, { body: form });
  assert.equal(workerUploads(a.site)[0].replaced, true);
  assert.deepEqual(a.site.workers[NAME].secrets, [], "its secrets are gone");
  assert.ok(!a.site.workers[NAME].versions.some((v) => v.id === "v2"), "and the version it was serving");
});

test("NEVER OVERWRITE: a deployed Worker is left exactly as it is — nothing is uploaded to it and no setting of it is written", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  a.site.workers[NAME].subdomain = { enabled: true, previews_enabled: true };
  const before = JSON.stringify(a.site.workers[NAME]);

  const actions = await plan(a);
  assert.deepEqual(actions.map((x) => x.state), ["ok"]);
  // Even handed a "create" for it, as a plan made before the Worker existed would be, apply uploads nothing.
  await apply(a, { ...actions[0], state: "create" });
  assert.deepEqual(workerUploads(a.site), [], "no upload");
  assert.deepEqual(a.http.calls.filter(isWrite.http), [], "no write of any kind: its workers.dev setting is its own");
  assert.equal(JSON.stringify(a.site.workers[NAME]), before, "the Worker is byte for byte what it was");
  assert.equal(a.logs[0], `  · Worker "${NAME}" is reported by Cloudflare now, so nothing is uploaded to it`);
  assert.equal(await workerServes(a.cf, NAME), "deploy");
});

test("NEVER OVERWRITE: a Worker that appears between the plan and the apply is not uploaded to", async () => {
  const a = account();
  const [action] = await plan(a);
  assert.equal(action.state, "create");
  // The app's first deploy, or another run, creates it after the plan was printed.
  a.site.workers[NAME] = deployedWorker();
  const before = JSON.stringify(a.site.workers[NAME]);
  await apply(a, action);
  assert.deepEqual(workerUploads(a.site), []);
  assert.deepEqual(a.http.calls.filter(isWrite.http), []);
  assert.equal(JSON.stringify(a.site.workers[NAME]), before);
});

test("NEVER OVERWRITE: a Worker reported on one endpoint only, or by the account's list only, exists — it is waited for, never uploaded", async () => {
  for (const [what, lag, expected] of [
    ["one endpoint", { services: never(8), workers: never(8) }, /it does on workers\/scripts\/<name>\/subdomain, not on workers\/services\/<name>, workers\/workers\/<name>/],
    ["the list alone", { services: never(8), workers: never(8), subdomain: never(8) }, /the account's list of Workers names it, workers\/services\/<name>, workers\/workers\/<name>, workers\/scripts\/<name>\/subdomain do not/],
  ]) {
    const a = account();
    a.site.workers[NAME] = deployedWorker();
    a.site.workerLag = { [NAME]: lag };
    const before = JSON.stringify(a.site.workers[NAME]);
    const [action] = await plan(a);
    assert.deepEqual([action.state, action.wait], ["warn", true], what);
    assert.match(action.summary, expected, what);
    assert.match(action.summary, /--apply uploads nothing and waits until it does$/, what);
    await apply(a, action);
    assert.deepEqual(workerUploads(a.site), [], what);
    assert.deepEqual(a.http.calls.filter(isWrite.http), [], what);
    assert.equal(JSON.stringify(a.site.workers[NAME]), before, what);
    assert.match(a.logs.at(-1), /✓ Cloudflare reports Worker "demo-backend-preprod" on all three endpoints a deploy asks: 5 rounds in a row/, what);
  }
});

test("NEVER OVERWRITE: at the last look before an upload, one witness is enough to stop it, and a look that fails stops it too", async () => {
  // Planned as a create while nothing reported it; at apply the three endpoints still say no, and the list now names it.
  const listed = account();
  const [action] = await plan(listed);
  listed.site.workers[NAME] = deployedWorker();
  listed.site.workerLag = { [NAME]: { services: [false], workers: [false], subdomain: [false] } };
  await apply(listed, action);
  assert.deepEqual(workerUploads(listed.site), []);

  // The last look gets a server error: the tool does not know, so it does not upload.
  const blind = account();
  const [create] = await plan(blind);
  blind.site.workerLag = { [NAME]: { workers: ["down"] } };
  await assert.rejects(apply(blind, create), /Cloudflare GET .*\/workers\/workers\/demo-backend-preprod failed/);
  assert.deepEqual(workerUploads(blind.site), []);
  assert.deepEqual(blind.http.calls.filter(isWrite.http), []);
});

// --- bootstrap --env preprod, whole runs ---------------------------------------------------

function writeConfig() {
  const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

/** An app of two Workers whose pre-prod databases and buckets exist, so a run is about its Workers. */
function twoWorkerWorld() {
  const world = preprodWorld();
  world.local.tracked = ["backend/wrangler.jsonc", "frontend/wrangler.jsonc"];
  world.site.d1 = [{ uuid: LIVE_ID, name: "demo" }, { uuid: TWIN_ID, name: "demo-preprod" }];
  world.site.r2 = [{ name: "demo-docs" }, { name: "demo-docs-preprod" }];
  return world;
}
const twoWorkerClone = () => cloneWith({ "backend/wrangler.jsonc": BACK, "frontend/wrangler.jsonc": FRONT });

async function cli(world, argv, { env = {}, fetchOf = preprodFetch } = {}) {
  const http = fetchOf(world.site);
  const proc = (fetchOf === preprodFetch ? preprodRun : fakeRun)(world.local);
  const out = [];
  const c = clock();
  const code = await main(argv, { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env, sleep: c.sleep, now: c.now, randomBytes: (n) => Buffer.alloc(n, 7) });
  return { code, out: out.join("\n"), http, proc, clock: c };
}
const preprodBootstrap = (world, ...flags) => cli(world, ["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone", twoWorkerClone(), "--config", writeConfig(), ...flags]);
const noSecrets = (text) => { for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, ACCOUNT]) assert.ok(!text.includes(secret), "no token and no account id is printed"); };

test("bootstrap --env preprod creates both pre-prod Workers of a new app, with the lag ridden out, and a second run creates nothing", async () => {
  const world = twoWorkerWorld();
  world.site.lagOnCreate = { services: [false, true, false], workers: [false, false], subdomain: [], writes: [false] };

  const planned = await preprodBootstrap(world);
  assert.equal(planned.code, 0, planned.out);
  assert.match(planned.out, /^Workers\n {2}\+ create Worker "demo-backend-preprod" as an inert placeholder .*\n {2}\+ create Worker "demo-frontend-preprod" as an inert placeholder /m);
  assert.deepEqual(planned.http.calls.filter(isWrite.http), [], "the plan reads only");
  assert.deepEqual(workerUploads(world.site), []);

  const applied = await preprodBootstrap(world, "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.deepEqual(workerUploads(world.site).map((u) => [u.name, u.replaced]), [["demo-backend-preprod", false], ["demo-frontend-preprod", false]], "the two pre-prod Workers, and no live one");
  assert.ok(!Object.keys(world.site.workers).some((name) => !name.endsWith("-preprod")), "nothing is created under a live name");
  for (const name of ["demo-backend-preprod", "demo-frontend-preprod"]) {
    assert.match(applied.out, new RegExp(`\\+ created Worker "${name}" as an inert placeholder; waiting until Cloudflare reports it\\n  ✓ Cloudflare reports Worker "${name}" on all three endpoints a deploy asks: 5 rounds in a row, 21\\.0 s after the upload was acknowledged \\(8 rounds asked\\); not-found answers on the way: 5 \\(workers/services/<name> 2, workers/workers/<name> 2, workers/scripts/<name>/subdomain 0, the write that turns workers\\.dev off 1\\), the last 6\\.0 s in\\n  \\+ workers\\.dev and previews are off on Worker "${name}"`));
    assert.deepEqual(world.site.workers[name].subdomain, { enabled: false, previews_enabled: false });
  }
  assert.ok(applied.http.calls.filter(isWorkerCall).every((c) => c.token === "deploy"), "every Worker call carries the deploy token, the one the deploy will ask with");
  noSecrets(planned.out + applied.out);

  delete world.local.keychain["cloudflare-preprod-data-token"];
  const again = await preprodBootstrap(world, "--apply");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /✓ Worker "demo-backend-preprod" exists and still serves the placeholder — --apply uploads nothing, waits/);
  assert.match(again.out, /nothing to create; --apply waits until Cloudflare reports 2 Worker\(s\)/);
  assert.equal(again.clock.sleeps.length, 2 * (WORKER_WAIT.rounds - 1), "five rounds for each Worker again");
  assert.deepEqual(again.http.calls.filter(isWrite.http), []);
  assert.equal(workerUploads(world.site).length, 2);
});

test("NEVER OVERWRITE, whole run: bootstrap --env preprod --apply creates the missing twin and sends nothing to the deployed one", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-backend"] = deployedWorker();
  const before = JSON.stringify([world.site.workers["demo-backend-preprod"], world.site.workers["demo-backend"]]);

  const applied = await preprodBootstrap(world, "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /✓ Worker "demo-backend-preprod" exists .*; it is left exactly as it is\n {2}\+ create Worker "demo-frontend-preprod"/);
  assert.deepEqual(workerUploads(world.site).map((u) => u.name), ["demo-frontend-preprod"]);
  const sentToDeployed = applied.http.calls.filter((c) => c.method !== "GET" && /\/workers\/(scripts|services|workers)\/demo-backend(-preprod)?(\/|$)/.test(new URL(c.url).pathname));
  assert.deepEqual(sentToDeployed, [], "no request but reads names the deployed twin or the live Worker");
  assert.equal(JSON.stringify([world.site.workers["demo-backend-preprod"], world.site.workers["demo-backend"]]), before, "both are exactly what they were");
});

test("bootstrap --env preprod waits for a twin Cloudflare half reports, and a plan with nothing else to do says so in its last line", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-frontend-preprod"] = deployedWorker();
  world.site.workerLag = { "demo-frontend-preprod": { workers: never(4) } };
  const planned = await preprodBootstrap(world);
  assert.equal(planned.code, 0, planned.out);
  assert.match(planned.out, /! Worker "demo-frontend-preprod" exists, but Cloudflare does not report it everywhere yet/);
  const waiting = await planWorkers({ deployCf: account(world.site).deployCf }, ["demo-frontend-preprod"]);
  assert.equal(formatPreprodPlan(waiting, { repo: "owner/demo", apply: false }).split("\n").at(-1), "nothing to create; --apply waits until Cloudflare reports 1 Worker(s) that no deploy has reached yet, or that it does not report everywhere");
  world.site.workerLag = { "demo-frontend-preprod": { workers: never(4) } };
  const applied = await preprodBootstrap(world, "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /✓ Cloudflare reports Worker "demo-frontend-preprod" on all three endpoints a deploy asks/);
  assert.deepEqual(workerUploads(world.site), []);
});

test("a wait that runs out fails bootstrap --env preprod with exit 1, after the Worker was created and before its secrets are set", async () => {
  const world = twoWorkerWorld();
  world.site.lagOnCreate = { workers: never() };
  const clone = cloneWith({ "backend/wrangler.jsonc": BACK, "frontend/wrangler.jsonc": FRONT, "preprod/secrets.json": JSON.stringify({ "backend/wrangler.jsonc": { KEY_ENCRYPTION_KEY: "generate" } }) });
  const r = await cli(world, ["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone", clone, "--config", writeConfig(), "--apply"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /portfolio-app: Cloudflare did not report Worker "demo-backend-preprod" on every endpoint a deploy asks, 5 rounds in a row, within 300\.0 s/);
  assert.deepEqual(workerUploads(world.site).map((u) => u.name), ["demo-backend-preprod"], "it stops at the first Worker it cannot vouch for");
  assert.ok(!r.http.calls.some((c) => /\/secrets$/.test(new URL(c.url).pathname) && c.method === "PUT"), "no secret is set on a Worker Cloudflare does not report");
  noSecrets(r.out);
});

test("bootstrap --env preprod with no readable deploy token, or one Cloudflare refuses, plans a conflict and applies nothing", async () => {
  const noToken = twoWorkerWorld();
  delete noToken.local.keychain["cloudflare-deploy-token"];
  const r = await preprodBootstrap(noToken, "--apply");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /Workers\n {2}✗ the Workers cannot be read, so none can be created or waited for: no keychain entry service="portfolio-app" account="cloudflare-deploy-token"/);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  assert.deepEqual(r.proc.calls.filter(isWrite.process), []);

  const refused = twoWorkerWorld();
  refused.site.workerDeny = true;
  const d = await preprodBootstrap(refused, "--apply");
  assert.equal(d.code, 2, d.out);
  assert.match(d.out, /✗ the deploy token may not read Worker "demo-backend-preprod"/);
  assert.deepEqual(d.http.calls.filter(isWrite.http), []);

  // The same for an app that lists Worker secrets, whose list the refused token cannot read either.
  const s = await withSecrets(refused, "--apply");
  assert.equal(s.code, 2, s.out);
  assert.match(s.out, /✗ the deploy token may not read Worker "demo-backend-preprod" .* it needs "Account · Workers Scripts · Edit"/);
  assert.match(s.out, /^GitHub/m, "the rest of the plan is printed");
  assert.deepEqual(s.http.calls.filter(isWrite.http), []);
  noSecrets(r.out + d.out + s.out);
});

test("a failed read names the path without the account id", async () => {
  const world = twoWorkerWorld();
  world.site.workerLag = { "demo-backend-preprod": { services: ["down"] } };
  const r = await preprodBootstrap(world);
  assert.equal(r.code, 1);
  assert.match(r.out, /portfolio-app: Cloudflare GET \/accounts\/<account>\/workers\/services\/demo-backend-preprod failed — 10001/);
  noSecrets(r.out);
});

// --- bootstrap without --env: a new app's live Workers --------------------------------------

/** helpers.mjs's fake account with the deploy token's calls marked, as preprodFetch marks them. */
function liveFetch(site) {
  const inner = fakeFetch(site);
  return { fetch: inner.fetch, get calls() { return inner.calls.map((c) => ({ ...c, token: c.headers?.Authorization === `Bearer ${DEPLOY_TOKEN}` ? "deploy" : "setup" })); } };
}
const live = (world, clone, ...flags) => cli(world, ["bootstrap", "--repo", "owner/graph-notes", "--path", "/graph", "--clone", clone, "--config", writeConfig(), ...flags], { fetchOf: liveFetch });
const FRONTEND = '{ "name": "graph-notes-frontend", "main": "worker.js" }\n';

test("a live bootstrap creates every live Worker of the clone that does not exist: the config it was given and every other tracked one", async () => {
  const world = freshWorld();
  world.local.tracked = ["backend/wrangler.jsonc", "frontend/wrangler.jsonc"];
  world.site.lagOnCreate = { services: [false], workers: [true, false], writes: [] };
  const clone = cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER, "frontend/wrangler.jsonc": FRONTEND });

  const planned = await live(world, clone);
  assert.equal(planned.code, 0, planned.out);
  assert.match(planned.out, /Workers \(production\)\n {2}\+ create Worker "graph-notes-backend" as an inert placeholder .*\n {2}\+ create Worker "graph-notes-frontend" as an inert placeholder /);
  assert.deepEqual(planned.http.calls.filter(isWrite.http), []);
  assert.ok(planned.http.calls.filter((c) => c.token === "deploy").every((c) => c.method === "GET" && isWorkerCall(c)), "the plan uses the deploy token for reads of the Workers alone");

  const applied = await live(world, clone, "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.deepEqual(workerUploads(world.site).map((u) => u.name), ["graph-notes-backend", "graph-notes-frontend"]);
  assert.match(applied.out, /✓ Cloudflare reports Worker "graph-notes-backend" on all three endpoints a deploy asks: 5 rounds in a row, 18\.0 s after the upload was acknowledged \(7 rounds asked\); not-found answers on the way: 2 \(workers\/services\/<name> 1, workers\/workers\/<name> 1, workers\/scripts\/<name>\/subdomain 0\), the last 3\.0 s in/);
  assert.match(applied.out, /\+ workers\.dev and previews are off on Worker "graph-notes-frontend"\ndone$/);
  assert.ok(!Object.keys(world.site.workers).some((name) => name.endsWith("-preprod")), "a live bootstrap makes no pre-prod Worker");
  noSecrets(planned.out + applied.out);

  const again = await live(world, clone, "--apply");
  assert.equal(again.code, 0, again.out);
  assert.equal(workerUploads(world.site).length, 2, "a second run uploads nothing");
});

test("NEVER OVERWRITE, live: a live bootstrap of an app that is already deployed sends its Workers nothing", async () => {
  const world = freshWorld();
  world.local.tracked = ["backend/wrangler.jsonc", "frontend/wrangler.jsonc"];
  world.site.scripts.push("graph-notes-backend");
  world.site.workers = { "graph-notes-frontend": deployedWorker() };
  const before = JSON.stringify(world.site.workers);
  const applied = await live(world, cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER, "frontend/wrangler.jsonc": FRONTEND }), "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /Workers \(production\)\n {2}✓ Worker "graph-notes-backend" exists .*; it is left exactly as it is\n {2}✓ Worker "graph-notes-frontend" exists .*; it is left exactly as it is/);
  assert.deepEqual(workerUploads(world.site), []);
  assert.deepEqual(applied.http.calls.filter((c) => c.token === "deploy" && c.method !== "GET"), [], "the deploy token wrote nothing");
  assert.equal(JSON.stringify(world.site.workers), before);
});

test("a live bootstrap says what it could not read, and does not look at Workers while its plan has a conflict", async () => {
  const world = freshWorld();
  world.local.tracked = ["backend/wrangler.jsonc", "broken/wrangler.jsonc", "old/wrangler.toml"];
  const clone = cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER, "broken/wrangler.jsonc": "{ not json", "old/wrangler.toml": 'name = "old"\n' });
  const r = await live(world, clone);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /! broken\/wrangler\.jsonc was not read \(.*\), so its Worker is neither looked for nor created/);
  assert.match(r.out, /! old\/wrangler\.toml was not read \(old\/wrangler\.toml is TOML, which this tool does not read; write the Worker config as wrangler\.jsonc\), so its Worker is neither looked for nor created/);
  assert.match(r.out, /\+ create Worker "graph-notes-backend"/);

  const unlisted = freshWorld();
  unlisted.local.lsFilesFails = true;
  const u = await live(unlisted, cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER }));
  assert.match(u.out, /! could not list the Worker configs of .*: fatal: not a git repository — only the Worker of backend\/wrangler\.jsonc is looked for\n {2}\+ create Worker "graph-notes-backend"/);

  const other = freshWorld();
  other.local.remote = "https://github.com/owner/something-else.git";
  const c = await live(other, cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER }), "--apply");
  assert.equal(c.code, 2, c.out);
  assert.match(c.out, /Workers \(production\)\n {2}· not looked at while the plan above has a conflict\n1 conflict\(s\) — resolve them before --apply$/m);
  assert.deepEqual(c.http.calls.filter((x) => x.token === "deploy"), [], "no Worker of a clone of another repo is asked about, let alone created");

  const noToken = freshWorld();
  delete noToken.local.keychain["cloudflare-deploy-token"];
  noToken.local.github.environment = true;
  noToken.local.github.secrets = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];
  const t = await live(noToken, cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER }), "--apply");
  assert.equal(t.code, 2, t.out);
  assert.match(t.out, /✗ the Workers cannot be read, so none can be created or waited for: no keychain entry/);
  assert.deepEqual(t.http.calls.filter(isWrite.http), [], "and nothing else is applied either");
});

test("the last line of a live plan counts the Workers step: one to create, one to wait for, a conflict, one Cloudflare fails to answer about", async () => {
  // An app that an older version set up and nobody has deployed: only its Worker is missing.
  const world = freshWorld();
  const clone = cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER });
  assert.equal((await live(world, clone, "--apply")).code, 0);
  const summary = async () => {
    const r = await live(world, clone);
    return [r.code, r.out.split("\nBranch restriction")[0].split("\n").filter((line) => /^\d+ |^nothing to create/.test(line))];
  };
  const placeholder = world.site.workers["graph-notes-backend"];
  world.site.workers = {};
  world.site.scripts = world.site.scripts.filter((name) => name !== "graph-notes-backend");
  assert.deepEqual(await summary(), [0, ["1 change(s) planned"]]);
  world.site.workers = { "graph-notes-backend": placeholder };
  assert.deepEqual(await summary(), [0, ["nothing to create; --apply waits until Cloudflare reports 1 Worker(s) that no deploy has reached yet, or that it does not report everywhere"]]);
  world.site.workers = { "graph-notes-backend": deployedWorker() };
  assert.deepEqual(await summary(), [0, ["nothing to create — already bootstrapped"]]);
  world.site.workerDeny = true;
  assert.deepEqual(await summary(), [2, ["1 conflict(s) — resolve them before --apply"]]);
  world.site.workerDeny = false;
  world.site.workerLag = { "graph-notes-backend": { services: ["down"] } };
  const failed = await live(world, clone);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /Workers \(production\)\n {2}✗ the Workers could not be looked at: Cloudflare GET .* failed — 10001.*\n1 conflict\(s\) — resolve them before --apply/);
  noSecrets(failed.out);
});

test("a public app's route is not attached to a Worker that is still the placeholder; it is once the app is deployed", async () => {
  const world = freshPublicWorld();
  const clone = cloneWith({ "backend/wrangler.jsonc": WRANGLER_PUBLIC });
  const publicBootstrap = (...flags) => cli(world, ["bootstrap", "--public", "--repo", "owner/election-atlas", "--path", "/elections", "--clone", clone, "--config", writeConfig(), ...flags], { fetchOf: liveFetch });

  const first = await publicBootstrap("--apply");
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Worker "election-atlas" is not deployed yet, and a route can only name a deployed Worker — re-run with --public after its first deploy/);
  assert.deepEqual(workerUploads(world.site).map((u) => u.name), ["election-atlas"]);

  // Run again before the first deploy: the Worker is in the account's list now, but it is the placeholder.
  const second = await publicBootstrap("--apply");
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /· Worker "election-atlas" is still the placeholder bootstrap created, and a route can only name a deployed Worker — re-run with --public after its first deploy to add example\.com\/elections\*/);
  assert.deepEqual(world.site.routes.map((r) => r.script), ["home-site"], "no route points at the placeholder");

  // The owner sets a secret on it: a new version, without the placeholder's message, serves now.
  const placeholder = world.site.workers["election-atlas"];
  placeholder.versions.unshift(secretVersion("s"));
  placeholder.deployments.unshift({ id: "dep-s", created_on: "2026-12-29T01:00:00Z", versions: [{ version_id: "s", percentage: 100 }] });
  const withSecret = await publicBootstrap("--apply");
  assert.match(withSecret.out, /· Worker "election-atlas" is still the placeholder bootstrap created/);

  // Cloudflare's reads lag: the Worker is half reported, and it is not said what it serves.
  world.site.workerLag = { "election-atlas": { workers: [false], deployments: [false] } };
  const lagging = await publicBootstrap("--apply");
  assert.equal(lagging.code, 0, lagging.out);
  assert.match(lagging.out, /· Worker "election-atlas" has no deploy the tool can confirm, and a route can only name a deployed Worker/);
  assert.deepEqual(world.site.routes.map((r) => r.script), ["home-site"], "still no route");
  assert.equal(workerUploads(world.site).length, 1);

  // The app's first deploy replaces the placeholder's version; then the route is planned as it always was.
  world.site.workers["election-atlas"] = deployedWorker();
  const third = await publicBootstrap();
  assert.match(third.out, /\+ create route example\.com\/elections\* → Worker "election-atlas"/);
});

// --- check-workers: the guard of a deploy job ------------------------------------------------

const CI = { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };
const guard = (world, ...flags) => cli(world, ["check-workers", "--clone", twoWorkerClone(), ...flags], { env: CI });

test("check-workers passes when Cloudflare reports every Worker the job deploys, asking the three endpoints a deploy asks and nothing else", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-frontend-preprod"] = worker([workerVersion("p1")]);
  const r = await guard(world, "--env", "preprod");
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, [
    '✓ Worker "demo-backend-preprod" exists: Cloudflare reports it on all three endpoints a deploy asks, 5 rounds in a row',
    '✓ Worker "demo-frontend-preprod" exists: Cloudflare reports it on all three endpoints a deploy asks, 5 rounds in a row',
    "preprod: every Worker this job deploys exists, so the deploy creates none",
  ].join("\n"));
  const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers`;
  assert.deepEqual(r.http.calls.map((c) => `${c.token} ${c.method} ${c.url.slice(base.length)}`), ["demo-backend-preprod", "demo-frontend-preprod"].flatMap((name) => Array(WORKER_WAIT.rounds).fill([
    `deploy GET /services/${name}`, `deploy GET /workers/${name}`, `deploy GET /scripts/${name}/subdomain`,
  ]).flat()));
  assert.deepEqual(r.clock.sleeps, Array(2 * (WORKER_WAIT.rounds - 1)).fill(WORKER_WAIT.intervalMs), "a pause between a Worker's rounds");
  assert.ok(!r.proc.calls.some((c) => c.cmd === "security"), "in a job the credentials come from its environment; no keychain is read");
});

test("check-workers refuses a Worker Cloudflare does not report, names the bootstrap command that creates it, and creates nothing itself", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  const r = await guard(world, "--env", "preprod", "--repo", "owner/demo");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^✓ Worker "demo-backend-preprod" exists/);
  assert.match(r.out, /^✗ Worker "demo-frontend-preprod" is not reported by Cloudflare on workers\/services\/<name>, workers\/workers\/<name>, workers\/scripts\/<name>\/subdomain$/m);
  assert.match(r.out, /^preprod: refusing, before anything is migrated or deployed\. A deploy must not be what creates a Worker/m);
  assert.match(r.out, /^ {2}portfolio-app bootstrap --env preprod --repo owner\/demo --clone <dir> --apply$/m);
  assert.deepEqual(r.http.calls.filter(isWrite.http), [], "the guard never creates anything");
  assert.deepEqual(r.proc.calls.filter(isWrite.process), []);
  assert.deepEqual(workerUploads(world.site), []);
  assert.deepEqual(Object.keys(world.site.workers), ["demo-backend-preprod"]);
  noSecrets(r.out);

  // For the live Workers it names the live bootstrap; without --repo it leaves the name to be filled in.
  const production = await guard(twoWorkerWorld(), "--env", "production");
  assert.equal(production.code, 1);
  assert.match(production.out, /✗ Worker "demo-backend" is not reported by Cloudflare on/);
  assert.match(production.out, /^ {2}portfolio-app bootstrap --repo <owner\/name> --path \/<prefix> --clone <dir> --apply {3}\(with the app's other bootstrap flags, such as --public or --wrangler\)$/m);
  assert.deepEqual(production.http.calls.filter(isWrite.http), []);
});

test("check-workers refuses a Worker that Cloudflare reports in some places only: that is the lag a deploy would run into", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-frontend-preprod"] = deployedWorker();
  world.site.workerLag = { "demo-frontend-preprod": { workers: [false] } };
  const r = await guard(world, "--env", "preprod");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ Worker "demo-frontend-preprod" is not reported by Cloudflare on workers\/workers\/<name> \(it is on workers\/services\/<name>, workers\/scripts\/<name>\/subdomain: Cloudflare's reads have not caught up with a Worker made moments ago\)/);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  assert.deepEqual((await checkWorkers({ cf: account(world.site).cf, sleep: async () => {} }, ["demo-frontend-preprod"])).ok, true, "asked again once the lag is over, it passes");
});

test("check-workers does not take one good round as evidence: a Worker that is missing again in a later round is refused", async () => {
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-frontend-preprod"] = deployedWorker();
  world.site.workerLag = { "demo-frontend-preprod": { workers: [true, true, false] } };
  const r = await guard(world, "--env", "preprod");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ Worker "demo-frontend-preprod" is not reported by Cloudflare on workers\/workers\/<name> in round 3 of 5, after it was in the round before \(it is on /);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
});

test("check-workers fails closed: a refused token is a refusal that names the permission, a server error fails the step, and neither prints the account", async () => {
  const denied = twoWorkerWorld();
  denied.site.workerDeny = true;
  const r = await guard(denied, "--env", "preprod");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ Worker "demo-backend-preprod" could not be read: Cloudflare refused the deploy token \(.*\)\. The reads need "Account · Workers Scripts · Read", which "Account · Workers Scripts · Edit" includes/);

  const down = twoWorkerWorld();
  down.site.workers["demo-backend-preprod"] = deployedWorker();
  down.site.workerLag = { "demo-backend-preprod": { subdomain: ["down"] } };
  const d = await guard(down, "--env", "preprod");
  assert.equal(d.code, 1, d.out);
  assert.match(d.out, /portfolio-app: Cloudflare GET \/accounts\/<account>\/workers\/scripts\/demo-backend-preprod\/subdomain failed/);
  noSecrets(r.out + d.out);
});

test("check-workers needs --env, takes --repo as owner/name only, and is one of the actions a deploy job runs", async () => {
  const none = await guard(twoWorkerWorld());
  assert.equal(none.code, 2);
  assert.match(none.out, /check-workers needs --env preprod or --env production/);
  const bad = await guard(twoWorkerWorld(), "--env", "preprod", "--repo", "not a repo");
  assert.equal(bad.code, 2);
  assert.match(bad.out, /check-workers needs --repo <owner\/name>/);
  assert.deepEqual([...none.http.calls, ...bad.http.calls], [], "a usage error asks nothing");
  assert.ok(ACTION_COMMANDS.includes("check-workers"));
  assert.ok(ACTION_COMMANDS.indexOf("check-workers") < ACTION_COMMANDS.indexOf("migrate"), "listed where it runs: before migrate");
});

test("during the wait a dropped connection is asked again, and a refused token or any other error stops it at once", async () => {
  const a = account();
  a.site.workers[NAME] = deployedWorker();
  let calls = 0;
  const flaky = { ...a.cf, fetch: async (url, init) => { calls += 1; if (calls === 2) throw new TypeError("fetch failed"); return a.cf.fetch(url, init); } };
  const c = clock();
  const found = await waitForWorker({ cf: flaky, sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT });
  assert.deepEqual([found.ok, found.asked, found.unanswered], [true, 6, 1]);

  a.site.workerDeny = true;
  await assert.rejects(waitForWorker({ cf: a.cf, sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT }), /Authentication error/);
  const broken = { ...a.cf, fetch: async () => { throw new Error("some bug"); } };
  await assert.rejects(waitForWorker({ cf: broken, sleep: c.sleep, now: c.now }, NAME, { ...WORKER_WAIT }), /some bug/);
});

// --- secrets, and what the other commands say of a placeholder ---------------------------------

const SECRETS = JSON.stringify({ "backend/wrangler.jsonc": { KEY_ENCRYPTION_KEY: "generate" } });
const withSecrets = (world, ...flags) => cli(world, ["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone",
  cloneWith({ "backend/wrangler.jsonc": BACK, "frontend/wrangler.jsonc": FRONT, "preprod/secrets.json": SECRETS }), "--config", writeConfig(), ...flags]);

test("a secret is never set over one that may exist: a Worker Cloudflare half reports gets no secret until its secrets can be listed", async () => {
  // The twin exists and holds the key already, but Cloudflare answers "no such Worker" to the secrets list as it does to one read.
  const world = twoWorkerWorld();
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  world.site.workers["demo-frontend-preprod"] = deployedWorker();
  world.site.workerLag = { "demo-backend-preprod": { workers: never(3) } };
  const http = preprodFetch(world.site);
  const hidden = { ...world.site, workers: { "demo-frontend-preprod": world.site.workers["demo-frontend-preprod"] } };
  const lagging = preprodFetch(hidden);
  const fetch = (url, init) => (/\/secrets$/.test(new URL(url).pathname) ? lagging.fetch(url, init) : http.fetch(url, init));
  const out = [];
  const c = clock();
  const code = await main(["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone",
    cloneWith({ "backend/wrangler.jsonc": BACK, "frontend/wrangler.jsonc": FRONT, "preprod/secrets.json": SECRETS }), "--config", writeConfig(), "--apply"],
  { fetch, run: preprodRun(world.local).run, log: (l) => out.push(l), error: (l) => out.push(l), env: {}, sleep: c.sleep, now: c.now, randomBytes: (n) => Buffer.alloc(n, 7) });
  assert.equal(code, 0, out.join("\n"));
  assert.match(out.join("\n"), /· the secrets of Worker "demo-backend-preprod" cannot be listed yet \(Cloudflare does not report the Worker there\), and one that may be set is never set again — re-run once the Workers step above shows it as existing to set KEY_ENCRYPTION_KEY/);
  assert.deepEqual([...http.calls, ...lagging.calls].filter((x) => x.method === "PUT"), [], "no secret is written, and nothing is uploaded");
  assert.deepEqual(world.site.workers["demo-backend-preprod"].secrets, ["KEY_ENCRYPTION_KEY"]);
});

test("a secret planned for a Worker that did not exist is not set when someone else created the Worker in between and it already holds it", async () => {
  const world = twoWorkerWorld();
  const a = account(world.site);
  const actions = [
    ...(await planWorkers({ deployCf: a.deployCf }, ["demo-backend-preprod"])),
    { step: "secrets", kind: "worker-secret", state: "create", summary: "set secret", worker: "demo-backend-preprod", name: "KEY_ENCRYPTION_KEY", mark: "generate", onNewWorker: true },
  ];
  assert.equal(actions[0].state, "create");
  world.site.workers["demo-backend-preprod"] = deployedWorker();
  const c = clock();
  await applyPreprodBootstrap({ cf: a.cf, deployCf: a.deployCf, run: () => { throw new Error("nothing runs"); }, randomBytes: (n) => Buffer.alloc(n, 9), sleep: c.sleep, now: c.now, log: a.log }, actions, { repo: "owner/demo", config });
  assert.deepEqual(a.http.calls.filter(isWrite.http), [], "neither an upload nor a secret");
  assert.equal(a.logs.at(-1), '  · secret KEY_ENCRYPTION_KEY on Worker "demo-backend-preprod" is left alone: the Worker was not created by this run and already has it');
  assert.equal(world.site.workers["demo-backend-preprod"].secretValues, undefined);
});

test("status, verify-deploy and the release gate read a placeholder as what it is: not the commit", async () => {
  const world = twoWorkerWorld();
  const applied = await withSecrets(world, "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.deepEqual(world.site.workers["demo-backend-preprod"].secrets, ["KEY_ENCRYPTION_KEY"], "the new Worker's secret is set in the same run");
  const status = await cli(world, ["status", "--env", "preprod", "--clone", twoWorkerClone()], { env: CI });
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /! demo-backend-preprod: no commit tag, deployed .* — portfolio-app placeholder: created by bootstrap, replaced by the app's first deploy/);
  const verified = await cli(world, ["verify-deploy", "--env", "preprod", "--sha", SHA_A, "--clone", twoWorkerClone()], { env: CI });
  assert.equal(verified.code, 1, verified.out);
  assert.match(verified.out, /✗ Worker "demo-backend-preprod" is running a version with no commit tag/);
  const guarded = await guard(world, "--env", "preprod");
  assert.equal(guarded.code, 0, "and the guard passes: the Workers exist, which is all it asks");
});
