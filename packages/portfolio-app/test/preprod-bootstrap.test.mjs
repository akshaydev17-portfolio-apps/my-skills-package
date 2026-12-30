// bootstrap --env preprod: an app's pre-prod twins. Plan and apply run against the stub
// account and stub gh, so these show which calls the tool would make and with which
// names. None of the write calls has been made on the real account or a real repo.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonc } from "../skills/portfolio-app/scripts/lib/wrangler-config.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { DATA_TOKEN, PREPROD_TOKEN, cloneWith, fixtureText, isWrite, noContactColumns, preprodFetch, preprodRun, preprodWorld, worker, workerVersion } from "./preprod-helpers.mjs";
import { isWorkerCall, workerUploads } from "./workers-fake.mjs";

const REPO = "owner/election-atlas";
const ATLAS = fixtureText("election-atlas.wrangler.jsonc");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";

function atlasWorld(opts) {
  const world = preprodWorld(opts);
  world.local.remote = "https://github.com/owner/election-atlas.git";
  world.local.tracked = ["backend/wrangler.jsonc"];
  world.site.d1.push({ uuid: LIVE_ID, name: "election-atlas" });
  world.site.r2.push({ name: "election-atlas-docs" });
  return world;
}

function writeConfig() {
  const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

async function cli(world, argv) {
  const http = preprodFetch(world.site);
  const proc = preprodRun(world.local);
  const out = [];
  const code = await main(argv, { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {}, randomBytes: (n) => Buffer.alloc(n, 7), sleep: async () => {} });
  return { code, out: out.join("\n"), http, proc };
}
const bootstrap = (world, cloneDir, ...flags) => cli(world, ["bootstrap", "--env", "preprod", "--repo", REPO, "--clone", cloneDir, "--config", writeConfig(), ...flags]);
/** Every quoted name in the plan's "create" and "exists" lines. */
const quotedNames = (text) => [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

test("each pre-prod environment takes jobs from main only before a secret is set in it, also when the run stops at a Worker secret", async () => {
  const files = { "backend/wrangler.jsonc": ATLAS, "preprod/secrets.json": JSON.stringify({ "backend/wrangler.jsonc": { KEY_ENCRYPTION_KEY: "generate" } }) };
  const open = () => ({ secrets: [], variables: {}, values: {} });
  for (const environments of [{}, { preprod: open(), "preprod-data": open() }]) {
    const world = atlasWorld();
    world.local.github.environments = environments;
    world.site.refusesWorkerSecrets = true;
    const r = await bootstrap(world, cloneWith(files), "--apply");
    assert.equal(r.code, 1, r.out);
    for (const name of ["preprod", "preprod-data"]) {
      const { branchPolicy, branches, secrets } = world.local.github.environments[name];
      assert.ok(secrets.includes("CLOUDFLARE_API_TOKEN"), name);
      assert.deepEqual(branchPolicy, { protected_branches: false, custom_branch_policies: true }, name);
      assert.deepEqual(branches?.map((b) => `${b.type} ${b.name}`), ["branch main"], name);
      const restricted = r.proc.calls.findIndex((c) => c.args.includes("POST") && c.args.some((a) => a.endsWith(`/environments/${name}/deployment-branch-policies`)));
      const firstSecret = r.proc.calls.findIndex((c) => c.args[0] === "secret" && c.args[1] === "set" && c.args.at(-1) === name);
      assert.ok(restricted !== -1 && restricted < firstSecret, `${name} is restricted before its first secret`);
    }
  }
});

test("the plan for election-atlas names only -preprod resources and writes nothing", async () => {
  const world = atlasWorld();
  const cloneDir = cloneWith({ "backend/wrangler.jsonc": ATLAS, ...noContactColumns("election-atlas") });
  const r = await bootstrap(world, cloneDir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /plan only; nothing changes without --apply/);
  assert.match(r.out, /\+ create D1 database "election-atlas-preprod"/);
  assert.match(r.out, /\+ create R2 bucket "election-atlas-docs-preprod"/);
  assert.match(r.out, /\+ create environment preprod/);

  // Every resource the plan names is a pre-prod one; the only other quoted names are the
  // whole-host sign-in app and the service token.
  // The one place a pre-prod plan names production is the branch restriction of the two GitHub environments.
  const [resources, branches] = r.out.split("Branch restriction");
  const names = quotedNames(resources).filter((n) => !["preprod (all apps)", "preprod-checks"].includes(n));
  assert.ok(names.length >= 3);
  for (const name of names) assert.ok(name.endsWith("-preprod"), `"${name}" is not a pre-prod name`);
  assert.doesNotMatch(resources, /production/);
  assert.match(branches, /\+ restrict environment "preprod" to jobs from main/);
  assert.match(branches, /! environment "production" does not exist yet/);
  assert.ok(!r.out.includes(LIVE_ID), "the live database id is not part of a pre-prod plan");

  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  assert.deepEqual(r.proc.calls.filter(isWrite.process), []);
  assert.equal(readFileSync(join(cloneDir, "backend/wrangler.jsonc"), "utf8"), ATLAS, "the clone is untouched");
  assert.deepEqual(world.site.d1.map((d) => d.name), ["election-atlas"]);
  assert.deepEqual(world.local.github.environments, {});
  // A plan reads the deploy token for one thing: to ask Cloudflare whether each pre-prod Worker exists.
  const withDeployToken = r.http.calls.filter((c) => c.token === "deploy");
  assert.ok(withDeployToken.length > 0 && withDeployToken.every((c) => c.method === "GET" && isWorkerCall(c)), "the deploy token is used for reads of the Worker alone");
  assert.match(r.out, /Workers\n {2}\+ create Worker "election-atlas-preprod" as an inert placeholder \(no route, workers\.dev and previews off\) and wait until Cloudflare reports it/);
  assert.deepEqual(workerUploads(world.site), [], "a plan uploads nothing");
});

test("apply creates the twins and the preprod environment, and touches nothing named production", async () => {
  const world = atlasWorld();
  const cloneDir = cloneWith({ "backend/wrangler.jsonc": ATLAS });
  const r = await bootstrap(world, cloneDir, "--apply");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(world.site.d1.map((d) => d.name), ["election-atlas", "election-atlas-preprod"]);
  assert.deepEqual(world.site.r2.map((b) => b.name), ["election-atlas-docs", "election-atlas-docs-preprod"]);
  const { preprod, "preprod-data": data, ...others } = world.local.github.environments;
  assert.deepEqual(others, {});
  assert.deepEqual(preprod.secrets, ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
  assert.equal(preprod.values.CLOUDFLARE_API_TOKEN, PREPROD_TOKEN, "preprod is given the app's own pre-prod token");
  assert.deepEqual(data.secrets, ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
  assert.equal(data.values.CLOUDFLARE_API_TOKEN, DATA_TOKEN);
  assert.deepEqual(data.branches.map((b) => `${b.type} ${b.name}`), ["branch main"]);
  assert.ok(!r.proc.calls.some((c) => c.input?.includes(DEPLOY_TOKEN)), "the live deploy token is handed to nothing");
  for (const call of r.proc.calls.filter(isWrite.process)) assert.ok(!call.args.some((a) => /production/.test(a)), `nothing named production is written: ${call.args.join(" ")}`);
  assert.deepEqual(world.local.github.environments.preprod.branchPolicy, { protected_branches: false, custom_branch_policies: true });
  assert.deepEqual(world.local.github.environments.preprod.branches.map((b) => `${b.type} ${b.name}`), ["branch main"], "the new environment takes jobs from main only");
  assert.deepEqual(r.http.calls.filter((c) => c.method === "POST" && !isWorkerCall(c)).map((c) => c.body.name), ["election-atlas-preprod", "election-atlas-docs-preprod"]);
  // The pre-prod Worker is created too, so that the first deploy does not create it; workers.test.mjs has the rules.
  assert.deepEqual(workerUploads(world.site).map((u) => u.name), ["election-atlas-preprod"], "one Worker is uploaded, and it is the pre-prod one");
  assert.deepEqual(r.http.calls.filter((c) => isWorkerCall(c) && c.method !== "GET").map((c) => [c.token, c.method]), [["deploy", "PUT"], ["deploy", "POST"]], "with the deploy token: the upload, then workers.dev and previews off");
  assert.ok(!r.http.calls.some((c) => /\/access\//.test(c.url) && c.method !== "GET"), "no Access app or policy is created or changed");

  // The config has no env.preprod yet, so the id is printed for the pull request that adds it.
  const twinId = world.site.d1[1].uuid;
  assert.match(r.out, new RegExp(`database_id of "election-atlas-preprod" for env\\.preprod: ${twinId}`));
  assert.equal(readFileSync(join(cloneDir, "backend/wrangler.jsonc"), "utf8"), ATLAS);
  for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, ACCOUNT]) assert.ok(!r.out.includes(secret));

  delete world.local.keychain["cloudflare-preprod-data-token"];
  const again = await bootstrap(world, cloneDir);
  assert.equal(again.code, 0);
  assert.match(again.out, /nothing to create; --apply waits until Cloudflare reports 1 Worker\(s\)/, "the Worker still serves the placeholder");
});

test("the twin's id is written over the placeholder in env.preprod, and the live id is left alone", async () => {
  const world = preprodWorld();
  world.local.tracked = ["wrangler.jsonc"];
  const text = fixtureText("t2.wrangler.jsonc").replace("22222222-2222-2222-2222-222222222222", "REPLACE_AFTER_d1_create");
  const cloneDir = cloneWith({ "wrangler.jsonc": text });
  const r = await cli(world, ["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone", cloneDir, "--config", writeConfig(), "--apply"]);
  assert.equal(r.code, 0, r.out);
  const written = parseJsonc(readFileSync(join(cloneDir, "wrangler.jsonc"), "utf8"));
  assert.equal(written.env.preprod.d1_databases[0].database_id, world.site.d1.find((d) => d.name === "demo-preprod").uuid);
  assert.equal(written.d1_databases[0].database_id, LIVE_ID);
});

test("an env.preprod that carries some other database's id is a conflict, not something to overwrite", async () => {
  const world = preprodWorld();
  world.local.tracked = ["wrangler.jsonc"];
  world.site.d1.push({ uuid: "33333333-3333-3333-3333-333333333333", name: "demo-preprod" });
  const r = await cli(world, ["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone", cloneWith({ "wrangler.jsonc": fixtureText("t2.wrangler.jsonc") }), "--config", writeConfig(), "--apply"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /env\.preprod carries a database_id for "demo-preprod" that is not the id of the database by that name/);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
});

test("without the whole-host sign-in app nothing is applied, and the plan says which command makes it", async () => {
  const world = atlasWorld({ siteReady: false });
  const r = await bootstrap(world, cloneWith({ "backend/wrangler.jsonc": ATLAS }), "--apply");
  assert.equal(r.code, 2);
  assert.match(r.out, /✗ no Access app guards the whole of preprod\.example\.com.*bootstrap-site --env preprod/);
  assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  assert.deepEqual(r.proc.calls.filter(isWrite.process), []);
});

test("--access-vars writes the whole-host app's AUD into the preprod environment only", async () => {
  const world = atlasWorld();
  const r = await bootstrap(world, cloneWith({ "backend/wrangler.jsonc": ATLAS }), "--access-vars", "--apply");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(world.local.github.environments.preprod.variables, { ACCESS_AUD: world.site.apps[0].aud, ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.com" });
  assert.deepEqual(Object.keys(world.local.github.environments), ["preprod", "preprod-data"]);
  assert.deepEqual(world.local.github.environments["preprod-data"].variables, {}, "the variables are preprod's alone");
});

test("the service token reaches the preprod environment when the keychain holds it, and is reported missing when not", async () => {
  const without = await bootstrap(atlasWorld(), cloneWith({ "backend/wrangler.jsonc": ATLAS }));
  assert.match(without.out, /the keychain holds no service token "preprod-checks".*hosted checks of pre-prod are skipped/);
  const world = atlasWorld();
  Object.assign(world.local.keychain, { "preprod-checks-client-id": "client-id.access", "preprod-checks-client-secret": "client-secret-value-not-for-output" });
  const r = await bootstrap(world, cloneWith({ "backend/wrangler.jsonc": ATLAS }), "--apply");
  assert.equal(r.code, 0, r.out);
  assert.equal(world.local.github.environments.preprod.values.CF_ACCESS_CLIENT_SECRET, "client-secret-value-not-for-output");
  assert.ok(!r.out.includes("client-secret-value-not-for-output"));
  const sets = r.proc.calls.filter((c) => c.cmd === "gh" && c.args[1] === "set");
  assert.ok(sets.every((c) => !c.args.includes("client-secret-value-not-for-output")), "a secret travels on stdin, never as an argument");
});

test("Worker secrets: generated ones are set with the deploy token once the Worker exists; the owner's are only reported", async () => {
  const secrets = JSON.stringify({ "backend/wrangler.jsonc": { KEY_ENCRYPTION_KEY: "generate", ADMIN_EMAILS: "allowed-emails", THIRD_PARTY_KEY: "owner" } });
  const files = { "backend/wrangler.jsonc": ATLAS, "preprod/secrets.json": secrets };

  // No Worker yet: the same run creates it and then sets its secrets, so nothing waits for a first deploy.
  const before = atlasWorld();
  const early = await bootstrap(before, cloneWith(files));
  assert.equal(early.code, 0, early.out);
  assert.match(early.out, /\+ set secret KEY_ENCRYPTION_KEY on Worker "election-atlas-preprod" to 32 new random bytes \(base64\) \(once the Workers step above has created it\)/);
  assert.match(early.out, /! Worker "election-atlas-preprod" needs secret THIRD_PARTY_KEY, a value only the owner has/);
  assert.doesNotMatch(early.out, /re-run/);
  const fresh = await bootstrap(before, cloneWith(files), "--apply");
  assert.equal(fresh.code, 0, fresh.out);
  const writes = fresh.http.calls.filter((c) => c.token === "deploy" && c.method !== "GET").map((c) => `${c.method} ${new URL(c.url).pathname.split("/workers/")[1]}`);
  assert.deepEqual(writes, ["PUT scripts/election-atlas-preprod", "POST scripts/election-atlas-preprod/subdomain", "PUT scripts/election-atlas-preprod/secrets", "PUT scripts/election-atlas-preprod/secrets"],
    "the Worker is created and reported first; its secrets are set after, with the call an existing Worker always got");
  assert.deepEqual(before.site.workers["election-atlas-preprod"].secrets, ["KEY_ENCRYPTION_KEY", "ADMIN_EMAILS"]);
  assert.ok(fresh.out.indexOf("✓ Cloudflare reports Worker") < fresh.out.lastIndexOf("+ set secret KEY_ENCRYPTION_KEY on Worker"), "in that order in the output too");
  assert.deepEqual(workerUploads(before.site).length, 1);

  const world = atlasWorld();
  world.site.workers["election-atlas-preprod"] = worker([workerVersion("v1")], { secrets: [] });
  const r = await bootstrap(world, cloneWith(files), "--apply");
  assert.equal(r.code, 0, r.out);
  const puts = r.http.calls.filter((c) => c.method === "PUT");
  assert.deepEqual(puts.map((c) => [c.token, c.body.name, c.body.type]), [["deploy", "KEY_ENCRYPTION_KEY", "secret_text"], ["deploy", "ADMIN_EMAILS", "secret_text"]]);
  assert.ok(puts.every((c) => c.url.includes("/workers/scripts/election-atlas-preprod/secrets")), "only the pre-prod Worker is given a secret");
  const values = world.site.workers["election-atlas-preprod"].secretValues;
  assert.equal(values.KEY_ENCRYPTION_KEY, Buffer.alloc(32, 7).toString("base64"), "32 random bytes, base64");
  assert.equal(values.ADMIN_EMAILS, config.allowedEmails.join(","));
  assert.ok(!r.out.includes(values.KEY_ENCRYPTION_KEY) && !r.out.includes(values.ADMIN_EMAILS), "no value is printed");

  const again = await bootstrap(world, cloneWith(files));
  assert.match(again.out, /✓ Worker "election-atlas-preprod" has secret KEY_ENCRYPTION_KEY/);
  assert.deepEqual(again.http.calls.filter(isWrite.http), [], "a secret that is set is not set again");
});

test("a secrets list with an unknown mark, or for a config that is not the app's, is a conflict", async () => {
  const bad = await bootstrap(atlasWorld(), cloneWith({ "backend/wrangler.jsonc": ATLAS, "preprod/secrets.json": JSON.stringify({ "backend/wrangler.jsonc": { X: "copy-from-prod" } }) }));
  assert.equal(bad.code, 2);
  assert.match(bad.out, /marks X as "copy-from-prod"/);
  const stray = await bootstrap(atlasWorld(), cloneWith({ "backend/wrangler.jsonc": ATLAS, "preprod/secrets.json": JSON.stringify({ "frontend/wrangler.jsonc": { X: "generate" } }) }));
  assert.equal(stray.code, 2);
  assert.match(stray.out, /lists secrets for frontend\/wrangler\.jsonc, which is not one of this run's Worker configs/);
});

test("flags that choose a name or a sign-in shape do not go with --env preprod, and a clone of another repo is refused", async () => {
  const cloneDir = cloneWith({ "backend/wrangler.jsonc": ATLAS });
  for (const flags of [["--public"], ["--path", "/elections"], ["--d1", "other"], ["--public-path", "/elections"]]) {
    const r = await bootstrap(atlasWorld(), cloneDir, ...flags);
    assert.equal(r.code, 2, flags.join(" "));
    assert.match(r.out, /does not go with --env preprod/);
  }
  const world = atlasWorld();
  world.local.remote = "https://github.com/owner/something-else.git";
  const r = await bootstrap(world, cloneDir);
  assert.equal(r.code, 2);
  assert.match(r.out, /is a clone of owner\/something-else, not owner\/election-atlas/);
  assert.equal((await cli(atlasWorld(), ["bootstrap", "--env", "staging", "--repo", REPO])).code, 2);
});
