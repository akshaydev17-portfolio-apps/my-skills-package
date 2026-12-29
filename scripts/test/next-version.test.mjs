// scripts/next-version.mjs, run as the release workflow's `release` job runs it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../next-version.mjs", import.meta.url));
const next = (...args) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status, stdout, stderr };
};

test("it prints the next version and nothing else", () => {
  assert.deepEqual(next("1.9.3", "patch"), { status: 0, stdout: "1.9.4\n", stderr: "" });
  assert.deepEqual(next("1.9.3", "minor"), { status: 0, stdout: "1.10.0\n", stderr: "" });
  assert.deepEqual(next("1.9.3", "major"), { status: 0, stdout: "2.0.0\n", stderr: "" });
});

test("a bad version or bump prints no version and exits 1", () => {
  assert.deepEqual(next("1.9", "patch"), { status: 1, stdout: "", stderr: 'next-version: bad current version: "1.9"\n' });
  assert.deepEqual(next("1.9.3", "huge"), { status: 1, stdout: "", stderr: 'next-version: bad bump: "huge"\n' });
  assert.deepEqual(next(), { status: 1, stdout: "", stderr: "next-version: bad current version: undefined\n" });
});
