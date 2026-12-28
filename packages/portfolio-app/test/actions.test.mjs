// The actions under <repo>/actions/ are thin: each maps its inputs to environment variables
// and runs one command of the tool. This holds each file against the tool's own option
// list, as text (the repo has no YAML parser, and adds none for this). Whether GitHub runs
// them is shown by the repo's CI, which uses one; `uses: owner/repo/actions/<x>@v1` from
// another repo is shown by nothing here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { inputVariable } from "../skills/portfolio-app/scripts/lib/action-inputs.mjs";
import { ACTION_COMMANDS, OPTIONS } from "../skills/portfolio-app/scripts/portfolio-app.mjs";

const ACTIONS = new URL("../../../actions/", import.meta.url);
const TOOL = "packages/portfolio-app/skills/portfolio-app/scripts/portfolio-app.mjs";
/** Inputs that are credentials: they reach the tool under the names it reads from a job's environment. */
const CREDENTIALS = { "cloudflare-api-token": "CLOUDFLARE_API_TOKEN", "cloudflare-account-id": "CLOUDFLARE_ACCOUNT_ID", "github-token": "GH_TOKEN" };

function read(name) {
  const text = readFileSync(new URL(`${name}/action.yml`, ACTIONS), "utf8");
  const [head, runs] = text.split(/^runs:$/m);
  const inputs = [...head.split(/^inputs:$/m)[1].matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1]);
  const env = Object.fromEntries([...runs.matchAll(/^ {8}([A-Z_]+): (.+)$/gm)].map((m) => [m[1], m[2]]));
  const run = runs.split("\n").filter((l) => /^ {6}run: /.test(l));
  return { text, inputs, env, run };
}

test("there is one action for each command a deploy job runs, and for nothing else", () => {
  assert.deepEqual(readdirSync(ACTIONS).sort(), [...ACTION_COMMANDS].sort());
});

for (const name of ACTION_COMMANDS) {
  test(`actions/${name}: every input reaches the tool as the option of the same name, and the shell line holds no input`, () => {
    const action = read(name);
    assert.ok(action.inputs.length > 0);
    for (const input of action.inputs) {
      const variable = CREDENTIALS[input] ?? inputVariable(input);
      assert.equal(action.env[variable], `\${{ inputs.${input} }}`, `${input} → ${variable}`);
      if (!CREDENTIALS[input]) assert.ok(input in OPTIONS, `--${input} is an option of the tool`);
    }
    // A variable that is no input is a fixed flag (seed is pre-prod only); it must be an option too.
    for (const [variable, value] of Object.entries(action.env)) {
      if (value.includes("inputs.")) continue;
      assert.ok(Object.keys(OPTIONS).some((o) => inputVariable(o) === variable), `${variable} is an option of the tool`);
      assert.doesNotMatch(value, /\$\{\{/);
    }
    assert.deepEqual(action.run, [`      run: node "$GITHUB_ACTION_PATH/../../${TOOL}" action ${name}`]);
    assert.match(action.text, /^ {2}using: composite$/m);
  });
}

test("the path the actions run is the tool's entry script", () => {
  assert.ok(existsSync(new URL(`../../../${TOOL}`, import.meta.url)));
});
