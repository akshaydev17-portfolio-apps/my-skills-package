// `bootstrap` and `verify` without --env must do exactly what they did before the tool
// learned about pre-prod. This compares whole runs (what was printed, every HTTP call,
// every process call, the file written) with transcripts recorded from the old code; see
// no-env-scenarios.mjs. It pins the scenarios listed there and nothing else.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import * as helpers from "./helpers.mjs";
import { SCENARIOS, transcripts } from "./no-env-scenarios.mjs";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/no-env-transcripts.json", import.meta.url), "utf8"));

test("without --env, bootstrap and verify behave as they did at the recorded commit", async () => {
  const now = await transcripts(main, helpers);
  assert.deepEqual(Object.keys(now), SCENARIOS.map(([name]) => name));
  assert.deepEqual(Object.keys(recorded.transcripts), Object.keys(now), "the fixture holds a transcript for every scenario");
  for (const [name, transcript] of Object.entries(now)) {
    assert.deepEqual(transcript, recorded.transcripts[name], `scenario "${name}" (recorded from ${recorded.recordedFrom})`);
  }
});

test("the recorded runs include ones that changed something, so the comparison is not of empty runs", () => {
  const t = recorded.transcripts["private apply"];
  assert.ok(t.http.some((c) => c.method === "POST"), "the apply created something");
  assert.ok(t.processes.some((c) => c.cmd === "gh" && c.args.includes("production")), "it wrote to the production environment");
  assert.notEqual(t.wrangler, helpers.WRANGLER_WITH_PLACEHOLDER, "it wrote the database id");
});
