// Separate pre-prod tokens: which token bootstrap puts into which GitHub environment, and
// check-env's demand that preprod-data takes jobs from main only. All against the stubs:
// no token here was made by Cloudflare and no secret was set on a real repo.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { DATA_TOKEN, PREPROD_TOKEN, cloneWith, fixtureText, isWrite, preprodFetch, preprodRun, preprodWorld } from "./preprod-helpers.mjs";

const REPO = "owner/demo";
const APP_KEY = "cloudflare-preprod-token-demo";
const DATA_KEY = "cloudflare-preprod-data-token";
const contacts = JSON.stringify({ demo: [] });
const files = () => ({ "wrangler.jsonc": fixtureText("t2.wrangler.jsonc"), "preprod/contact-columns.json": contacts });
const noDatabase = () => ({ "wrangler.jsonc": JSON.stringify({ name: "demo", env: { preprod: {} } }) });

function world() {
  const w = preprodWorld();
  w.local.tracked = ["wrangler.jsonc"];
  w.site.d1.push({ uuid: "11111111-1111-1111-1111-111111111111", name: "demo" }, { uuid: "22222222-2222-2222-2222-222222222222", name: "demo-preprod" });
  w.site.r2.push({ name: "demo-docs" });
  return w;
}

async function cli(w, argv) {
  const http = preprodFetch(w.site);
  const proc = preprodRun(w.local);
  const out = [];
  const code = await main(argv, { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {}, randomBytes: (n) => Buffer.alloc(n, 7), sleep: async () => {} });
  const text = out.join("\n");
  for (const value of [SETUP_TOKEN, DEPLOY_TOKEN, PREPROD_TOKEN, DATA_TOKEN, ACCOUNT]) assert.ok(!text.includes(value), "no credential or account id is printed");
  return { code, out: text, http, proc };
}

function bootstrap(w, clone, ...flags) {
  const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
  writeFileSync(path, JSON.stringify(config));
  return cli(w, ["bootstrap", "--env", "preprod", "--repo", REPO, "--clone", clone, "--config", path, ...flags]);
}

const secretsSet = (r) => r.proc.calls.filter((c) => c.cmd === "gh" && c.args[0] === "secret" && c.args[1] === "set");
const environments = (w) => w.local.github.environments;

test("the app's own token replaces what preprod holds, then leaves the keychain; a later run sets nothing over it", async () => {
  const w = world();
  environments(w).preprod = { secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"], variables: {}, values: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN } };
  const clone = cloneWith(files());
  const plan = await bootstrap(w, clone);
  assert.match(plan.out, /\+ set secret CLOUDFLARE_API_TOKEN from keychain portfolio-app\/cloudflare-preprod-token-demo \(this app's pre-prod deploy token\), replacing the one that is set, then delete that keychain entry/);
  assert.equal(w.local.keychain[APP_KEY], PREPROD_TOKEN, "a plan deletes nothing");

  const applied = await bootstrap(w, clone, "--apply");
  assert.equal(applied.code, 0, applied.out);
  assert.equal(environments(w).preprod.values.CLOUDFLARE_API_TOKEN, PREPROD_TOKEN);
  assert.ok(!(APP_KEY in w.local.keychain));
  assert.equal(w.local.keychain[DATA_KEY], DATA_TOKEN, "the shared data token stays for the next app");

  const again = await bootstrap(w, clone, "--apply");
  assert.match(again.out, /✓ secret CLOUDFLARE_API_TOKEN is set and is left as it is \(keychain portfolio-app\/cloudflare-preprod-token-demo holds no new token/);
  assert.equal(environments(w).preprod.values.CLOUDFLARE_API_TOKEN, PREPROD_TOKEN);
});

test("a data token in the keychain replaces what preprod-data holds and stays there; with no entry the secret is left", async () => {
  const w = world();
  const clone = cloneWith(files());
  await bootstrap(w, clone, "--apply");
  assert.equal(environments(w)["preprod-data"].values.CLOUDFLARE_API_TOKEN, DATA_TOKEN);

  w.local.keychain[DATA_KEY] = "a-newer-data-token";
  const plan = await bootstrap(w, clone);
  assert.match(plan.out, /\+ set secret CLOUDFLARE_API_TOKEN in preprod-data from keychain portfolio-app\/cloudflare-preprod-data-token \(the data token\), replacing the one that is set; the keychain entry is kept/);
  assert.equal(environments(w)["preprod-data"].values.CLOUDFLARE_API_TOKEN, DATA_TOKEN, "a plan sets nothing");
  const renewed = await bootstrap(w, clone, "--apply");
  assert.equal(renewed.code, 0, renewed.out);
  assert.equal(environments(w)["preprod-data"].values.CLOUDFLARE_API_TOKEN, "a-newer-data-token");
  assert.equal(w.local.keychain[DATA_KEY], "a-newer-data-token");
  assert.ok(!(renewed.out + plan.out).includes("a-newer-data-token"), "the token is not printed");

  delete w.local.keychain[DATA_KEY];
  const without = await bootstrap(w, clone, "--apply");
  assert.match(without.out, /✓ secret CLOUDFLARE_API_TOKEN is set in preprod-data and is left as it is/);
  assert.deepEqual(secretsSet(without).filter((c) => c.args[2] === "CLOUDFLARE_API_TOKEN"), []);
});

test("with no pre-prod token yet the live one is not put in its place, and the rest of the bootstrap still runs", async () => {
  const w = world();
  delete w.local.keychain[APP_KEY];
  delete w.local.keychain[DATA_KEY];
  const r = await bootstrap(w, cloneWith(files()), "--apply");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /! preprod gets no CLOUDFLARE_API_TOKEN: .*security add-generic-password -U -s portfolio-app -a cloudflare-preprod-token-demo -w/);
  assert.match(r.out, /! preprod-data gets no CLOUDFLARE_API_TOKEN/);
  assert.deepEqual(environments(w).preprod.secrets, ["CLOUDFLARE_ACCOUNT_ID"]);
  assert.deepEqual(environments(w)["preprod-data"].secrets, ["CLOUDFLARE_ACCOUNT_ID"]);
  assert.match(r.out, /\+ environment "preprod-data" now accepts jobs from main only/);
  assert.ok(r.out.includes('create Worker "demo-frontend-preprod"'), "the Worker the token will name is still made");
});

test("a keychain entry holding the live, setup or other pre-prod token is a conflict and nothing is written", async () => {
  for (const [account, value, what] of [
    [APP_KEY, DEPLOY_TOKEN, "the live deploy token"],
    [APP_KEY, SETUP_TOKEN, "the setup token"],
    [APP_KEY, DATA_TOKEN, "the data token"],
    [DATA_KEY, DEPLOY_TOKEN, "the live deploy token"],
  ]) {
    const w = world();
    w.local.keychain[account] = value;
    const r = await bootstrap(w, cloneWith(files()), "--apply");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, new RegExp(`✗ keychain portfolio-app/${account} holds ${what}`));
    assert.deepEqual(r.proc.calls.filter(isWrite.process), []);
    assert.deepEqual(r.http.calls.filter(isWrite.http), []);
  }
});

test("an app with no database gets no preprod-data environment, and check-env asks for none", async () => {
  const w = world();
  const clone = cloneWith(noDatabase());
  const r = await bootstrap(w, clone, "--apply");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(Object.keys(environments(w)), ["preprod"]);
  assert.doesNotMatch(r.out, /preprod-data/);
  const checked = await cli(w, ["check-env", "--domain", "example.com", "--clone", clone, "--repo", REPO]);
  assert.doesNotMatch(checked.out, /preprod-data/);
});

test("check-env --repo refuses an app with a database while preprod-data is missing or open to any branch", async () => {
  const w = world();
  const clone = cloneWith(files());
  const only = () => ({ secrets: [], variables: {}, values: {}, branchPolicy: { protected_branches: false, custom_branch_policies: true }, branches: [{ id: 1, name: "main", type: "branch" }] });
  Object.assign(environments(w), { preprod: only(), production: only() });
  const check = () => cli(w, ["check-env", "--domain", "example.com", "--clone", clone, "--repo", REPO]);

  const missing = await check();
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.out, /✗ GitHub environment "preprod-data" does not exist/);

  environments(w)["preprod-data"] = { secrets: [], variables: {}, values: {} };
  assert.match((await check()).out, /✗ GitHub environment "preprod-data" accepts jobs from any branch/);

  environments(w)["preprod-data"] = only();
  assert.match((await check()).out, /✓ GitHub environment "preprod-data" accepts jobs from main only/);
});
