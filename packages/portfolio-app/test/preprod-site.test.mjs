// bootstrap-site --env preprod: the one sign-in app for the whole pre-prod hostname and the
// service token that never expires. Plan and apply run against the stub account, so these
// show the order and content of the calls the tool would make. No such call has been made
// on the real account: whether Cloudflare accepts each one is not shown here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectHostAccess } from "../skills/portfolio-app/scripts/lib/check-access.mjs";
import { applySite, formatSitePlan, planSite } from "../skills/portfolio-app/scripts/lib/site.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { backupFetch } from "./backup-helpers.mjs";
import { PREPROD_HOST, isWrite, preprodFetch, preprodRun, preprodWorld, serviceAuthPolicy, serviceToken } from "./preprod-helpers.mjs";

const CLIENT_SECRET = "client-secret-value-not-for-output";

function harness(world) {
  const http = preprodFetch(world.site);
  const proc = preprodRun(world.local);
  const logs = [];
  const cf = { fetch: http.fetch, token: SETUP_TOKEN, accountId: ACCOUNT };
  return { http, proc, logs, deps: { cf, run: proc.run, fetch: http.fetch, log: (l) => logs.push(l) } };
}
const creates = (actions) => actions.filter((a) => a.state === "create").map((a) => a.kind);

test("on an account with no pre-prod, the plan is: app, token, Service Auth policy, attach — and nothing is written", async () => {
  const world = preprodWorld({ siteReady: false });
  const h = harness(world);
  const actions = await planSite(h.deps, { config });
  assert.deepEqual(creates(actions), ["app", "token", "service-policy", "app-policy"]);
  assert.deepEqual(actions.find((a) => a.kind === "app").uris, [PREPROD_HOST], "the whole host, one destination");
  assert.deepEqual(h.http.calls.filter(isWrite.http), []);
  assert.deepEqual(h.proc.calls.filter(isWrite.process), []);
  const text = formatSitePlan(actions, { config, apply: false });
  assert.match(text, /plan only; nothing changes without --apply/);
  assert.match(text, /it never expires/);
  assert.match(text, /4 change\(s\) planned/);
});

test("apply creates the sign-in app first and alone, then the token, and the result passes the host check", async () => {
  const world = preprodWorld({ siteReady: false });
  const h = harness(world);
  await applySite(h.deps, await planSite(h.deps, { config }));

  const writes = h.http.calls.filter(isWrite.http);
  assert.deepEqual(writes.map((c) => `${c.method} ${new URL(c.url).pathname.split("/access/")[1].replace(/\/[^/]+$/, (m) => (m.startsWith("/app-") || m.startsWith("/pol-") ? "/<id>" : m))}`),
    ["POST apps", "POST service_tokens", "POST policies", "PUT apps/<id>"]);
  const [app, token, policy, attach] = writes;
  assert.deepEqual(app.body.destinations, [{ type: "public", uri: PREPROD_HOST }]);
  assert.equal(app.body.policies.length, 1, "the app is made with the sign-in policy only");
  assert.deepEqual(token.body, { name: "preprod-checks", duration: "forever" });
  assert.equal(policy.body.decision, "non_identity");
  assert.deepEqual(policy.body.include, [{ service_token: { token_id: world.site.serviceTokens[0].id } }]);
  assert.equal(attach.body.policies.length, 2);

  const found = inspectHostAccess(world.site.apps, world.site.policies, { host: PREPROD_HOST, policyName: "portfolio-app sign-in", serviceTokens: world.site.serviceTokens });
  assert.deepEqual(found.problems, []);
  assert.ok(found.serviceAuth);
  assert.deepEqual(creates(await planSite(h.deps, { config })), [], "a second plan has nothing left to do");
});

test("the token's secret goes to the keychain over stdin and appears in no log line and no argv", async () => {
  const world = preprodWorld({ siteReady: false });
  const h = harness(world);
  await applySite(h.deps, await planSite(h.deps, { config }));
  assert.equal(world.local.keychain["preprod-checks-client-secret"], CLIENT_SECRET);
  assert.equal(world.local.keychain["preprod-checks-client-id"], "client-id.access");
  assert.doesNotMatch(h.logs.join("\n"), new RegExp(CLIENT_SECRET));
  for (const call of h.proc.calls) assert.ok(!call.args.join(" ").includes(CLIENT_SECRET), "never an argument");
});

test("if the secret cannot be stored, the token just made is deleted again and the sign-in app stays", async () => {
  const world = preprodWorld({ siteReady: false });
  world.local.keychainWriteFails = true;
  const h = harness(world);
  const actions = await planSite(h.deps, { config });
  await assert.rejects(applySite(h.deps, actions), /its secret could not be stored .* the token was deleted again/);
  assert.deepEqual(world.site.serviceTokens, []);
  assert.equal(world.site.apps.length, 1, "the gate was made first and is still there");
  assert.doesNotMatch(JSON.stringify(h.logs), new RegExp(CLIENT_SECRET));
});

test("a setup token that may not read service tokens is a conflict that names the permission; apply refuses", async () => {
  const world = preprodWorld({ siteReady: false });
  world.site.deny = ["service_tokens"];
  const h = harness(world);
  const actions = await planSite(h.deps, { config });
  const conflict = actions.find((a) => a.state === "conflict");
  assert.match(conflict.summary, /may not read service tokens .*Access: Service Tokens · Edit/);
  await assert.rejects(applySite(h.deps, actions), /refusing to apply: 1 conflict/);
  assert.deepEqual(h.http.calls.filter(isWrite.http), []);
});

test("without the reusable sign-in policy there is nothing to build the gate from: a conflict", async () => {
  const world = preprodWorld({ siteReady: false });
  world.site.policies = [];
  const h = harness(world);
  const actions = await planSite(h.deps, { config });
  assert.match(actions.find((a) => a.state === "conflict").summary, /no reusable policy "portfolio-app sign-in"/);
  assert.ok(!creates(actions).includes("app"));
});

test("an existing token whose secret the keychain does not hold is a warning, and no second token is made", async () => {
  const world = preprodWorld();
  world.site.serviceTokens.push(serviceToken());
  const h = harness(world);
  const actions = await planSite(h.deps, { config });
  assert.ok(!creates(actions).includes("token"));
  assert.match(actions.find((a) => a.kind === "keychain").summary, /Cloudflare shows a secret only once/);
});

test("an existing policy by the service policy's name that does not admit exactly the token is a conflict naming what to delete", async () => {
  const cases = { "another token": [serviceToken()], "a token that is gone": [] };
  for (const [what, tokens] of Object.entries(cases)) {
    const world = preprodWorld();
    world.site.serviceTokens = tokens;
    world.site.policies.push(serviceAuthPolicy("tok-9"));
    const h = harness(world);
    const actions = await planSite(h.deps, { config });
    const conflicts = actions.filter((a) => a.state === "conflict");
    assert.equal(conflicts.length, 1, what);
    assert.match(conflicts[0].summary, /does not admit exactly the service token "preprod-checks": delete the policy "portfolio-app preprod-checks" .*then re-run/, what);
    await assert.rejects(applySite(h.deps, actions), /refusing to apply: 1 conflict/);
    assert.deepEqual(h.http.calls.filter(isWrite.http), [], what);

    world.site.policies.pop();
    await applySite(h.deps, await planSite(h.deps, { config }));
    assert.deepEqual(creates(await planSite(h.deps, { config })), [], "with the policy deleted, a re-run finishes the setup");
  }
});

// --- CLI ---------------------------------------------------------------------------

function writeConfig() {
  const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

async function cli(world, argv) {
  const http = backupFetch(world.site);
  const proc = preprodRun(world.local);
  const out = [];
  const code = await main(argv, { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {} });
  return { code, out: out.join("\n"), http, proc };
}

test("cli bootstrap-site plans by default, applies with --apply, and needs --env preprod", async () => {
  const world = preprodWorld({ siteReady: false });
  const plan = await cli(world, ["bootstrap-site", "--env", "preprod", "--config", writeConfig()]);
  assert.equal(plan.code, 0, plan.out);
  assert.deepEqual(plan.http.calls.filter(isWrite.http), []);
  assert.deepEqual(world.site.apps, []);
  const applied = await cli(world, ["bootstrap-site", "--env", "preprod", "--config", writeConfig(), "--apply"]);
  assert.equal(applied.code, 0, applied.out);
  assert.equal(world.site.apps.length, 1);
  assert.ok(applied.http.calls.every((c) => c.token !== "deploy"), "the site's gate is made with the setup token");
  for (const text of [plan.out, applied.out]) {
    for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, CLIENT_SECRET, ACCOUNT]) assert.ok(!text.includes(secret));
  }
  assert.equal((await cli(world, ["bootstrap-site", "--config", writeConfig()])).code, 2);
  assert.equal((await cli(world, ["bootstrap-site", "--env", "production", "--config", writeConfig()])).code, 2);
});
