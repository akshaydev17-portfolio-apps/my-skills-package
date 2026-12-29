// `bootstrap` and `verify` without --env must do exactly what they did before the tool
// learned about pre-prod, with ONE addition, made on purpose: a live `bootstrap` also restricts
// the GitHub environment "production" to jobs from the main branch (the owner's rule of
// 2026-12-29). This compares whole runs (what was printed, every HTTP call, every process
// call, the file written) with transcripts recorded from the old code; see
// no-env-scenarios.mjs. The recording is not re-made: each run of the current code has the
// restriction step taken out, the rest is compared with the recording whole, and what was
// taken out is itself compared with what that step may add. It pins the scenarios listed
// there and nothing else.
//
// Where a pinned run differs from the recording, and nowhere else:
//   - every `bootstrap` run that gets as far as its plan prints two more lines after the plan,
//     the heading `Branch restriction (GitHub environment "production" of <repo>)` and the
//     step's one line, and makes one more read, `gh api repos/<repo>/environments/production`;
//   - with --apply it also sends the restriction after the bootstrap's own writes (a PUT of
//     the environment with the policy, then a POST of the one branch `main`) and prints one
//     line for it before `done`.
// The exit code, stderr, every HTTP call, the Worker config written, and every `verify` run
// are as recorded.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import * as helpers from "./helpers.mjs";
import { SCENARIOS, transcripts } from "./no-env-scenarios.mjs";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/no-env-transcripts.json", import.meta.url), "utf8"));

const HEADING = /^Branch restriction \(GitHub environment "production" of ([^ ]+)\)$/;
const PLANNED = '  + restrict environment "production" to jobs from main';
const APPLIED = '  + environment "production" now accepts jobs from main only';

/**
 * A run with the branch-restriction step taken out: `{ rest, step }`. `step` is what the step
 * printed and ran, or null when the run never reached it. Its read of the environment has the
 * same arguments as bootstrap's own "does it exist" read and comes after it, so the last such
 * call is the step's.
 */
function withoutRestriction(transcript) {
  const repo = transcript.out.map((line) => HEADING.exec(line)?.[1]).find(Boolean);
  if (!repo) return { rest: transcript, step: null };
  const environment = `repos/${repo}/environments/production`;
  const isRead = (c) => c.cmd === "gh" && c.args.length === 2 && c.args[0] === "api" && c.args[1] === environment;
  const isWrite = (c) => c.cmd === "gh" && c.args.includes("--input") && c.args.some((a) => a.startsWith(environment));
  const lastRead = transcript.processes.findLastIndex(isRead);
  const stepOut = transcript.out.filter((line) => HEADING.test(line) || line === PLANNED || line === APPLIED);
  const stepProcesses = transcript.processes.filter((c, i) => i === lastRead || isWrite(c));
  return {
    rest: { ...transcript, out: transcript.out.filter((line) => !stepOut.includes(line)), processes: transcript.processes.filter((c) => !stepProcesses.includes(c)) },
    step: { repo, out: stepOut, processes: stepProcesses },
  };
}

test("without --env, bootstrap and verify behave as they did at the recorded commit, but for the branch restriction of production", async () => {
  const now = await transcripts(main, helpers);
  assert.deepEqual(Object.keys(now), SCENARIOS.map(([name]) => name));
  assert.deepEqual(Object.keys(recorded.transcripts), Object.keys(now), "the fixture holds a transcript for every scenario");
  for (const [name, transcript] of Object.entries(now)) {
    const { rest, step } = withoutRestriction(transcript);
    assert.deepEqual(rest, recorded.transcripts[name], `scenario "${name}" (recorded from ${recorded.recordedFrom})`);
    // The step ran in exactly the bootstrap runs that printed a plan, and added exactly this.
    const planned = recorded.transcripts[name].out.some((line) => line.startsWith("portfolio-app bootstrap "));
    assert.equal(step !== null, planned, `scenario "${name}": the restriction is planned whenever a bootstrap plan is printed`);
    if (!step) continue;
    const applied = recorded.transcripts[name].out.includes("applying:");
    const environment = `repos/${step.repo}/environments/production`;
    assert.deepEqual(step.out, [`Branch restriction (GitHub environment "production" of ${step.repo})`, PLANNED, ...(applied ? [APPLIED] : [])], `scenario "${name}"`);
    assert.deepEqual(step.processes, [
      { cmd: "gh", args: ["api", environment] },
      ...(applied ? [
        { cmd: "gh", args: ["api", "-X", "PUT", environment, "--input", "-"], input: true },
        { cmd: "gh", args: ["api", "-X", "POST", `${environment}/deployment-branch-policies`, "--input", "-"], input: true },
      ] : []),
    ], `scenario "${name}"`);
    // And it comes last: after the plan, and on --apply after every write the bootstrap made before.
    assert.equal(transcript.out.indexOf(step.out[0]), 1, `scenario "${name}": the step is printed right after the plan`);
    if (applied) assert.deepEqual(transcript.out.slice(-2), [APPLIED, "done"], `scenario "${name}"`);
    if (applied) assert.deepEqual(transcript.processes.slice(-2), step.processes.slice(-2), `scenario "${name}": the restriction is sent after the bootstrap's own writes`);
  }
});

test("the recorded runs include ones that changed something, so the comparison is not of empty runs", () => {
  const t = recorded.transcripts["private apply"];
  assert.ok(t.http.some((c) => c.method === "POST"), "the apply created something");
  assert.ok(t.processes.some((c) => c.cmd === "gh" && c.args.includes("production")), "it wrote to the production environment");
  assert.notEqual(t.wrangler, helpers.WRANGLER_WITH_PLACEHOLDER, "it wrote the database id");
});
