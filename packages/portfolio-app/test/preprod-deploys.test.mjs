// verify-deploy, status, release-gate and rollback: what they conclude from Cloudflare's
// deployment and version records and GitHub's deployment records. The Cloudflare records
// are the recorded ones (fixtures/cloudflare-recorded.json) or copies of them with a commit
// tag added; the GitHub answers are in the shapes `gh api` gave on 2026-12-28.
//
// No Worker on the account is deployed with a commit tag yet, so "a tagged version reads
// back as its commit" rests on the recorded `workers/tag` of a pull-request preview, not on
// a tagged deploy. The rollback's write has never been sent to the real API.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fullSha, notRunning, planRollback, runningVersion, verifyDeploy } from "../skills/portfolio-app/scripts/lib/deploys.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";
import { flagsFetch } from "./flags-helpers.mjs";
import { SHA_A, SHA_B, cloneWith, fixtureText, isWrite, preprodFetch, preprodRun, preprodWorld, recorded, worker, workerVersion } from "./preprod-helpers.mjs";

const REPO = "owner/demo";
const FRONT = fixtureText("t2.wrangler.jsonc");
const BACK = FRONT.replaceAll("demo-frontend", "demo-backend");
const cfOf = (world) => ({ fetch: preprodFetch(world.site).fetch, token: DEPLOY_TOKEN, accountId: ACCOUNT });

test("what is deployed today, as recorded, carries no commit tag — so it reads as untagged and is refused", async () => {
  const world = preprodWorld();
  world.site.workers["site-shell"] = { deployments: recorded.deployments.result.deployments, versions: [recorded.version.result], secrets: [] };
  const running = await runningVersion(cfOf(world), "site-shell");
  assert.equal(running.deployed, true);
  assert.equal(running.versionId, recorded.version.result.id);
  assert.equal(running.tag, null);
  assert.equal(running.message, "main c11959f");
  assert.match(notRunning(running, SHA_A), /running a version with no commit tag/);
});

test("the tag is read from the version's annotations, where the recorded preview upload has one", () => {
  const tagged = recorded.versions.result.items.find((v) => v.annotations["workers/tag"]);
  assert.equal(tagged.annotations["workers/tag"], "pr-14");
});

test("verifyDeploy passes only when every Worker serves exactly that commit", async () => {
  const world = preprodWorld();
  world.site.workers.a = worker([workerVersion("v2", SHA_A), workerVersion("v1", SHA_B)]);
  world.site.workers.b = worker([workerVersion("v9", SHA_A)]);
  assert.equal((await verifyDeploy(cfOf(world), ["a", "b"], SHA_A)).ok, true);

  world.site.workers.b = worker([workerVersion("v9", SHA_B)]);
  const behind = await verifyDeploy(cfOf(world), ["a", "b"], SHA_A);
  assert.equal(behind.ok, false);
  assert.equal(behind.results[1].reason, `Worker "b" is running ${SHA_B}, not ${SHA_A}`);

  world.site.workers.b = worker([workerVersion("v9", SHA_A), workerVersion("v8", SHA_A)], { deployed: ["v9", "v8"] });
  assert.match((await verifyDeploy(cfOf(world), ["b"], SHA_A)).results[0].reason, /serving more than one version/);
  assert.match((await verifyDeploy(cfOf(world), ["missing"], SHA_A)).results[0].reason, /Worker "missing" is not deployed/);
  world.site.workers.never = worker([], {});
  assert.match((await verifyDeploy(cfOf(world), ["never"], SHA_A)).results[0].reason, /is not deployed/);
});

test("fullSha takes a full commit only", () => {
  assert.equal(fullSha(` ${SHA_A.toUpperCase()}\n`), SHA_A);
  assert.throws(() => fullSha("c11959f"), /not a full 40-character commit sha/);
  assert.throws(() => fullSha(undefined), /not a full/);
});

// --- CLI ---------------------------------------------------------------------------

/** A two-Worker app whose pre-prod Workers both run `sha`, with a successful preprod deployment record for it. */
function releasedWorld(sha = SHA_A) {
  const world = preprodWorld();
  world.site.workers["demo-backend-preprod"] = worker([workerVersion("b2", sha), workerVersion("b1", SHA_B)]);
  world.site.workers["demo-frontend-preprod"] = worker([workerVersion("f2", sha), workerVersion("f1", SHA_B)]);
  world.local.github.onBranch = [sha];
  world.local.github.deployments = [{ id: 7, sha, environment: "preprod", created_at: "2026-12-28T10:00:00Z", statuses: ["success", "in_progress"] }];
  return world;
}
const cloneDir = () => cloneWith({ "backend/wrangler.jsonc": BACK, "frontend/wrangler.jsonc": FRONT });

async function cli(world, argv) {
  // With the key-value API on top: the release gate asks for the app's switch store, and this app has none.
  const http = flagsFetch(world.site);
  const proc = preprodRun(world.local);
  const out = [];
  const code = await main([...argv, "--clone", cloneDir(), "--wrangler", "backend/wrangler.jsonc", "--wrangler", "frontend/wrangler.jsonc"],
    { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
  return { code, out: out.join("\n"), http, proc };
}
const gate = (world, sha = SHA_A) => cli(world, ["release-gate", "--repo", REPO, "--sha", sha]);

test("release-gate passes when the commit is on the default branch, its preprod deployment succeeded and pre-prod runs it", async () => {
  const r = await gate(releasedWorld());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`✓ ${SHA_A} is on main`));
  assert.match(r.out, /✓ GitHub's newest preprod deployment of a{40} succeeded/);
  assert.match(r.out, /✓ Worker "demo-backend-preprod" is running a{40}/);
  assert.match(r.out, /may be released to production/);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  assert.deepEqual(r.proc.calls.filter(isWrite.process), []);
});

test("release-gate refuses a commit that is not on the default branch, or that GitHub does not know", async () => {
  const offBranch = releasedWorld();
  offBranch.local.github.onBranch = [];
  const r = await gate(offBranch);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ a{40} is not on main of owner\/demo/);
  const unknown = releasedWorld();
  unknown.local.github.unknownCommits = [SHA_A];
  assert.equal((await gate(unknown)).code, 1);
});

test("release-gate refuses when the newest preprod deployment did not succeed, or there is none", async () => {
  const failed = releasedWorld();
  failed.local.github.deployments.push({ id: 8, sha: SHA_A, environment: "preprod", created_at: "2026-12-28T11:00:00Z", statuses: ["failure", "in_progress"] });
  const r = await gate(failed);
  assert.equal(r.code, 1);
  assert.match(r.out, /newest preprod deployment of a{40} is "failure", not success/, "an earlier success does not count once a later run failed");

  const running = releasedWorld();
  running.local.github.deployments[0].statuses = ["in_progress"];
  assert.match((await gate(running)).out, /is "in_progress", not success/);

  const none = releasedWorld();
  none.local.github.deployments = [{ id: 9, sha: SHA_A, environment: "production", created_at: "2026-12-28T10:00:00Z", statuses: ["success"] }];
  const missing = await gate(none);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /GitHub has no preprod deployment record for a{40}/, "a production record is not a preprod one");
});

test("release-gate refuses when one pre-prod Worker has moved on to another commit", async () => {
  const world = releasedWorld();
  world.site.workers["demo-frontend-preprod"] = worker([workerVersion("f3", SHA_B), workerVersion("f2", SHA_A)]);
  const r = await gate(world);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ Worker "demo-frontend-preprod" is running b{40}, not a{40}/);
  assert.match(r.out, /may NOT be released — refusing/);
});

test("release-gate reads the pre-prod Workers, never the live ones, and takes a full sha only", async () => {
  const r = await gate(releasedWorld());
  const scripts = r.http.calls.map((c) => /workers\/scripts\/([^/]+)\//.exec(c.url)?.[1]).filter(Boolean);
  assert.deepEqual([...new Set(scripts)], ["demo-backend-preprod", "demo-frontend-preprod"]);
  assert.equal((await gate(releasedWorld(), "abc1234")).code, 2);
});

test("verify-deploy and status name the Workers of the environment asked for", async () => {
  const world = releasedWorld();
  world.site.workers["demo-backend"] = worker([workerVersion("p1", SHA_B)]);
  const ok = await cli(world, ["verify-deploy", "--env", "preprod", "--sha", SHA_A]);
  assert.equal(ok.code, 0, ok.out);
  const prod = await cli(world, ["verify-deploy", "--env", "production", "--sha", SHA_A]);
  assert.equal(prod.code, 1);
  assert.match(prod.out, /✗ Worker "demo-backend" is running b{40}, not a{40}/);
  assert.match(prod.out, /✗ Worker "demo-frontend" is not deployed/);
  const status = await cli(world, ["status", "--env", "production"]);
  assert.equal(status.code, 0);
  assert.match(status.out, /✓ demo-backend: b{40}, deployed /);
  assert.match(status.out, /· demo-frontend: not deployed/);
  assert.equal((await cli(world, ["verify-deploy", "--sha", SHA_A])).code, 2, "--env must be stated");
});

test("rollback plans by default; --apply makes the tagged version the one serving, in the order of --wrangler", async () => {
  const world = releasedWorld();
  const plan = await cli(world, ["rollback", "--env", "preprod", "--to", SHA_B]);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /plan only; nothing changes without --apply/);
  assert.match(plan.out, /\+ roll Worker "demo-backend-preprod" back to version b1 \(b{40}\); it is running a{40}/);
  assert.deepEqual(plan.http.calls.filter(isWrite.http), []);

  const applied = await cli(world, ["rollback", "--env", "preprod", "--to", SHA_B, "--apply"]);
  assert.equal(applied.code, 0, applied.out);
  const posts = applied.http.calls.filter(isWrite.http);
  assert.deepEqual(posts.map((c) => /scripts\/([^/]+)\/deployments$/.exec(c.url)[1]), ["demo-backend-preprod", "demo-frontend-preprod"]);
  // The body wrangler 4.152.0's own rollback sends: one version at 100 percent, and a message.
  assert.deepEqual(posts[0].body, { strategy: "percentage", versions: [{ version_id: "b1", percentage: 100 }], annotations: { "workers/message": `rollback to ${SHA_B}` } });
  assert.ok(posts.every((c) => c.token === "deploy"));
  assert.equal((await cli(world, ["verify-deploy", "--env", "preprod", "--sha", SHA_B])).code, 0);
  const again = await cli(world, ["rollback", "--env", "preprod", "--to", SHA_B, "--apply"]);
  assert.match(again.out, /✓ Worker "demo-backend-preprod" is already running b{40}/);
  assert.deepEqual(again.http.calls.filter(isWrite.http), []);
});

test("rollback changes nothing when any Worker has no version for the commit: an app is never left on two commits", async () => {
  const world = releasedWorld();
  world.site.workers["demo-frontend-preprod"] = worker([workerVersion("f2", SHA_A)]);
  const r = await cli(world, ["rollback", "--env", "preprod", "--to", SHA_B, "--apply"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /✗ Worker "demo-frontend-preprod" has no version tagged b{40} among its 1 newest/);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  const actions = await planRollback(cfOf(world), ["nope"], SHA_B);
  assert.equal(actions[0].state, "conflict");
});
