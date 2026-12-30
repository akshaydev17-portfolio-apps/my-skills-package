// What an app is given before its first switch: the two stores (bootstrap), the config rule
// for their binding (check-env), and the branch restriction of the two GitHub environments.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkEnv, checkWorkerConfig } from "../skills/portfolio-app/scripts/lib/check-env.mjs";
import { planBranchRestriction, restrictedEnvironments } from "../skills/portfolio-app/scripts/lib/branch-policy.mjs";
import { parseJsonc } from "../skills/portfolio-app/scripts/lib/wrangler-config.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, WRANGLER_WITH_PLACEHOLDER } from "./helpers.mjs";
import { cloneWith, preprodRun, preprodWorld } from "./preprod-helpers.mjs";
import { DECLARED, LIVE_STORE, PREPROD_STORE, REPO, cli, flagsJson, flagsWorld, isWrite, wranglerText, writeConfig } from "./flags-helpers.mjs";

const PLACEHOLDERS = wranglerText({ live: "REPLACE_AFTER_kv_create", preprod: "REPLACE_AFTER_kv_create_preprod" });
const bootstrap = (world, clone, ...flags) => cli(main, world, ["bootstrap", "--flags-only", "--repo", REPO, "--clone", clone, "--config", writeConfig(), ...flags]);
const processWrites = (r) => r.proc.calls.filter((c) => (c.cmd === "gh" && c.args.includes("-X")) || (c.cmd === "security" && c.args[0] === "-i"));
const noSecrets = (out) => {
  for (const secret of [SETUP_TOKEN, DEPLOY_TOKEN, ACCOUNT]) assert.ok(!out.includes(secret));
};

// --- the stores ---------------------------------------------------------------------------------

test("bootstrap --flags-only plans the store of each environment by its derived name, and writes nothing", async () => {
  const clone = cloneWith({ "wrangler.jsonc": PLACEHOLDERS, "flags.json": flagsJson(DECLARED) });
  for (const [flags, name, placeholder] of [[[], "demo-flags", "REPLACE_AFTER_kv_create"], [["--env", "preprod"], "demo-flags-preprod", "REPLACE_AFTER_kv_create_preprod"]]) {
    const world = flagsWorld({ stores: false });
    const r = await bootstrap(world, clone, ...flags);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /plan only; nothing changes without --apply/);
    assert.ok(r.out.includes(`+ create key-value store "${name}"`), r.out);
    assert.ok(r.out.includes(`+ write the store's id over ${placeholder} in wrangler.jsonc`), r.out);
    assert.match(r.out, /✓ the deploy token may read key-value stores \(whether it may also write is known only at the first flip; it needs "Workers KV Storage: Edit"\)/);
    assert.match(r.out, /2 change\(s\) planned/);
    assert.deepEqual(r.http.calls.filter(isWrite), []);
    assert.deepEqual(processWrites(r), []);
    assert.deepEqual(world.site.kv.stores, []);
    assert.equal(readFileSync(join(clone, "wrangler.jsonc"), "utf8"), PLACEHOLDERS);
    assert.ok(r.http.calls.every((c) => /\/storage\/kv\/namespaces|\/workers\/scripts\/site-settings-backup\/settings$/.test(c.url)), "it reads the key-value stores and whether the backup Worker binds them, and nothing else of the account");
    noSecrets(r.out);
  }
});

test("the plan says plainly which token lacks the key-value permission", async () => {
  const clone = cloneWith({ "wrangler.jsonc": PLACEHOLDERS, "flags.json": flagsJson(DECLARED) });
  const noSetup = flagsWorld({ stores: false });
  noSetup.site.kvDeny = { setup: true };
  const blocked = await bootstrap(noSetup, clone, "--apply");
  assert.equal(blocked.code, 2, blocked.out);
  assert.match(blocked.out, /✗ the setup token \(keychain account cloudflare-setup-token\) may not read or create key-value stores — add "Workers KV Storage: Edit" to it; "demo-flags" cannot be looked for or created until then/);
  assert.match(blocked.out, /✓ the deploy token may read key-value stores/, "the other token is still asked, so both answers come at once");
  assert.match(blocked.out, /1 conflict\(s\) in the switch store step/);

  const neither = flagsWorld({ stores: false });
  neither.site.kvDeny = { setup: true, deploy: "all" };
  const both = await bootstrap(neither, clone);
  assert.equal(both.code, 2);
  assert.match(both.out, /✗ the setup token[^\n]+\n\s+! the deploy token/);
  assert.deepEqual(blocked.http.calls.filter(isWrite), [], "--apply with a conflict changes nothing");

  const noDeploy = flagsWorld({ stores: false });
  noDeploy.site.kvDeny = { deploy: "all" };
  const warned = await bootstrap(noDeploy, clone);
  assert.equal(warned.code, 0, warned.out);
  assert.match(warned.out, /! the deploy token \(keychain account cloudflare-deploy-token, and the CLOUDFLARE_API_TOKEN secret of the GitHub environment production\) may not read key-value stores — add "Workers KV Storage: Edit" to it/);
  noSecrets(blocked.out + warned.out);
});

test("apply creates each store once and writes its id over that environment's placeholder only", async () => {
  const clone = cloneWith({ "wrangler.jsonc": PLACEHOLDERS, "flags.json": flagsJson(DECLARED) });
  const world = flagsWorld({ stores: false });
  const live = await bootstrap(world, clone, "--apply");
  assert.equal(live.code, 0, live.out);
  assert.deepEqual(world.site.kv.stores.map((s) => s.title), ["demo-flags"]);
  assert.ok(live.http.calls.filter(isWrite).every((c) => c.token === "setup"), "the setup token creates the store");
  let config = parseJsonc(readFileSync(join(clone, "wrangler.jsonc"), "utf8"));
  assert.equal(config.kv_namespaces[0].id, world.site.kv.stores[0].id);
  assert.equal(config.env.preprod.kv_namespaces[0].id, "REPLACE_AFTER_kv_create_preprod", "the pre-prod placeholder is left for the pre-prod run");

  const pre = await bootstrap(world, clone, "--env", "preprod", "--apply");
  assert.equal(pre.code, 0, pre.out);
  assert.deepEqual(world.site.kv.stores.map((s) => s.title), ["demo-flags", "demo-flags-preprod"]);
  config = parseJsonc(readFileSync(join(clone, "wrangler.jsonc"), "utf8"));
  assert.equal(config.env.preprod.kv_namespaces[0].id, world.site.kv.stores[1].id);
  assert.notEqual(config.env.preprod.kv_namespaces[0].id, config.kv_namespaces[0].id);
  assert.equal(checkEnv([{ file: "wrangler.jsonc", config }], { domain: "example.com" }).ok, true, "what bootstrap wrote passes check-env");

  const again = await bootstrap(world, clone, "--apply");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /nothing to create — the switch store is set up/);
  assert.deepEqual(again.http.calls.filter(isWrite), [], "a second run creates nothing");
});

test("a config with no binding is told the line to add; one bound to another store is a conflict", async () => {
  const unbound = cloneWith({ "wrangler.jsonc": wranglerText({ live: null, preprod: null }) });
  const world = flagsWorld();
  const r = await bootstrap(world, unbound, "--env", "preprod");
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`· wrangler.jsonc does not bind FLAGS in env.preprod; when its Worker reads switches, add there: "kv_namespaces": [{ "binding": "FLAGS", "id": "${PREPROD_STORE}" }]`), r.out);
  const crossed = cloneWith({ "wrangler.jsonc": wranglerText({ preprod: LIVE_STORE }) });
  const refused = await bootstrap(flagsWorld(), crossed, "--env", "preprod");
  assert.equal(refused.code, 2);
  assert.match(refused.out, /✗ wrangler\.jsonc binds FLAGS in env\.preprod to "a{32}", which is not "demo-flags-preprod"/);
});

test("--flags-only takes no flag that shapes sign-in or names, and a full pre-prod bootstrap adds the store step only for a repo with a flags.json", async () => {
  const world = flagsWorld({ stores: false });
  const mixed = await bootstrap(world, cloneWith({ "wrangler.jsonc": PLACEHOLDERS }), "--path", "/demo");
  assert.equal(mixed.code, 2);
  assert.match(mixed.out, /--path does not go with --flags-only/);

  const full = (clone) => cli(main, flagsWorld({ stores: false }), ["bootstrap", "--env", "preprod", "--repo", REPO, "--clone", clone, "--config", writeConfig()]);
  const without = await full(cloneWith({ "wrangler.jsonc": wranglerText({ live: null, preprod: null }) }));
  assert.equal(without.code, 0, without.out);
  assert.doesNotMatch(without.out, /Switch store/);
  assert.ok(!without.http.calls.some((c) => /storage\/kv/.test(c.url)), "a repo with no switches asks nothing about key-value stores");
  const withFlags = await full(cloneWith({ "wrangler.jsonc": PLACEHOLDERS, "flags.json": flagsJson(DECLARED) }));
  assert.equal(withFlags.code, 0, withFlags.out);
  assert.match(withFlags.out, /Switch store \(preprod\)\n\s+\+ create key-value store "demo-flags-preprod"/);
});

// --- check-env: the binding ---------------------------------------------------------------------

const check = (text, opts = {}) => checkWorkerConfig(parseJsonc(text), { domain: "example.com", ...opts });
const c9 = (result) => result.refusals.filter((r) => r.rule === "C9").map((r) => r.message);

test("check-env passes a config that binds FLAGS to its own store in both places", () => {
  assert.deepEqual(check(wranglerText()).refusals, []);
  assert.deepEqual(check(wranglerText({ live: null, preprod: null })).refusals, [], "and one that binds no store at all");
});

test("check-env refuses the live store in pre-prod, a missing or placeholder id, a second key-value binding, and an unstated pre-prod binding", () => {
  assert.match(c9(check(wranglerText({ preprod: LIVE_STORE })))[0], /env\.preprod\.kv_namespaces "FLAGS" has the LIVE store's id a{32}: a switch turned on in pre-prod would be on in live/);
  assert.match(c9(check(wranglerText({ preprod: "REPLACE_AFTER_kv_create_preprod" })))[0], /has no store id \(32 hex characters\); bootstrap --env preprod --flags-only/);
  assert.match(c9(check(wranglerText({ live: "REPLACE_AFTER_kv_create" })))[0], /top-level kv_namespaces "FLAGS" has no store id/);
  // Another Worker of the same repo holds the live store: its id is as forbidden here.
  assert.match(c9(check(wranglerText({ live: "c".repeat(32) }), { liveStoreIds: [PREPROD_STORE] }))[0], /has the LIVE store's id b{32}/);

  const second = JSON.parse(wranglerText());
  second.kv_namespaces.push({ binding: "CACHE", id: "d".repeat(32) });
  second.env.preprod.kv_namespaces.push({ binding: "CACHE", id: "e".repeat(32) });
  assert.match(c9(check(JSON.stringify(second))).join("\n"), /top-level kv_namespaces binds "CACHE": the only key-value binding with a rule is FLAGS/);

  const unstated = JSON.parse(wranglerText());
  delete unstated.env.preprod.kv_namespaces;
  assert.match(check(JSON.stringify(unstated)).refusals.map((r) => r.message).join("\n"), /env\.preprod\.kv_namespaces does not restate "FLAGS": bindings are not inherited/);
  const onlyPreprod = JSON.parse(wranglerText({ live: null }));
  assert.match(check(JSON.stringify(onlyPreprod)).refusals.map((r) => r.message).join("\n"), /env\.preprod\.kv_namespaces has "FLAGS", which the live config does not/);

  const preview = JSON.parse(wranglerText());
  preview.kv_namespaces[0].preview_id = "f".repeat(32);
  assert.match(c9(check(JSON.stringify(preview)))[0], /states a "preview_id"/);
});

test("check-env refuses a repo whose Workers read different stores in one environment", () => {
  const a = { file: "a/wrangler.jsonc", config: JSON.parse(wranglerText()) };
  const b = { file: "b/wrangler.jsonc", config: { ...JSON.parse(wranglerText({ live: "c".repeat(32) })), name: "demo-api" } };
  const { ok, results } = checkEnv([a, b], { domain: "example.com" });
  assert.equal(ok, false);
  assert.match(results.at(-1).refusals[0].message, /the repo's configs bind FLAGS to 2 different live stores/);
});

// --- the branch restriction ---------------------------------------------------------------------

const restricted = () => ({ secrets: [], variables: {}, values: {}, branchPolicy: { protected_branches: false, custom_branch_policies: true }, branches: [{ id: 1, name: "main", type: "branch" }] });
const open = (over = {}) => ({ secrets: [], variables: {}, values: {}, ...over });
const checkEnvCli = (world, ...flags) => cli(main, world, ["check-env", "--domain", "example.com", "--clone", cloneWith({ "wrangler.jsonc": wranglerText() }), ...flags]);

test("check-env --repo passes when both GitHub environments take jobs from main only, and fails when either does not", async () => {
  const world = preprodWorld();
  world.local.tracked = ["wrangler.jsonc"];
  world.local.github.environments = { preprod: restricted(), production: restricted() };
  const passed = await checkEnvCli(world, "--repo", REPO);
  assert.equal(passed.code, 0, passed.out);
  assert.match(passed.out, /✓ GitHub environment "preprod" accepts jobs from main only\n✓ GitHub environment "production" accepts jobs from main only/);
  assert.deepEqual(processWrites(passed), [], "check-env reads only");

  const cases = [
    [open(), /✗ GitHub environment "production" accepts jobs from any branch: a workflow on any other branch could use its deploy credentials/],
    [open({ branchPolicy: { protected_branches: true, custom_branch_policies: false } }), /accepts jobs from every protected branch, not from main alone/],
    [{ ...restricted(), branches: [{ id: 1, name: "main", type: "branch" }, { id: 2, name: "release/*", type: "branch" }] }, /accepts jobs from branch main, branch release\/\*, not from branch main alone/],
    [{ ...restricted(), branches: [{ id: 1, name: "main", type: "tag" }] }, /accepts jobs from tag main, not from branch main alone/],
    [{ ...restricted(), unreadable: true }, /could not be read, so it is not known to be restricted to main/],
    [undefined, /✗ GitHub environment "production" does not exist/],
  ];
  for (const [production, pattern] of cases) {
    world.local.github.environments = { preprod: restricted(), ...(production ? { production } : {}) };
    const r = await checkEnvCli(world, "--repo", REPO);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, pattern);
    assert.match(r.out, /the configs pass, but the GitHub environments are NOT restricted — refusing/);
  }
});

test("check-env without --repo reads files only and says the environments were not read; --files-only says nothing and asks nothing", async () => {
  const world = preprodWorld();
  world.local.tracked = ["wrangler.jsonc"];
  const plain = await checkEnvCli(world);
  assert.equal(plain.code, 0, plain.out);
  assert.match(plain.out, /· the GitHub environments were not read \(pass --repo <owner\/name>/);
  const filesOnly = await checkEnvCli(world, "--files-only", "--repo", REPO);
  assert.equal(filesOnly.code, 0, filesOnly.out);
  assert.doesNotMatch(filesOnly.out, /GitHub/);
  assert.ok(!filesOnly.proc.calls.some((c) => c.cmd === "gh"));
});

test("bootstrap --env preprod restricts both environments to main, and leaves one it cannot safely change to be set by hand", async () => {
  const world = flagsWorld({ stores: false });
  world.local.github.environments = { production: open() };
  const clone = cloneWith({ "wrangler.jsonc": wranglerText({ live: null, preprod: null }) });
  const argv = ["bootstrap", "--env", "preprod", "--repo", REPO, "--clone", clone, "--config", writeConfig()];
  const plan = await cli(main, world, argv);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /\+ restrict environment "preprod" to jobs from main\n\s+\+ restrict environment "production" to jobs from main \(it accepts any branch now\)/);
  assert.deepEqual(processWrites(plan), []);

  const applied = await cli(main, world, [...argv, "--apply"]);
  assert.equal(applied.code, 0, applied.out);
  for (const name of ["preprod", "production"]) {
    assert.deepEqual(world.local.github.environments[name].branchPolicy, { protected_branches: false, custom_branch_policies: true }, name);
    assert.deepEqual(world.local.github.environments[name].branches.map((b) => `${b.type} ${b.name}`), ["branch main"], name);
  }
  assert.deepEqual(world.local.github.environments.production.secrets, [], "nothing else of production is written");
  const again = await cli(main, world, argv);
  assert.match(again.out, /✓ environment "preprod" accepts jobs from main only\n\s+✓ environment "production" accepts jobs from main only/);
  const checked = await cli(main, world, ["check-env", "--domain", "example.com", "--clone", clone, "--repo", REPO]);
  assert.equal(checked.code, 0, checked.out);

  // An environment with reviewers is not sent a PUT that might reset them; extra entries are not removed.
  const { run } = preprodRun({ ...preprodWorld().local, github: { environments: {
    preprod: open({ rules: ["required_reviewers"] }),
    production: { ...restricted(), branches: [{ id: 1, name: "main", type: "branch" }, { id: 2, name: "hotfix", type: "branch" }] },
  } } });
  const actions = planBranchRestriction(run, REPO, { environments: restrictedEnvironments({ database: false }) });
  assert.deepEqual(actions.map((a) => a.state), ["warn", "warn"]);
  assert.match(actions[0].summary, /it has other protection rules \(required_reviewers\) this tool will not risk resetting/);
  assert.match(actions[1].summary, /this tool removes no entry/);
});

test("the live bootstrap restricts production to main, asks nothing about preprod, and leaves one it cannot safely change to be set by hand", async () => {
  const clone = cloneWith({ "backend/wrangler.jsonc": WRANGLER_WITH_PLACEHOLDER.replaceAll("graph-notes", "demo") });
  // Each command reads its own clone, and finds the Worker configs among that clone's tracked files.
  const live = (world, ...flags) => {
    world.local.tracked = ["backend/wrangler.jsonc"];
    return cli(main, world, ["bootstrap", "--repo", REPO, "--path", "/demo", "--clone", clone, "--config", writeConfig(), ...flags]);
  };
  const checkEnv = (world) => {
    world.local.tracked = ["wrangler.jsonc"];
    return cli(main, world, ["check-env", "--domain", "example.com", "--clone", cloneWith({ "wrangler.jsonc": wranglerText() }), "--repo", REPO]);
  };
  const restrictionWrites = (r) => r.proc.calls.filter((c) => c.cmd === "gh" && c.args.includes("--input"));
  const world = preprodWorld();

  // No environment yet: the same run creates it, then restricts it.
  const plan = await live(world);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /Branch restriction \(GitHub environment "production" of owner\/demo\)\n {2}\+ restrict environment "production" to jobs from main$/m);
  assert.deepEqual(processWrites(plan), [], "the plan reads only");
  assert.ok(!plan.proc.calls.some((c) => c.args.some((a) => String(a).includes("environments/preprod"))), "the live bootstrap never reads the preprod environment");

  const applied = await live(world, "--apply");
  assert.equal(applied.code, 0, applied.out);
  // The restriction is the last of the bootstrap's own writes; only the app's Worker, made and waited for, comes after it.
  assert.match(applied.out, /\+ environment "production" now accepts jobs from main only\n {2}\+ created Worker "demo-backend" as an inert placeholder; waiting until Cloudflare reports it\n.*\n.*\ndone$/);
  assert.deepEqual(world.local.github.environments.production.branchPolicy, { protected_branches: false, custom_branch_policies: true });
  assert.deepEqual(world.local.github.environments.production.branches.map((b) => `${b.type} ${b.name}`), ["branch main"]);
  assert.deepEqual(Object.keys(world.local.github.environments), ["production"], "no other environment is made or touched");
  assert.deepEqual(world.local.github.environments.production.secrets, ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"], "the rest of the bootstrap is as before");

  // Run again: already restricted, nothing is sent.
  const again = await live(world, "--apply");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /✓ environment "production" accepts jobs from main only/);
  assert.deepEqual(restrictionWrites(again), []);

  // check-env still refuses the repo while preprod is not restricted: this command set production alone.
  const checked = await checkEnv(world);
  assert.equal(checked.code, 1, checked.out);
  assert.match(checked.out, /✓ GitHub environment "production" accepts jobs from main only/);
  assert.match(checked.out, /✗ GitHub environment "preprod" does not exist/);

  // An environment that exists and takes any branch (every app bootstrapped before this rule) is restricted.
  const older = preprodWorld();
  older.local.github.environments = { production: open({ secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] }) };
  assert.match((await live(older)).out, /\+ restrict environment "production" to jobs from main \(it accepts any branch now\)/);
  assert.equal((await live(older, "--apply")).code, 0);
  assert.deepEqual(older.local.github.environments.production.branches.map((b) => `${b.type} ${b.name}`), ["branch main"]);

  // One with reviewers, or with a further branch listed, is not changed: it is said, and check-env keeps failing on it.
  for (const [production, pattern] of [
    [open({ rules: ["required_reviewers"], secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] }), /! environment "production" accepts jobs from any branch, and it has other protection rules \(required_reviewers\) this tool will not risk resetting: restrict it to main in the repo's Settings → Environments/],
    [{ ...restricted(), secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"], branches: [{ id: 1, name: "main", type: "branch" }, { id: 2, name: "hotfix", type: "branch" }] }, /! GitHub environment "production" accepts jobs from branch main, branch hotfix, not from branch main alone; this tool removes no entry/],
  ]) {
    const held = preprodWorld();
    held.local.github.environments = { production, preprod: restricted() };
    const before = JSON.stringify(held.local.github.environments);
    const r = await live(held, "--apply");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, pattern);
    assert.deepEqual(restrictionWrites(r), []);
    assert.equal(JSON.stringify(held.local.github.environments), before);
    assert.equal((await checkEnv(held)).code, 1, "check-env keeps failing while the restriction is missing");
  }
  noSecrets(plan.out + applied.out);
});
