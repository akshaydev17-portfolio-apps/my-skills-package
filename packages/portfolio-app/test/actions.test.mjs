// The actions under <repo>/actions/: each is run here the way a job step would run it, with
// a small stand-in for GitHub's runner (action-runner.mjs) that fills in the inputs and
// executes the step's real shell line. So these show that an input given in `with:` reaches
// the tool as the right flag, and what the tool then answers.
//
// Every run here ends before any network call: in check-env, which makes none, or in a usage
// error. That the commands behind them work is the other test files' subject. That GitHub
// itself runs an action is shown by this repo's CI, which uses actions/check-env by local
// path; `uses: owner/repo/actions/<x>@v2.0.0` from another repo is shown by nothing yet.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ACTION_COMMANDS } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { evaluate, loadAction, parseActionYaml, runAction } from "./action-runner.mjs";
import { SHA_A, cloneWith, fixtureText, noContactColumns } from "./preprod-helpers.mjs";

const ACTIONS = new URL("../../../actions/", import.meta.url);
const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const action = (name) => loadAction(new URL(`${name}/action.yml`, ACTIONS));
const CREDENTIALS = { "cloudflare-api-token": "token-not-used", "cloudflare-account-id": "account-not-used" };
const run = (name, given, extra = {}) => runAction(action(name), { with: given, cwd: FIXTURES, github: { repository: "owner/demo", token: "gh-token-not-used" }, ...extra });

test("the stand-in runner reads the YAML these actions use, and refuses what it does not know", () => {
  const doc = parseActionYaml('name: x\n# c\ninputs:\n  a:\n    description: "one: two"\n    required: true\nruns:\n  using: composite\n  steps:\n    - name: s\n      shell: bash\n      env:\n        A: ${{ inputs.a }}\n      run: echo "$A"\n');
  assert.deepEqual(doc, { name: "x", inputs: { a: { description: "one: two", required: true } }, runs: { using: "composite", steps: [{ name: "s", shell: "bash", env: { A: "${{ inputs.a }}" }, run: 'echo "$A"' }] } });
  assert.throws(() => parseActionYaml("run: |\n  echo\n"), /unsupported YAML scalar/);
  assert.equal(evaluate("${{ inputs.a }}/${{ github.repository }}", { inputs: { a: "x" }, github: { repository: "o/r" } }), "x/o/r");
  assert.throws(() => evaluate("${{ secrets.X }}", { inputs: {} }), /no secrets context/);
});

test("there is one composite action for each command a deploy job runs, and for nothing else", () => {
  assert.deepEqual(readdirSync(ACTIONS).sort(), [...ACTION_COMMANDS].sort());
  for (const name of ACTION_COMMANDS) {
    const loaded = action(name);
    assert.equal(loaded.runs.using, "composite", name);
    assert.equal(loaded.runs.steps.length, 1, name);
    assert.ok(!loaded.runs.steps[0].run.includes("${{"), `${name}: no input is pasted into the shell line`);
  }
});

test("actions/check-env passes the config that states everything and refuses the one that states nothing", () => {
  const passed = run("check-env", { domain: "example.com", clone: ".", wrangler: "t2.wrangler.jsonc", "files-only": "true" });
  assert.equal(passed.code, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /demo-frontend-preprod shares nothing with demo-frontend/);
  const refused = run("check-env", { domain: "example.com", wrangler: "t1.wrangler.jsonc", "files-only": "true" });
  assert.equal(refused.code, 1);
  assert.match(refused.stdout, /\[C2\].*inherits the LIVE ones/);
  assert.equal(refused.inputs.clone, ".", "the default checkout is the job's working directory");
});

test("actions/check-env: a repeatable input takes one value per line, and a value cannot become a flag", () => {
  const twoCrons = fixtureText("t2.wrangler.jsonc").replace('"crons": ["* * * * *"]', '"crons": ["* * * * *", "0 3 * * *"]').replace('"crons": []', '"crons": ["* * * * *", "0 3 * * *"]');
  const clone = cloneWith({ "wrangler.jsonc": twoCrons, ...noContactColumns("demo") });
  const given = { domain: "example.com", clone, wrangler: "wrangler.jsonc", "files-only": "true" };
  assert.equal(run("check-env", given).code, 1, "two crons on in pre-prod, none allowed");
  assert.equal(run("check-env", { ...given, "allow-cron": "* * * * *" }).code, 1, "one allowed is not both");
  const both = run("check-env", { ...given, "allow-cron": "* * * * *\n0 3 * * *\n" });
  assert.equal(both.code, 0, both.stdout + both.stderr);
  const injected = run("check-env", { ...given, "allow-cron": "* * * * *\n0 3 * * *", path: "--help" });
  assert.equal(injected.code, 2, "a value that looks like a flag is refused as a path, not obeyed");
  assert.match(injected.stderr, /--help/);
});

test("each action hands its inputs to the command of its name: a bad value is refused by that command, by name", () => {
  const cases = [
    ["check-access", { env: "staging", domain: "example.com", ...CREDENTIALS }, /--env must be production or preprod, not "staging"/],
    ["check-access", { env: "production", domain: "example.com", path: "quiz", ...CREDENTIALS }, /check-access --env production needs --path/],
    ["check-workers", { env: "staging", ...CREDENTIALS }, /--env must be production or preprod, not "staging"/],
    ["check-workers", { env: "preprod", repo: "not a repo", ...CREDENTIALS }, /check-workers needs --repo <owner\/name>/],
    ["migrate", { env: "staging", ...CREDENTIALS }, /--env must be production or preprod, not "staging"/],
    ["seed", { wrangler: "missing/wrangler.jsonc", ...CREDENTIALS }, /missing\/wrangler\.jsonc does not exist/],
    ["verify-deploy", { env: "preprod", sha: "abc1234", ...CREDENTIALS }, /--sha: "abc1234" is not a full 40-character commit sha/],
    ["status", { env: "staging", ...CREDENTIALS }, /--env must be production or preprod, not "staging"/],
    ["release-gate", { sha: "abc1234", ...CREDENTIALS }, /--sha: "abc1234" is not a full 40-character commit sha/],
    ["release-gate", { sha: SHA_A, repo: "not a repo", ...CREDENTIALS }, /release-gate needs --repo <owner\/name>/],
    ["release-gate", { sha: SHA_A, version: "1.0.0", ...CREDENTIALS }, /--version must be v and three numbers, as in v1\.0\.0, with nothing before or after: got "1\.0\.0"/],
    ["release-tag", { sha: "abc1234", version: "v1.0.0", ...CREDENTIALS }, /--sha: "abc1234" is not a full 40-character commit sha/],
    ["release-tag", { sha: SHA_A, version: "1.0.0", ...CREDENTIALS }, /--version must be v and three numbers, as in v1\.0\.0, with nothing before or after: got "1\.0\.0"/],
    ["release-tag", { sha: SHA_A, version: "v1.0.0", repo: "not a repo", wrangler: "t2.wrangler.jsonc", ...CREDENTIALS }, /release-tag needs --repo <owner\/name>/],
    ["rollback", { env: "preprod", to: "abc1234", apply: "true", ...CREDENTIALS }, /--to: "abc1234" is not a full 40-character commit sha/],
    ["rollback", { env: "preprod", to: SHA_A, apply: "yes", ...CREDENTIALS }, /input apply must be true or false, not "yes"/],
    ["rollback", { env: "preprod", to: SHA_A, broken: "blank pages", seen: "smoke.py", by: "first-mate", ...CREDENTIALS }, /--broken and --seen are for a broken live release \(rollback --env production\)/],
    ["rollback", { env: "production", to: SHA_A, broken: "blank pages", by: "first-mate", ...CREDENTIALS }, /a rollback of something broken needs both --broken "<what broke>" and --seen/],
    ["flags-record-check", { sha: "abc1234", checked: "smoke.py", ...CREDENTIALS }, /--sha: "abc1234" is not a full 40-character commit sha/],
    ["flags-record-check", { sha: SHA_A, checked: "smoke.py", by: "someone@example.com", ...CREDENTIALS }, /--by is a name on one line, not an email address/],
  ];
  for (const [name, given, message] of cases) {
    const r = run(name, given);
    assert.equal(r.code, 2, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message, name);
  }
});

test("a command that gets as far as a request is stopped by the stand-in, so no test here can reach the network", () => {
  const r = run("check-access", { env: "preprod", domain: "example.com", ...CREDENTIALS });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /network is off in tests: https:\/\/api\.cloudflare\.com\//);
});

test("actions/seed is pre-prod only without being told, and release-gate takes the repo from the job by default", () => {
  // seed has no `env` input: with the fixed environment it gets as far as reading the config.
  assert.ok(!("env" in action("seed").inputs));
  assert.doesNotMatch(run("seed", { wrangler: "missing/wrangler.jsonc", ...CREDENTIALS }).stderr, /needs --env/);
  // With the default repo evaluated, the refusal is about the sha, not about a missing repo.
  const gate = run("release-gate", { sha: "abc1234", ...CREDENTIALS });
  assert.equal(gate.inputs.repo, "owner/demo");
  assert.doesNotMatch(gate.stderr, /needs --repo/);
  // The version is the release's, and an app that records none gives none: an empty input is no flag.
  assert.equal(action("release-gate").inputs.version.required, false);
  assert.equal(action("release-gate").runs.steps[0].env.INPUT_VERSION, "${{ inputs.version }}");
  assert.doesNotMatch(run("release-gate", { sha: SHA_A, version: "", wrangler: "t2.wrangler.jsonc", ...CREDENTIALS }).stderr, /--version/);
});

test("actions/flags-record-check is pre-prod only without being told, and says where the checks ran by default", () => {
  assert.ok(!("env" in action("flags-record-check").inputs));
  const github = { repository: "owner/demo", server_url: "https://github.com", run_id: "7", token: "gh-token-not-used" };
  const r = run("flags-record-check", { sha: "abc1234", checked: "smoke.py", ...CREDENTIALS }, { github });
  assert.doesNotMatch(r.stderr, /needs --env/);
  assert.deepEqual({ repo: r.inputs.repo, run: r.inputs.run, by: r.inputs.by }, { repo: "owner/demo", run: "https://github.com/owner/demo/actions/runs/7", by: "pre-prod deploy job" });
  assert.throws(() => run("flags-record-check", { sha: SHA_A, ...CREDENTIALS }), /input checked is required/);
  // A plain rollback through the action is given no --broken, so it is the rollback it always was.
  assert.equal(run("rollback", { env: "preprod", to: SHA_A, ...CREDENTIALS }).inputs.broken, "");
});

test("actions/release-tag always applies, takes the repo from the job, and tags as the job's own bot", () => {
  const loaded = action("release-tag");
  assert.ok(!("apply" in loaded.inputs), "a step that is there to tag cannot be left as a plan by a forgotten input");
  const env = loaded.runs.steps[0].env;
  assert.equal(env.INPUT_APPLY, "true");
  assert.deepEqual([env.GIT_COMMITTER_NAME, env.GIT_COMMITTER_EMAIL], ["github-actions[bot]", "41898282+github-actions[bot]@users.noreply.github.com"]);
  assert.throws(() => run("release-tag", { sha: SHA_A, ...CREDENTIALS }), /input version is required/);
  assert.throws(() => run("release-tag", { version: "v1.0.0", ...CREDENTIALS }), /input sha is required/);
  // With a sha and a version it gets as far as asking Cloudflare what live runs, which the stand-in stops.
  const r = run("release-tag", { sha: SHA_A, version: "v1.0.0", wrangler: "t2.wrangler.jsonc", ...CREDENTIALS });
  assert.equal(r.inputs.repo, "owner/demo");
  assert.match(r.stdout, /portfolio-app release-tag --sha a{40} --version v1\.0\.0 — owner\/demo — applying/);
  assert.match(r.stderr, /network is off in tests/);
});

test("the owner's address is an input of the two actions that need it, and reaches the tool as PREPROD_OWNER_EMAIL", () => {
  for (const name of ACTION_COMMANDS) {
    const loaded = action(name);
    const takes = ["seed", "migrate"].includes(name);
    assert.equal("preprod-owner-email" in loaded.inputs, takes, name);
    assert.equal(loaded.runs.steps[0].env.PREPROD_OWNER_EMAIL, takes ? "${{ inputs.preprod-owner-email }}" : undefined, name);
    if (takes) assert.equal(loaded.inputs["preprod-owner-email"].required, false, `${name}: an app that declares no column gives none`);
  }
  // A home with no config in it: a run that lacks the input must not find the real config of this machine.
  const home = cloneWith({});
  const clone = cloneWith({ "wrangler.jsonc": fixtureText("t2.wrangler.jsonc"), "preprod/contact-columns.json": '{ "demo": [{ "table": "users", "column": "email", "id": "id" }] }' });
  for (const [name, given] of [["seed", {}], ["migrate", { env: "preprod" }]]) {
    const without = run(name, { clone, wrangler: "wrangler.jsonc", ...given, ...CREDENTIALS }, { baseEnv: { HOME: home } });
    assert.equal(without.code, 1, name);
    assert.match(without.stderr, /the owner's address did not reach this run \(PREPROD_OWNER_EMAIL is empty\)/, name);
    // With it the command goes on, as far as its first request, which the stand-in stops.
    const withIt = run(name, { clone, wrangler: "wrangler.jsonc", ...given, ...CREDENTIALS, "preprod-owner-email": "owner@example.com" }, { baseEnv: { HOME: home } });
    assert.match(withIt.stderr, /network is off in tests/, name);
    assert.doesNotMatch(withIt.stdout + withIt.stderr, /owner@example\.com/, name);
  }
  // In production the address is not read, so a release job needs neither the secret nor the declaration.
  const production = run("migrate", { clone: cloneWith({ "wrangler.jsonc": fixtureText("t2.wrangler.jsonc") }), wrangler: "wrangler.jsonc", env: "production", ...CREDENTIALS }, { baseEnv: { HOME: home } });
  assert.equal(production.code, 0, production.stdout + production.stderr);
  assert.match(production.stdout, /production: no migration to apply/, "the fixture has no migration files, so nothing is asked of any database");
});

test("credentials are required inputs and reach the tool under the names a job's environment uses", () => {
  for (const name of ACTION_COMMANDS.filter((n) => !["check-env", "flags-check"].includes(n))) {
    const loaded = action(name);
    assert.throws(() => runAction(loaded, { with: {}, cwd: FIXTURES }), /is required/, `${name} does not run without its required inputs`);
    assert.equal(loaded.runs.steps[0].env.CLOUDFLARE_API_TOKEN, "${{ inputs.cloudflare-api-token }}", name);
    assert.equal(loaded.runs.steps[0].env.CLOUDFLARE_ACCOUNT_ID, "${{ inputs.cloudflare-account-id }}", name);
    assert.equal(loaded.inputs["cloudflare-api-token"].required, true, name);
  }
  assert.ok(!("cloudflare-api-token" in action("check-env").inputs), "check-env needs no token");
  assert.ok(!("cloudflare-api-token" in action("flags-check").inputs), "flags-check needs no token");
  assert.equal(action("check-env").runs.steps[0].env.GH_TOKEN, "${{ inputs.github-token }}", "check-env reads the repo's environments with the job's own token");
  assert.equal(action("release-gate").runs.steps[0].env.GH_TOKEN, "${{ inputs.github-token }}");
});
