// check-env's rules, each against a config written out in full. The two fixtures are the
// design's: T1 must be refused, T2 must pass. These tests show what the check says about
// a config file; they do not show that a deploy of a passing config is safe on the real
// account — the first deploy of a pre-prod Worker shows that.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEYS, checkEnv, checkWorkerConfig, holdsLiveHost, parseRoute } from "../skills/portfolio-app/scripts/lib/check-env.mjs";
import { parseJsonc } from "../skills/portfolio-app/scripts/lib/wrangler-config.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const T1 = () => parseJsonc(fixture("t1.wrangler.jsonc"));
const T2 = () => parseJsonc(fixture("t2.wrangler.jsonc"));
const resolved = JSON.parse(fixture("wrangler-resolved.json")).resolved;
const DOMAIN = "example.com";
const rules = (result) => [...new Set(result.refusals.map((r) => r.rule))].sort();
const check = (config, opts = {}) => checkWorkerConfig(config, { domain: DOMAIN, ...opts });
/** T2 with one change made to its pre-prod environment. */
const t2With = (change) => {
  const config = T2();
  change(config.env.preprod, config);
  return config;
};

test("fixture T2 passes", () => {
  const result = check(T2());
  assert.deepEqual(result.refusals, []);
  assert.equal(result.twin, "demo-frontend-preprod");
});

test("fixture T1 is refused on C2, C3, C4 and C5, and on nothing else", () => {
  const result = check(T1());
  assert.deepEqual(rules(result), ["C2", "C3", "C4", "C5"]);
  const text = result.refusals.map((r) => r.message).join("\n");
  assert.match(text, /inherits the LIVE ones \(example\.com\/demo\*\)/);
  assert.match(text, /inherits the LIVE cron \(\* \* \* \* \*\)/);
  for (const kind of ["services", "d1_databases", "r2_buckets", "send_email", "vars"]) assert.match(text, new RegExp(`env\\.preprod\\.${kind} does not restate`));
});

test("what T1 is refused for is what wrangler's own reader resolved it to", () => {
  // The saved reading: the environment kept the live routes and cron and lost every binding.
  const live = T1();
  assert.deepEqual(resolved.t1.routes, live.routes);
  assert.deepEqual(resolved.t1.triggers, live.triggers);
  assert.equal(resolved.t1.workers_dev, live.workers_dev);
  for (const kind of ["services", "d1_databases", "r2_buckets", "send_email"]) assert.deepEqual(resolved.t1[kind], []);
  assert.deepEqual(resolved.t1.vars, {});
  // And for T2 the resolved values are the stated ones, which is why reading the file is enough.
  const stated = T2().env.preprod;
  for (const key of ["routes", "triggers", "workers_dev", "preview_urls", "services", "d1_databases", "r2_buckets", "vars"]) {
    assert.deepEqual(resolved.t2[key], stated[key], key);
  }
  assert.equal(resolved.t2.name, check(T2()).twin);
});

test("workers_dev left on is refused, stated or inherited", () => {
  assert.deepEqual(rules(check(t2With((env) => { env.workers_dev = true; }))), ["C3"]);
  const inherited = t2With((env, config) => { delete env.workers_dev; config.workers_dev = true; });
  const result = check(inherited);
  assert.deepEqual(rules(result), ["C3"]);
  assert.match(result.refusals[0].message, /inherits the live value true/);
  assert.deepEqual(rules(check(t2With((env) => { delete env.preview_urls; }))), ["C3"]);
  assert.deepEqual(rules(check(t2With((env) => { env.preview_urls = true; }))), ["C3"]);
});

test("C1: no env.preprod at all", () => {
  const config = T2();
  delete config.env;
  assert.deepEqual(rules(check(config)), ["C1"]);
});

test("C2: a pre-prod route must be on the pre-prod host, with a path the Worker has in prod", () => {
  const route = (pattern, extra = {}) => t2With((env) => { env.routes = [{ pattern, zone_name: DOMAIN, ...extra }]; });
  assert.deepEqual(rules(check(route("example.com/demo*"))), ["C2"], "the live host");
  assert.deepEqual(rules(check(route("preprod.example.com/other*"))), ["C2"], "a path prod does not have");
  assert.deepEqual(rules(check(route("other.example.com/demo*"))), ["C2"], "another host");
  assert.deepEqual(rules(check(route("preprod.example.com", { custom_domain: true }))), ["C2"], "a Custom Domain on an app's Worker");
  assert.deepEqual(rules(check(t2With((env) => { env.routes = []; }))), ["C2"], "a live path with no twin");
  assert.deepEqual(rules(check(t2With((env) => { env.routes[0].zone_name = "other.com"; }))), ["C2"], "another zone");
  assert.deepEqual(rules(check(t2With((env) => { env.routes = ["preprod.example.com/demo*"]; }))), [], "a route written as a string");
});

test("C2: a Worker whose live routes are outside its config is checked against the paths passed in", () => {
  const config = t2With((env, top) => {
    delete top.routes;
    env.routes = [{ pattern: "preprod.example.com/elections*", zone_name: DOMAIN }, { pattern: "preprod.example.com/work/election-atlas*", zone_name: DOMAIN }];
  });
  assert.deepEqual(rules(check(config, { livePaths: ["/elections*", "/work/election-atlas*"] })), []);
  assert.deepEqual(rules(check(config, { livePaths: ["/elections*"] })), ["C2"]);
  assert.deepEqual(rules(check(config)), ["C2"], "without the paths every pre-prod route is unknown");
});

test("C2: only the shell may hold the pre-prod hostname as a Custom Domain", () => {
  const shell = {
    name: "site-shell",
    routes: [{ pattern: "example.com/_site/*", zone_name: DOMAIN }, { pattern: "example.com/", zone_name: DOMAIN }],
    workers_dev: true,
    vars: { ASSET_BASE: "/_site/", HOME_ORIGIN: "https://example.com" },
    env: { preprod: {
      workers_dev: false, preview_urls: false, triggers: { crons: [] },
      routes: [{ pattern: "preprod.example.com", custom_domain: true }],
      vars: { ASSET_BASE: "/_site/", HOME_ORIGIN: "https://example.com" },
    } },
  };
  assert.deepEqual(check(shell).refusals, [], "HOME_ORIGIN is the one var allowed to name the live host");
  shell.env.preprod.routes = [{ pattern: "example.com", custom_domain: true }];
  assert.deepEqual(rules(check(shell)), ["C2"], "not the live hostname");
});

test("C4: a cron runs in pre-prod only if it is a live cron and the app has said so", () => {
  const on = t2With((env) => { env.triggers = { crons: ["* * * * *"] }; });
  assert.deepEqual(rules(check(on)), ["C4"]);
  assert.deepEqual(rules(check(on, { allowCrons: ["* * * * *"] })), []);
  const other = t2With((env) => { env.triggers = { crons: ["0 3 * * *"] }; });
  assert.deepEqual(rules(check(other, { allowCrons: ["0 3 * * *"] })), ["C4"], "not one of prod's");
  assert.deepEqual(rules(check(t2With((env) => { delete env.triggers; }))), ["C4"]);
});

test("C5: a pre-prod binding must be the derived twin, never the live resource", () => {
  const d1 = (change) => t2With((env) => change(env.d1_databases[0]));
  assert.deepEqual(rules(check(d1((e) => { e.database_id = "11111111-1111-1111-1111-111111111111"; }))), ["C5"], "the live id");
  assert.deepEqual(rules(check(d1((e) => { e.database_name = "demo"; }))), ["C5"], "the live name");
  assert.deepEqual(rules(check(d1((e) => { e.database_name = "demo-staging-preprod"; }))), ["C5"], "a name that only ends the right way");
  assert.deepEqual(rules(check(d1((e) => { e.database_id = "REPLACE_AFTER_d1_create"; }))), ["C5"], "a placeholder");
  assert.deepEqual(rules(check(d1((e) => { e.migrations_dir = "other"; }))), ["C5"], "other migrations");
  assert.deepEqual(rules(check(t2With((env) => { env.r2_buckets[0].bucket_name = "demo-docs"; }))), ["C5"], "the live bucket");
  assert.deepEqual(rules(check(t2With((env) => { env.services[0].service = "site-shell"; }))), ["C5"], "the live service");
  assert.deepEqual(rules(check(t2With((env) => { env.r2_buckets.push({ binding: "MORE", bucket_name: "more-preprod" }); }))), ["C5"], "a binding prod does not have");
  assert.deepEqual(rules(check(t2With((env) => { delete env.vars; }))), ["C5"], "vars not restated");
});

test("C5: two bindings to one database, as quiz-app has, are both restated", () => {
  const config = t2With((env, top) => {
    top.d1_databases.push({ ...top.d1_databases[0], binding: "ALIAS" });
    env.d1_databases.push({ ...env.d1_databases[0], binding: "ALIAS" });
  });
  assert.deepEqual(check(config).refusals, []);
  config.env.preprod.d1_databases.pop();
  assert.deepEqual(rules(check(config)), ["C5"]);
});

test("C6: no pre-prod var points back at the live host", () => {
  assert.deepEqual(rules(check(t2With((env) => { env.vars.FLAG = "https://example.com/quiz"; }))), ["C6"]);
  assert.deepEqual(rules(check(t2With((env) => { env.vars.FLAG = "https://preprod.example.com/quiz"; }))), []);
  assert.deepEqual(rules(check(t2With((env) => { env.vars.FLAG = { links: ["https://example.com"] }; }))), ["C6"], "inside a JSON var");
  assert.equal(holdsLiveHost("https://preprod.example.com and https://example.com", DOMAIN), true);
  assert.equal(holdsLiveHost("team.cloudflareaccess.com", DOMAIN), false);
});

test("C7: pre-prod email is limited to named addresses, and to the allowed list when one is given", () => {
  const withEmail = (entry) => t2With((env, top) => {
    top.send_email = [{ name: "EMAIL", allowed_sender_addresses: ["alerts@example.com"] }];
    env.send_email = [{ name: "EMAIL", ...entry }];
  });
  assert.deepEqual(rules(check(withEmail({ allowed_sender_addresses: ["alerts@example.com"] }))), ["C7"], "senders are not destinations");
  const pinned = withEmail({ allowed_destination_addresses: ["owner@example.org"] });
  const unlisted = check(pinned);
  assert.deepEqual(unlisted.refusals, []);
  assert.match(unlisted.notes[0], /no allowed list was given/);
  assert.deepEqual(check(pinned, { allowedDestinations: ["Owner@example.org"] }).refusals, []);
  const other = check(pinned, { allowedDestinations: ["someone@example.org"] });
  assert.deepEqual(rules(other), ["C7"]);
  assert.doesNotMatch(other.refusals[0].message, /owner@example\.org/, "the address itself is not printed");
});

test("C8: the live config may not name a pre-prod resource", () => {
  const config = t2With((env, top) => { top.services[0].service = "site-shell-preprod"; });
  assert.ok(rules(check(config)).includes("C8"));
});

test("name: an environment may not rename its Worker", () => {
  assert.deepEqual(rules(check(t2With((env) => { env.name = "demo-frontend"; }))), ["name"]);
  assert.deepEqual(rules(check(t2With((env) => { env.name = "demo-frontend-preprod"; }))), []);
});

test("keys: a key without a rule is refused, at the top level and in the environment", () => {
  assert.deepEqual(rules(check(t2With((env, top) => { top.queues = { producers: [{ binding: "Q", queue: "x" }] }; }))), ["keys"]);
  assert.deepEqual(rules(check(t2With((env) => { env.queues = { producers: [] }; }))), ["keys"]);
  assert.deepEqual(rules(check(t2With((env, top) => { top.addresses = ["a@example.com"]; }))), ["keys"], "top level only, and it would follow a pre-prod deploy");
  assert.deepEqual(rules(check(t2With((env) => { env.route = "preprod.example.com/demo*"; }))), ["C2", "keys"]);
});

test("the key lists cover wrangler's schema: every key is harmless, has a rule, or is refused by name here", () => {
  const { versions } = JSON.parse(fixture("wrangler-config-keys.json"));
  const ruled = new Set([...KEYS.harmless, ...KEYS.inherited, ...KEYS.bindings, ...KEYS.values, "env"]);
  // Keys the check refuses outright. A key that is in neither list would be refused too;
  // this list exists so that a refusal is a decision, and a new wrangler key shows up here.
  const refused = new Set([
    "route", "durable_objects", "migrations", "exports", "first_party_worker", "logfwdr", "k2",
    "pages_build_output_dir", "site", "wasm_modules", "text_blobs", "data_blobs", "addresses",
    "secrets", "workflows", "cloudchamber", "containers", "queues", "connect", "vectorize",
    "ai_search_namespaces", "ai_search", "agent_memory", "hyperdrive", "analytics_engine_datasets", "browser",
    "analytics", "ai", "images", "media", "otlp", "stream", "unsafe", "mtls_certificates", "tail_consumers",
    "streaming_tail_consumers", "dispatch_namespaces", "pipelines", "secrets_store_secrets", "artifacts",
    "unsafe_hello_world", "flagship", "realtimekit", "ratelimits", "worker_loaders", "vpc_services", "vpc_networks",
    "oidc_tokens", "federated_credentials",
  ]);
  for (const [version, keys] of Object.entries(versions)) {
    for (const key of [...keys.topOnly, ...keys.inheritable, ...keys.nonInheritable]) {
      assert.ok(ruled.has(key) !== refused.has(key), `wrangler ${version} key "${key}" must be in exactly one of: the check's lists, this test's refused list`);
    }
    // The keys the check trusts to be copied into an environment are copied; the ones it
    // requires restated are not.
    for (const key of KEYS.inherited) assert.ok(keys.inheritable.includes(key), `${key} is inherited in wrangler ${version}`);
    for (const key of [...KEYS.bindings, ...KEYS.values]) assert.ok(keys.nonInheritable.includes(key), `${key} is not inherited in wrangler ${version}`);
  }
});

test("parseRoute splits host and path, with or without a scheme", () => {
  assert.deepEqual(parseRoute({ pattern: "https://example.com/a*", zone_name: "example.com" }), { pattern: "https://example.com/a*", host: "example.com", path: "/a*", customDomain: false, zoneName: "example.com" });
  assert.equal(parseRoute("example.com").path, "");
  assert.ok(parseRoute({}).problem);
});

test("--path with configs that all state their routes is refused, not ignored", () => {
  const { ok, results } = checkEnv([{ file: "wrangler.jsonc", config: T2() }], { domain: DOMAIN, livePaths: ["/elections*"] });
  assert.equal(ok, false);
  assert.match(results.at(-1).refusals[0].message, /every config states its live routes itself/);
});

test("C5: a pre-prod database id that is live in another config of the run is refused", () => {
  const other = { name: "demo-backend", d1_databases: [{ binding: "DB", database_name: "other", database_id: "33333333-3333-3333-3333-333333333333" }] };
  const config = t2With((env) => { env.d1_databases[0].database_id = other.d1_databases[0].database_id; });
  const alone = checkEnv([{ file: "a.jsonc", config }], { domain: DOMAIN });
  assert.equal(alone.ok, true, "nothing in this config alone says whose id it is");
  const { results } = checkEnv([{ file: "a.jsonc", config }, { file: "b.jsonc", config: other }], { domain: DOMAIN });
  assert.deepEqual(rules(results[0]), ["C5"]);
  assert.match(results[0].refusals[0].message, /has the LIVE database_id 33333333-/);
});

// --- CLI ---------------------------------------------------------------------------

/** A checkout of the files given and, unless one of them is the declaration itself, the declaration of an app that stores no address. */
function clone(given) {
  const dir = mkdtempSync(join(tmpdir(), "portfolio-app-check-env-"));
  const files = { "preprod/contact-columns.json": '{ "demo": [] }', ...given };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

async function cli(argv, { tracked = [] } = {}) {
  const out = [];
  const err = [];
  const run = (cmd, args) => (cmd === "git" && args.includes("ls-files") ? { code: 0, stdout: `${tracked.join("\n")}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "fatal: not a git repository" });
  const code = await main(argv, { fetch: async () => { throw new Error("check-env makes no request"); }, run, log: (l) => out.push(l), error: (l) => err.push(l), env: {} });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("cli check-env passes T2 and refuses T1, finding the configs itself", async () => {
  const good = clone({ "frontend/wrangler.jsonc": fixture("t2.wrangler.jsonc") });
  const passed = await cli(["check-env", "--domain", DOMAIN, "--clone", good], { tracked: ["frontend/wrangler.jsonc", "README.md"] });
  assert.equal(passed.code, 0, passed.out + passed.err);
  assert.match(passed.out, /✓ frontend\/wrangler\.jsonc: demo-frontend-preprod shares nothing with demo-frontend/);

  const bad = clone({ "frontend/wrangler.jsonc": fixture("t2.wrangler.jsonc"), "backend/wrangler.jsonc": fixture("t1.wrangler.jsonc") });
  const refused = await cli(["check-env", "--domain", DOMAIN, "--clone", bad], { tracked: ["backend/wrangler.jsonc", "frontend/wrangler.jsonc"] });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /✗ backend\/wrangler\.jsonc \[C2\]/);
  assert.match(refused.out, /refusing: a pre-prod deploy of this repo could touch a live resource/);
});

test("cli check-env refuses a TOML config by name, and a repo with no config at all", async () => {
  const dir = clone({ "wrangler.toml": "name = 'x'\n" });
  const toml = await cli(["check-env", "--domain", DOMAIN, "--clone", dir], { tracked: ["wrangler.toml"] });
  assert.equal(toml.code, 1);
  assert.match(toml.out, /wrangler\.toml is TOML/);
  const none = await cli(["check-env", "--domain", DOMAIN, "--clone", dir], { tracked: [] });
  assert.equal(none.code, 2);
});

test("cli check-env as an action reads its flags from INPUT_ variables", async () => {
  const dir = clone({ "backend/wrangler.jsonc": fixture("t2.wrangler.jsonc").replace('"crons": []', '"crons": ["* * * * *"]') });
  const out = [];
  const env = { INPUT_DOMAIN: DOMAIN, INPUT_CLONE: dir, INPUT_WRANGLER: "backend/wrangler.jsonc\n", INPUT_ALLOW_CRON: "* * * * *", INPUT_APPLY: "false", INPUT_PATH: "" };
  const code = await main(["action", "check-env"], { fetch: null, run: () => ({ code: 1, stdout: "", stderr: "" }), log: (l) => out.push(l), error: (l) => out.push(l), env });
  assert.equal(code, 0, out.join("\n"));
});
