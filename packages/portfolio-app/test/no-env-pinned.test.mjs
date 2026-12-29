// `bootstrap` and `verify` without --env must do exactly what they did before the tool
// learned about pre-prod, with TWO additions, each made on purpose: a live `bootstrap` also
// restricts the GitHub environment "production" to jobs from the main branch (the owner's rule
// of 2026-12-29), and it also makes sure the app's Workers exist before the app's first deploy
// (workers.mjs has the why). This compares whole runs (what was printed, every HTTP call, every
// process call, the file written) with transcripts recorded from the old code; see
// no-env-scenarios.mjs. The recording is not re-made. One line of it was changed by hand: the
// last line of a plan that creates a Worker counts that Worker, so it says one change more than
// the old code did. Each run of the current code has the two
// steps taken out, the rest is compared with the recording whole, and what was taken out is
// itself compared with what each step may add. It pins the scenarios listed there and nothing
// else.
//
// Where a pinned run differs from the recording, and nowhere else:
//   - every `bootstrap` run that gets as far as its plan prints two more lines after the plan,
//     the heading `Branch restriction (GitHub environment "production" of <repo>)` and the
//     step's one line, and makes one more read, `gh api repos/<repo>/environments/production`;
//   - with --apply it also sends the restriction after the bootstrap's own writes (a PUT of
//     the environment with the policy, then a POST of the one branch `main`) and prints one
//     line for it before `done`;
//   - the plan of every such run ends with the heading `Workers (production)` and one line for
//     the clone's Worker, right above its last line; the run lists the clone's tracked Worker configs (`git ls-files`), reads the
//     deploy token from the keychain, and asks Cloudflare with it whether the Worker exists
//     (GET only);
//   - with --apply, after everything else, a Worker Cloudflare does not report is created
//     (one upload, then the write that turns workers.dev and previews off) and waited for,
//     with three lines for it before `done`. A Worker that exists gets no write at all.
// The exit code, stderr, every HTTP call made with the setup token or to the site, the Worker
// config written, and every `verify` run are as recorded.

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

const WORKERS_HEADING = "Workers (production)";
const WORKER_APPLIED = /^ {2}(\+ created Worker "|✓ Cloudflare reports Worker "|\+ workers\.dev and previews are off on Worker ")/;

/**
 * A run with the Workers step taken out: `{ rest, step }`, `step` null when the run never
 * reached it. The step's lines are its block of the plan (the heading and the indented lines
 * under it; the plan is printed as one text) and, on --apply, its own three kinds of line. Its HTTP calls are the ones that
 * carried the deploy token. Its process calls are the listing of the tracked Worker configs
 * and the first read of the deploy token's value, which comes before the bootstrap's own.
 */
function withoutWorkers(transcript) {
  const [plan = "", ...after] = transcript.out;
  const lines = plan.split("\n");
  const heading = lines.indexOf(WORKERS_HEADING);
  if (heading === -1) return { rest: transcript, step: null };
  let end = heading + 1;
  while (end < lines.length && lines[end].startsWith("  ")) end += 1;
  const planned = lines.slice(heading, end);
  const applied = after.filter((line) => WORKER_APPLIED.test(line));
  const isListing = (c) => c.cmd === "git" && c.args.includes("ls-files");
  const isTokenRead = (c) => c.cmd === "security" && c.args.includes("cloudflare-deploy-token") && c.args.includes("-w");
  const tokenRead = transcript.processes.findIndex(isTokenRead);
  const processes = transcript.processes.filter((c, i) => isListing(c) || i === tokenRead);
  const http = transcript.http.filter((c) => c.deployToken);
  return {
    rest: { ...transcript, out: [lines.toSpliced(heading, end - heading).join("\n"), ...after.filter((line) => !WORKER_APPLIED.test(line))],
      processes: transcript.processes.filter((c) => !processes.includes(c)), http: transcript.http.filter((c) => !c.deployToken) },
    step: { planned, applied, processes, http, linesAfter: lines.length - end, tokenReadIndex: tokenRead },
  };
}

test("without --env, bootstrap and verify behave as they did at the recorded commit, but for the branch restriction of production and the Workers step", async () => {
  const now = await transcripts(main, helpers);
  assert.deepEqual(Object.keys(now), SCENARIOS.map(([name]) => name));
  assert.deepEqual(Object.keys(recorded.transcripts), Object.keys(now), "the fixture holds a transcript for every scenario");
  for (const [name, whole] of Object.entries(now)) {
    const workers = withoutWorkers(whole);
    const transcript = workers.rest;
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

    // The Workers step ran in the same runs, and added exactly this.
    assert.ok(workers.step, `scenario "${name}": the Workers step is planned whenever a bootstrap plan is printed`);
    const worker = /"name": "([^"]+)"/.exec(whole.wrangler)[1];
    const existed = recorded.transcripts[name].http.some((c) => c.method === "POST" && c.url.endsWith("/workers/routes") && c.body.script === worker);
    const account = `https://api.cloudflare.com/client/v4/accounts/${helpers.ACCOUNT}/workers`;
    const read = (path) => ({ method: "GET", url: `${account}/${path}`, deployToken: true });
    const reads = [read(`services/${worker}`), read(`workers/${worker}`), read(`scripts/${worker}/subdomain`)];
    // A Worker that exists is also asked what it serves: a real deploy is left alone, the placeholder is not.
    const lookFor = existed ? [...reads, read(`scripts/${worker}/deployments`), read(`scripts/${worker}/versions?per_page=100`)] : [...reads, read("scripts")];
    assert.equal(workers.step.linesAfter, 1, `scenario "${name}": the Workers block is the plan's last, right above the line that counts it`);
    assert.deepEqual(workers.step.planned, [WORKERS_HEADING, existed
      ? `  ✓ Worker "${worker}" exists (Cloudflare reports it on all three endpoints a deploy asks); it is left exactly as it is`
      : `  + create Worker "${worker}" as an inert placeholder (no route, workers.dev and previews off) and wait until Cloudflare reports it, so that its first deploy does not create it`], `scenario "${name}"`);
    assert.deepEqual(workers.step.processes.map((c) => `${c.cmd} ${c.args.at(-1)}`), ["git */wrangler.toml", "security -w"], `scenario "${name}"`);
    assert.ok(workers.step.tokenReadIndex < whole.processes.findIndex((c) => c.cmd === "gh" && c.args.includes("-X")) || !applied, `scenario "${name}": the token is read for the plan, before any write`);
    if (!applied) {
      assert.deepEqual(workers.step.http, lookFor, `scenario "${name}": a plan only asks`);
      assert.deepEqual(workers.step.applied, [], `scenario "${name}"`);
    } else if (existed) {
      assert.deepEqual(workers.step.http, lookFor, `scenario "${name}": a Worker that exists gets no write`);
      assert.deepEqual(workers.step.applied, [], `scenario "${name}"`);
    } else {
      const upload = workers.step.http.find((c) => c.method === "PUT");
      assert.deepEqual(workers.step.http.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url.slice(account.length)}`),
        [`PUT /scripts/${worker}`, `POST /scripts/${worker}/subdomain`], `scenario "${name}": one upload, then workers.dev and previews off`);
      assert.deepEqual(Object.keys(upload.body.multipart.metadata).sort(), ["annotations", "compatibility_date", "main_module"], `scenario "${name}": no binding, no route, no secret`);
      assert.deepEqual(workers.step.http.slice(0, lookFor.length * 2), [...lookFor, ...lookFor], `scenario "${name}": asked for the plan, and again right before the upload`);
      assert.equal(workers.step.applied.length, 3, `scenario "${name}"`);
      assert.match(workers.step.applied[0], new RegExp(`^  \\+ created Worker "${worker}" as an inert placeholder; waiting until Cloudflare reports it$`), `scenario "${name}"`);
      assert.match(workers.step.applied[1], new RegExp(`^  ✓ Cloudflare reports Worker "${worker}" on all three endpoints a deploy asks: 5 rounds in a row, `), `scenario "${name}"`);
      assert.equal(workers.step.applied[2], `  + workers.dev and previews are off on Worker "${worker}"`, `scenario "${name}"`);
      assert.deepEqual(whole.out.slice(-4, -1), workers.step.applied, `scenario "${name}": the Workers are made last, after every other write`);
      assert.ok(whole.http.indexOf(upload) > whole.http.findLastIndex((c) => !c.deployToken && c.method !== "GET"), `scenario "${name}": the upload comes after the bootstrap's own writes`);
    }
  }
});

test("the recorded runs include ones that changed something, so the comparison is not of empty runs", () => {
  const t = recorded.transcripts["private apply"];
  assert.ok(t.http.some((c) => c.method === "POST"), "the apply created something");
  assert.ok(t.processes.some((c) => c.cmd === "gh" && c.args.includes("production")), "it wrote to the production environment");
  assert.notEqual(t.wrangler, helpers.WRANGLER_WITH_PLACEHOLDER, "it wrote the database id");
});
