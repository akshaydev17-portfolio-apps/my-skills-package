// Small pieces the pre-prod commands share: derived names, the environment-scoped id writer,
// config discovery, credentials, the keychain write, action inputs and the whole-host verify.

import { test } from "node:test";
import assert from "node:assert/strict";
import { argvFromInputs, inputVariable } from "../skills/portfolio-app/scripts/lib/action-inputs.mjs";
import { databasesOf, loadWorkerConfigs, workersOf } from "../skills/portfolio-app/scripts/lib/configs.mjs";
import { nameFor, parseEnvironment, preprodHost, twinName } from "../skills/portfolio-app/scripts/lib/env.mjs";
import { deployCredentials, keychainWrite } from "../skills/portfolio-app/scripts/lib/local.mjs";
import { hostProbeUrls } from "../skills/portfolio-app/scripts/lib/verify.mjs";
import { discoverWranglerFiles, parseJsonc, replacePlaceholder } from "../skills/portfolio-app/scripts/lib/wrangler-config.mjs";
import { OPTIONS, main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, DOMAIN, TEAM, config } from "./helpers.mjs";
import { PREPROD_HOST, cloneWith, fixtureText, preprodFetch, preprodRun, preprodWorld } from "./preprod-helpers.mjs";

test("every pre-prod name is the live name with one fixed change", () => {
  assert.equal(preprodHost("example.com"), "preprod.example.com");
  assert.equal(twinName("quiz-app"), "quiz-app-preprod");
  assert.equal(nameFor("quiz-app", "production"), "quiz-app");
  assert.equal(nameFor("quiz-app", "preprod"), "quiz-app-preprod");
  assert.equal(parseEnvironment(undefined), "production");
  assert.throws(() => parseEnvironment("staging"), /--env must be production or preprod, not "staging"/);
});

test("replacePlaceholder with an environment writes only that environment's id", () => {
  const text = `{
  // live
  "d1_databases": [{ "binding": "DB", "database_name": "demo", "database_id": "REPLACE_AFTER_d1_create" }],
  "env": { "preprod": { "d1_databases": [
    { "binding": "DB", "database_name": "demo-preprod", "database_id": "REPLACE_AFTER_d1_create" /* twin */ },
    { "binding": "ALIAS", "database_name": "demo-preprod", "database_id": "REPLACE_AFTER_d1_create" }
  ] } }
}`;
  const twin = parseJsonc(replacePlaceholder(text, "twin-id", "preprod"));
  assert.equal(twin.d1_databases[0].database_id, "REPLACE_AFTER_d1_create", "the live entry is not touched");
  assert.deepEqual(twin.env.preprod.d1_databases.map((e) => e.database_id), ["twin-id", "twin-id"]);
  assert.match(replacePlaceholder(text, "twin-id", "preprod"), /\/\* twin \*\//, "comments survive");
  const live = parseJsonc(replacePlaceholder(text, "live-id"));
  assert.equal(live.d1_databases[0].database_id, "live-id");
  assert.equal(live.env.preprod.d1_databases[0].database_id, "REPLACE_AFTER_d1_create", "without an environment, only the top level: as before");
});

test("config discovery takes every tracked Worker config, and a TOML one is reported, not skipped", () => {
  const run = () => ({ code: 0, stdout: "frontend/wrangler.jsonc\nbackend/wrangler.json\nshell/wrangler.toml\ndocs/wrangler.jsonc.md\nnotes/my-wrangler.jsonc\n", stderr: "" });
  assert.deepEqual(discoverWranglerFiles(run, "/clone"), ["backend/wrangler.json", "frontend/wrangler.jsonc", "shell/wrangler.toml"]);
  const dir = cloneWith({ "frontend/wrangler.jsonc": fixtureText("t2.wrangler.jsonc"), "shell/wrangler.toml": "name = 'x'\n" });
  const loaded = loadWorkerConfigs(() => ({ code: 0, stdout: "frontend/wrangler.jsonc\nshell/wrangler.toml\n", stderr: "" }), dir);
  assert.equal(loaded[0].config.name, "demo-frontend");
  assert.match(loaded[1].problem, /TOML/);
  assert.throws(() => loadWorkerConfigs(() => ({ code: 0, stdout: "", stderr: "" }), dir), /no wrangler\.jsonc found/);
  assert.match(loadWorkerConfigs(null, dir, ["../outside/wrangler.jsonc"])[0].problem, /.+/, "a path outside the clone is refused");
});

test("the Workers and databases of an environment are read from the config, not chosen", () => {
  const configs = [{ file: "wrangler.jsonc", path: "/x/wrangler.jsonc", config: parseJsonc(fixtureText("t2.wrangler.jsonc")) }];
  assert.deepEqual(workersOf(configs, "preprod").map((w) => w.worker), ["demo-frontend-preprod"]);
  assert.deepEqual(workersOf(configs, "production").map((w) => w.worker), ["demo-frontend"]);
  assert.deepEqual(databasesOf(configs[0].config, "preprod"), [{ name: "demo-preprod", id: "22222222-2222-2222-2222-222222222222", migrationsDir: "migrations", migrationsTable: "d1_migrations" }]);
  assert.equal(databasesOf(configs[0].config, "production")[0].name, "demo");
  assert.deepEqual(databasesOf({ name: "x" }, "preprod"), []);
});

test("deploy credentials come from the job's environment first, and only otherwise from the keychain and the config", () => {
  const world = preprodWorld();
  const proc = preprodRun(world.local);
  const fromEnv = deployCredentials({ run: proc.run, env: { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" } }, () => { throw new Error("config not needed"); });
  assert.deepEqual(fromEnv, { token: "t", accountId: "a" });
  assert.deepEqual(proc.calls, []);
  const local = deployCredentials({ run: proc.run, env: {} }, () => config);
  assert.deepEqual(local, { token: DEPLOY_TOKEN, accountId: ACCOUNT });
  assert.ok(proc.calls.every((c) => !c.args.includes("cloudflare-setup-token")), "never the setup token");
});

test("keychainWrite sends the value on stdin and refuses one it could not pass as a single word", () => {
  const calls = [];
  const run = (cmd, args, opts) => { calls.push({ cmd, args, input: opts.input }); return { code: 0, stdout: "", stderr: "" }; };
  keychainWrite(run, "preprod-checks-client-secret", "abc123.DEF/+=");
  assert.deepEqual(calls, [{ cmd: "security", args: ["-i"], input: "add-generic-password -U -s portfolio-app -a preprod-checks-client-secret -w abc123.DEF/+=\n" }]);
  for (const bad of ["two words", 'quo"te', "back\\slash", "new\nline", ""]) assert.throws(() => keychainWrite(run, "x", bad), /refusing to write keychain entry/);
  assert.equal(calls.length, 1);
  assert.throws(() => keychainWrite(() => ({ code: 1, stdout: "", stderr: "denied" }), "x", "v"), /could not write keychain entry .*denied/);
});

test("action inputs become flags: empty is absent, a repeatable option takes one value per line, a boolean must be true or false", () => {
  assert.equal(inputVariable("allow-cron"), "INPUT_ALLOW_CRON");
  const env = { INPUT_ENV: "preprod", INPUT_SHA: " abc ", INPUT_WRANGLER: "backend/wrangler.jsonc\n\n  frontend/wrangler.jsonc\n", INPUT_APPLY: "true", INPUT_PUBLIC: "false", INPUT_DOMAIN: "", INPUT_UNKNOWN: "x" };
  assert.deepEqual(argvFromInputs(env, OPTIONS), ["--wrangler=backend/wrangler.jsonc", "--wrangler=frontend/wrangler.jsonc", "--apply", "--env=preprod", "--sha=abc"]);
  assert.throws(() => argvFromInputs({ INPUT_APPLY: "yes" }, OPTIONS), /input apply must be true or false, not "yes"/);
  assert.deepEqual(argvFromInputs({ INPUT_PATH: "--apply" }, OPTIONS), ["--path=--apply"], "a value is always a value, never a flag of its own");
});

test("the action wrapper runs deploy-job commands only: never bootstrap or bootstrap-site", async () => {
  for (const command of ["bootstrap", "bootstrap-site", "action", undefined]) {
    const err = [];
    const code = await main(["action", command].filter(Boolean), { fetch: null, run: () => { throw new Error("nothing runs"); }, log: () => {}, error: (l) => err.push(l), env: { INPUT_ENV: "preprod", INPUT_APPLY: "true" } });
    assert.equal(code, 2, String(command));
    assert.match(err.join("\n"), /action needs one of: check-env, check-access, check-workers, migrate, seed, verify-deploy, status, release-gate, release-tag, rollback, flags-check, flags-record-check$/m);
  }
});

// --- verify --env preprod ---------------------------------------------------------------

async function verify(world, ...flags) {
  const http = preprodFetch(world.site);
  const out = [];
  const code = await main(["verify", "--env", "preprod", "--domain", DOMAIN, "--team", TEAM, ...flags], { fetch: http.fetch, run: preprodRun(world.local).run, log: (l) => out.push(l), error: (l) => out.push(l), env: {} });
  return { code, out: out.join("\n"), http };
}

test("verify --env preprod probes the whole hostname signed out, and an app's prefix when given one", async () => {
  assert.deepEqual(hostProbeUrls(PREPROD_HOST), [`https://${PREPROD_HOST}/`, `https://${PREPROD_HOST}/portfolio-app-verify`, `https://${PREPROD_HOST}/api/portfolio-app-verify`]);
  const guarded = await verify(preprodWorld());
  assert.equal(guarded.code, 0, guarded.out);
  assert.match(guarded.out, /preprod\.example\.com is behind Cloudflare Access/);
  assert.ok(guarded.http.calls.every((c) => new URL(c.url).hostname === PREPROD_HOST && c.method === "GET"), "only the pre-prod host, never the API, never the live host");

  const open = await verify(preprodWorld({ siteReady: false }));
  assert.equal(open.code, 1);
  assert.match(open.out, /is NOT behind Cloudflare Access — refusing/);

  const prefixed = await verify(preprodWorld(), "--path", "/quiz");
  assert.equal(prefixed.code, 0, prefixed.out);
  assert.ok(prefixed.http.calls.every((c) => new URL(c.url).pathname.startsWith("/quiz")));
  const two = await verify(preprodWorld(), "--path", "/quiz", "--path", "/graph");
  assert.equal(two.code, 2);
  assert.match(two.out, /verify --env preprod takes one --path, not 2 \(\/quiz, \/graph\)/);
  assert.deepEqual(two.http.calls, []);
  assert.equal((await verify(preprodWorld(), "--public-path", "/quiz/view")).code, 2, "nothing on pre-prod is public");
});
