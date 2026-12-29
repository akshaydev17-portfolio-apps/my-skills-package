// flags.json and `flags check`: what a pull request's test job refuses.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cyclesOf, dependantsOf, dependenciesOf, isScanned, parseFlagsFile, scanReads, usageFindings } from "../skills/portfolio-app/scripts/lib/flags-file.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { loadAction, runAction } from "./action-runner.mjs";
import { DECLARED, READS, cli, cloneOf, flag, flagsJson, flagsWorld } from "./flags-helpers.mjs";

const problemsOf = (flags, retired) => parseFlagsFile(flagsJson(flags, retired)).problems;

test("a sound flags.json has no problems, and its dependencies can be walked both ways", () => {
  const { declaration, problems } = parseFlagsFile(flagsJson(DECLARED, [{ name: "old-banner", settled: "on", removed: "2026-12-01", pr: "https://github.com/owner/demo/pull/9" }]));
  assert.deepEqual(problems, []);
  assert.deepEqual(Object.keys(declaration.flags), ["mp-attendance", "mp-attendance-chart", "bill-search"]);
  assert.deepEqual(dependenciesOf(declaration.flags, "mp-attendance-chart"), ["mp-attendance"]);
  assert.deepEqual(dependantsOf(declaration.flags, "mp-attendance"), ["mp-attendance-chart"]);
  assert.deepEqual(dependantsOf(declaration.flags, "bill-search"), []);
});

test("a malformed entry is refused, field by field", () => {
  assert.match(parseFlagsFile("{ not json").problems[0], /is not JSON/);
  assert.match(parseFlagsFile("[]").problems[0], /must be an object/);
  assert.match(parseFlagsFile(JSON.stringify({ version: 2, flags: {} })).problems.join("\n"), /"version" must be 1/);
  const bad = (over, pattern) => assert.match(problemsOf({ x: flag(over) }).join("\n"), pattern);
  bad({ description: "" }, /"description" must be a sentence/);
  bad({ release_note: "two\nlines" }, /"release_note" must be one line/);
  bad({ release_note: "<b>bold</b>" }, /without < or >/);
  bad({ release_note: "x".repeat(201) }, /at most 200 characters/);
  bad({ default: "on" }, /"default" must be "off"/);
  bad({ default: true }, /"default" must be "off"/);
  bad({ depends_on: "y" }, /"depends_on" must be a list/);
  bad({ depends_on: ["x"] }, /depends on itself/);
  bad({ added: "30 Dec" }, /"added" must be a date/);
  bad({ added: "2026-02-31" }, /"added" must be a date/);
  bad({ pr: "#12" }, /"pr" must be the pull request's address/);
  bad({ owner: "me" }, /unknown field "owner"/);
  bad({ look_at: "https://elsewhere.example/" }, /"look_at" must be a path/);
  assert.match(problemsOf({ "Bad_Name": flag() }).join("\n"), /a name is lower-case letters, digits and single hyphens/);
  for (const missing of ["description", "release_note", "default", "depends_on", "added", "pr"]) {
    const entry = flag();
    delete entry[missing];
    assert.ok(problemsOf({ x: entry }).length > 0, `an entry without "${missing}" is refused`);
  }
});

test("an unknown dependency, a cycle and a name used before are refused", () => {
  assert.match(problemsOf({ a: flag({ depends_on: ["nowhere"] }) }).join("\n"), /switch "a" depends on "nowhere", which flags\.json does not declare/);
  const cycle = problemsOf({ a: flag({ depends_on: ["c"] }), b: flag({ depends_on: ["a"] }), c: flag({ depends_on: ["b"] }) });
  assert.deepEqual(cycle, ["dependency cycle: a → c → b → a"]);
  assert.deepEqual(cyclesOf({ a: { depends_on: ["b"] }, b: { depends_on: ["a"] }, z: { depends_on: [] } }), [["a", "b"]]);
  const retired = [{ name: "a", settled: "scratched", removed: "2026-12-01", pr: "https://github.com/owner/demo/pull/4" }];
  assert.match(problemsOf({ a: flag() }, retired).join("\n"), /"a" is both a switch and retired: a retired name is never used again/);
  assert.match(problemsOf({ b: flag({ depends_on: ["a"] }) }, retired).join("\n"), /depends on "a", which is retired/);
  assert.match(problemsOf({}, [{ name: "a", settled: "maybe", removed: "2026-12-01", pr: "x" }]).join("\n"), /"settled" must be "on"/);
});

test("the scan finds reads in JavaScript and Python by their literal name, and says what it could not read", () => {
  const scan = scanReads([
    { path: "src/a.ts", text: `const on = await client.getBooleanValue("one", false);\nconst d = await client.getBooleanDetails(\n  'two', false);\n` },
    { path: "api/main.py", text: `if client.get_boolean_value("three", False):\n    pass\nx = client.get_boolean_details('four', False)\n` },
    { path: "src/b.js", text: `const name = pick();\nawait client.getBooleanValue(name, false);\nawait client.getBooleanValue("five", true);\n` },
    { path: "src/provider.js", text: `async function getBooleanValue(flagKey, fallback) { return fallback; }\nclass C { getBooleanDetails(key) { return key; } }\n` },
  ]);
  assert.deepEqual([...scan.reads.keys()].sort(), ["five", "four", "one", "three", "two"]);
  assert.deepEqual(scan.reads.get("two"), ["src/a.ts:2"]);
  assert.deepEqual(scan.dynamic, ["src/b.js:2"], "a name built at run time is listed; a definition of the function is not a read");
  assert.deepEqual(scan.defaultsOn, [`src/b.js:3 ("five")`]);
});

test("a name put together at run time is listed as one the scan cannot read, never as a read of its first part", () => {
  const scan = scanReads([{ path: "src/a.js", text: [
    "getBooleanValue(`mp-${kind}`, false);", `getBooleanValue("mp-" + kind, false);`, `getBooleanValue('mp-'.concat(kind), false);`,
    "getBooleanValue(`plain`, false);", `getBooleanValue("alone");`,
  ].join("\n") }]);
  assert.deepEqual([...scan.reads.keys()], ["plain", "alone"]);
  assert.deepEqual(scan.dynamic, ["src/a.js:1", "src/a.js:2", "src/a.js:3"]);
  assert.deepEqual(usageFindings(parseFlagsFile(flagsJson({ plain: flag(), alone: flag() })).declaration, scan).problems, []);
});

test("which files are searched: tracked source, not tests, not dependencies, not the reader itself", () => {
  for (const path of ["src/index.mjs", "frontend/app/page.tsx", "api/main.py", "shell/worker.js"]) assert.ok(isScanned(path), path);
  for (const path of ["node_modules/x/index.js", "test/a.test.mjs", "src/a.test.ts", "api/test_main.py", "src/flags-provider.mjs", "flags.json", "README.md", "dist/worker.js"]) assert.ok(!isScanned(path), path);
});

test("a switch read but not declared, one declared but never read, and a default of true are refused", () => {
  const { declaration } = parseFlagsFile(flagsJson({ a: flag(), b: flag() }, [{ name: "gone", settled: "on", removed: "2026-12-01", pr: "https://github.com/owner/demo/pull/4" }]));
  const scan = scanReads([{ path: "src/x.js", text: `getBooleanValue("a", true); getBooleanValue("c", false); getBooleanValue("gone", false); getBooleanValue(which, false);` }]);
  const { problems, notes } = usageFindings(declaration, scan);
  assert.deepEqual(problems, [
    `"c" is read at src/x.js:1 but flags.json does not declare it`,
    `"gone" is retired but still read at src/x.js:1`,
    `"b" is declared but nothing reads it: remove the entry (to "retired", if it was ever merged) or add the code that reads it`,
    `src/x.js:1 ("a") is read with a default of true: a switch's default is off`,
  ]);
  assert.equal(notes.length, 1);
});

test("flags check passes a sound app and prints no token; it refuses each fault with exit 1", async () => {
  const sound = await cli(main, flagsWorld(), ["flags", "check", "--clone", cloneOf()]);
  assert.equal(sound.code, 0, sound.out);
  assert.match(sound.out, /✓ 3 switches declared, 0 retired; every one is read and every read is declared \(1 source file searched\)/);
  assert.deepEqual(sound.http.calls, [], "it makes no request");
  assert.ok(!sound.proc.calls.some((c) => c.cmd === "security"), "it reads no token");

  const undeclared = await cli(main, flagsWorld(), ["flags", "check", "--clone", cloneOf({ "mp-attendance": DECLARED["mp-attendance"] })]);
  assert.equal(undeclared.code, 1);
  assert.match(undeclared.out, /✗ "bill-search" is read at src\/index\.mjs:4 but flags\.json does not declare it/);
  assert.match(undeclared.out, /NOT declared soundly — refusing/);

  const unread = await cli(main, flagsWorld(), ["flags", "check", "--clone", cloneOf({ ...DECLARED, extra: flag() })]);
  assert.equal(unread.code, 1);
  assert.match(unread.out, /✗ "extra" is declared but nothing reads it/);

  const cycle = await cli(main, flagsWorld(), ["flags", "check", "--clone", cloneOf({ a: flag({ depends_on: ["b"] }), b: flag({ depends_on: ["a"] }) })]);
  assert.equal(cycle.code, 1);
  assert.match(cycle.out, /✗ dependency cycle: a → b → a/);
});

test("flags check on a repo with no flags.json passes, unless its code already reads a switch", async () => {
  const world = flagsWorld();
  const none = await cli(main, world, ["flags", "check", "--clone", cloneOf(DECLARED, { "src/index.mjs": "export default {};\n" })]);
  assert.equal(none.code, 1, "the fixture still has a flags.json, whose switches nothing reads");
  const { cloneWith } = await import("./preprod-helpers.mjs");
  world.local.tracked = ["src/index.mjs"];
  const bare = await cli(main, world, ["flags", "check", "--clone", cloneWith({ "src/index.mjs": "export default {};\n" })]);
  assert.equal(bare.code, 0, bare.out);
  assert.match(bare.out, /no flags\.json in/);
  const reads = await cli(main, world, ["flags", "check", "--clone", cloneWith({ "src/index.mjs": READS })]);
  assert.equal(reads.code, 1);
  assert.match(reads.out, /"mp-attendance" is read at src\/index\.mjs:2 but flags\.json does not declare it/);
});

test("actions/flags-check runs the same check from a job, with no credential", () => {
  const action = loadAction(new URL("../../../actions/flags-check/action.yml", import.meta.url));
  const checkout = (dir) => {
    execFileSync("git", ["-C", dir, "init", "-q"]);
    execFileSync("git", ["-C", dir, "add", "."]);
    return dir;
  };
  const sound = runAction(action, { with: { clone: checkout(cloneOf()) }, cwd: process.cwd() });
  assert.equal(sound.code, 0, sound.stderr + sound.stdout);
  assert.match(sound.stdout, /the switches are declared soundly/);
  const cyclic = runAction(action, { with: { clone: checkout(cloneOf({ a: flag({ depends_on: ["b"] }), b: flag({ depends_on: ["a"] }) })) }, cwd: process.cwd() });
  assert.equal(cyclic.code, 1);
  assert.match(cyclic.stdout, /dependency cycle/);
  // The job must be in a checkout: a directory git does not know is refused, not passed.
  const notACheckout = runAction(action, { with: { clone: cloneOf() }, cwd: process.cwd() });
  assert.equal(notACheckout.code, 1);
  assert.match(notACheckout.stdout, /tracked files .* could not be listed/);
});
