// What `seed` and `migrate` put where others can read it: the output of the real commands, run
// as a job runs them.
//
// Each test starts the tool as a process of its own, through the action's own shell line
// (action-runner.mjs) or its command line, with the variables GitHub's runner sets, and reads
// what came out of it: stdout, stderr, the job summary file and the step-output file. wrangler
// is a process too: an `npx` first on PATH that starts wrangler-process.mjs, which keeps the
// databases in SQLite files, runs the tool's SQL for real, and prints lines of figures around
// its results as wrangler does. The Cloudflare API is cloudflare-standin.mjs, preloaded.
//
// Three of the apps' repos are public, so everything asserted absent here would otherwise be
// public: a row count, a number of tables, a size, a duration, a value, a row, statement text.
//
// What this does not show: that GitHub's runner, a remote D1 or the real wrangler behave as the
// stand-ins do. No real database is read and no request leaves the machine.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadAction, runAction } from "./action-runner.mjs";
import { cloneWith, fixtureText, noContactColumns, recorded } from "./preprod-helpers.mjs";

const dumps = JSON.parse(fixtureText("wrangler-d1-dumps.json"));
const T2 = fixtureText("t2.wrangler.jsonc");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";
const TWIN_ID = "22222222-2222-2222-2222-222222222222";
const BOOKMARK = recorded.d1Bookmark.result.bookmark;
const CLI = fileURLToPath(new URL("../skills/portfolio-app/scripts/portfolio-app.mjs", import.meta.url));
const WRANGLER = fileURLToPath(new URL("./wrangler-process.mjs", import.meta.url));
const CLOUDFLARE = new URL("./cloudflare-standin.mjs", import.meta.url).href;
const action = (name) => loadAction(new URL(`../../../actions/${name}/action.yml`, import.meta.url));
const CREDENTIALS = { "cloudflare-api-token": "token-not-for-output", "cloudflare-account-id": "account-not-for-output" };

/** What the stand-in wrangler says around its results, and what the failures below quote: none of it may come out. */
const PLANTED = ["51022", "48213", "104233", "812.44", "12.4", "1532", "beef", "ada@example.com", "Ada Lovelace", "INSERT INTO", "UPDATE people", "VALUES", "rows read", "token-not-for-output", "account-not-for-output"];
/** A failed statement as wrangler quotes it under its reason: a row of the live database. */
const QUOTED_ROW = `\n\n  INSERT INTO "people" ("id","email","name") VALUES(48213,'ada@example.com','Ada Lovelace');\n\n🚣 Executed 51022 queries in 812.44ms (104233 rows read, 51022 rows written)\n`;
const WITHHELD = "wrangler's output is withheld, since it can quote rows and figures about them: to see it, repeat the step on a local database on your own machine (the README's `seed` section says how)";
const EMPTIED = '"demo-preprod" was emptied again, so it holds no uncleared copy of prod';

/**
 * A job's surroundings: a checkout with T2's config and the fixture's migration files, a
 * directory for the stand-in wrangler with the twin empty, and the environment of a step on
 * GitHub's runner. `live` is SQL that makes the live database, for `migrate --env production`.
 */
function scene({ fixture = dumps.lateParent, plan = {}, extraFiles = {}, live = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "portfolio-app-quiet-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "home"));
  writeFileSync(join(dir, "bin", "npx"), `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${WRANGLER}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ dump: fixture.dump, live: live !== null, ...plan }));
  if (live !== null) {
    const db = new DatabaseSync(join(dir, "live.sqlite"));
    db.exec(live);
    db.close();
  }
  const files = { summary: join(dir, "summary.md"), output: join(dir, "output.txt") };
  for (const file of Object.values(files)) writeFileSync(file, "");
  const cloneDir = cloneWith({ "wrangler.jsonc": T2, ...noContactColumns("demo"), ...Object.fromEntries(Object.entries(fixture.migrations).map(([f, sql]) => [`migrations/${f}`, sql])), ...extraFiles });
  // A home with no config in it, so nothing of this machine's is read.
  const machine = { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: join(dir, "home"), WRANGLER_STANDIN: dir, CLOUDFLARE_STANDIN: JSON.stringify({ [LIVE_ID]: "demo", [TWIN_ID]: "demo-preprod" }) };
  const runner = { ...machine, GITHUB_ACTIONS: "true", CI: "true", GITHUB_STEP_SUMMARY: files.summary, GITHUB_OUTPUT: files.output };
  return { dir, cloneDir, files, machine, runner };
}

/** What a run left where it can be read, and the commands wrangler was given. */
function outcome(sc, { status, stdout, stderr }) {
  const summary = readFileSync(sc.files.summary, "utf8");
  const output = readFileSync(sc.files.output, "utf8");
  const log = join(sc.dir, "calls.jsonl");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { code: status, stdout, stderr, summary, output, everything: [stdout, stderr, summary, output].join("\n"), calls };
}

/** A step that `uses:` the action, on the runner. */
function job(sc, name, given = {}) {
  const r = runAction(action(name), { with: { clone: sc.cloneDir, wrangler: "wrangler.jsonc", ...CREDENTIALS, ...given }, cwd: sc.dir, baseEnv: sc.runner, preload: CLOUDFLARE, github: { repository: "owner/demo" } });
  return outcome(sc, { status: r.code, stdout: r.stdout, stderr: r.stderr });
}

/** The command line, as a person types it (`env` is the machine's) or as a workflow step runs it (the runner's). */
function commandLine(sc, argv, env) {
  return outcome(sc, spawnSync(process.execPath, [CLI, ...argv, "--clone", sc.cloneDir, "--wrangler", "wrangler.jsonc"], {
    cwd: sc.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, CLOUDFLARE_API_TOKEN: CREDENTIALS["cloudflare-api-token"], CLOUDFLARE_ACCOUNT_ID: CREDENTIALS["cloudflare-account-id"], NODE_OPTIONS: `--import=${CLOUDFLARE}` },
  }));
}

/** `{ table: rows }` of a stand-in database, read after the run. */
function held(sc, file = "twin.sqlite") {
  const db = new DatabaseSync(join(sc.dir, file));
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name").all().map((r) => r.name);
    return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`).get().n]));
  } finally {
    db.close();
  }
}

/** The numbers a job's output may hold. None says anything about the rows: each is the repo's own, a process's, or a point to restore to. */
const NOT_ABOUT_THE_DATA = [
  /\(exit \d+\)/g, // a child process's exit code
  /\b\d{4}_[\w-]+\.sql\b/g, // a migration file of the repo
  /\b\d+ migration\(s\)/g, // how many of those files
  /\bd1_migrations\b/g, // a table's name
  /\bwrangler d1 /g, // the command that failed
  /\[code: \d+\]/g, // D1's code for a kind of error
  new RegExp(`restore point\\): ${BOOKMARK}`, "g"),
];

/** Nothing planted came out, no digit is left once the numbers above are set aside, and nothing was written beside the log. */
function assertNoFigure(r) {
  for (const planted of PLANTED) assert.ok(!r.everything.includes(planted), `"${planted}" came out:\n${r.everything}`);
  const rest = NOT_ABOUT_THE_DATA.reduce((text, known) => text.replace(known, ""), r.everything);
  assert.doesNotMatch(rest, /\d/, `a number that is not one of the known kinds:\n${r.everything}`);
  assert.equal(r.summary, "", "nothing is written to the job summary");
  assert.equal(r.output, "", "nor to the step's outputs");
}

/** The lines about the comparison of counts, wherever they were printed. */
const countsLines = (r) => r.everything.split("\n").filter((line) => /counts match/.test(line));

test("the seed action, when the copy is the export: one line, `counts match: yes`, and no number anywhere", () => {
  const sc = scene();
  const r = job(sc, "seed");
  assert.equal(r.code, 0, r.everything);
  assert.equal(r.stdout, [
    '"demo-preprod": copying prod into it',
    "  counts match: yes",
    'seeded "demo-preprod" from a copy of prod: no foreign-key violation',
    '  contact columns: none declared for "demo" in preprod/contact-columns.json',
    "  contact columns: every other column scanned: no email address found but the owner's and placeholders",
    "",
  ].join("\n"));
  assert.equal(r.stderr, "", "what wrangler printed while it worked, on either stream, is not passed on");
  assert.deepEqual(countsLines(r), ["  counts match: yes"]);
  assertNoFigure(r);
  assert.deepEqual(held(sc), dumps.lateParent.counts, "and the line is true: the twin holds the source's rows, table for table");
});

test("the seed action, when the copy is not the export: one line, `counts match: no`, the step fails, and neither number is printed", () => {
  for (const [what, afterImport] of [["a row too few", "DELETE FROM house WHERE id = 'TN-LC'"], ["a row too many", "INSERT INTO region (code, country, name) VALUES ('KL', 'IN', 'Kerala')"], ["a table too few", "DROP TABLE house"], ["a table too many", "CREATE TABLE extra (id INTEGER PRIMARY KEY)"]]) {
    const sc = scene({ plan: { afterImport } });
    const r = job(sc, "seed");
    assert.equal(r.code, 1, what);
    assert.equal(r.stdout, '"demo-preprod": copying prod into it\n  counts match: no\n', what);
    assert.equal(r.stderr, `portfolio-app: the copy in "demo-preprod" does not have the export's tables and rows; ${EMPTIED}\n`, what);
    assert.deepEqual(countsLines(r), ["  counts match: no"], what);
    assertNoFigure(r);
    assert.deepEqual(held(sc), {}, `${what}: the copy is not kept`);
  }
});

test("a wrangler call of the copy that fails with figures and a row in its message: the reason with each number as #, or nothing", () => {
  const apiPath = `/accounts/${CREDENTIALS["cloudflare-account-id"]}/d1/database/${TWIN_ID}/query`;
  const cases = [
    { what: "the import",
      fail: { when: "execute demo-preprod --yes --file \\S*dump\\.sql", stderr: `✘ [ERROR] UNIQUE constraint failed: people.id at row 48213 of 51022 (12.4 MB read): SQLITE_CONSTRAINT [code: 7500]${QUOTED_ROW}` },
      stderr: [`portfolio-app: importing the copy into "demo-preprod" failed (exit 1); ${EMPTIED}`, "  wrangler's reason:", "    [ERROR] UNIQUE constraint failed: people.id at row # of # (# MB read): SQLITE_CONSTRAINT"],
      counts: [] },
    { what: "the export, with no reason in a form the tool knows",
      fail: { when: "^d1 export demo ", stdout: "🌀 Exported 51022 rows (12.4 MB) before it stopped\n", stderr: `✘ [ERROR] export stopped after 812.44ms at row 48213${QUOTED_ROW}` },
      stderr: ["portfolio-app: wrangler d1 export of the live database failed (exit 1)", `  ${WITHHELD}`],
      counts: [] },
    { what: "the query that counts the copy",
      fail: { when: "count\\(\\*\\)", stdout: `${JSON.stringify({ error: { text: `A request to the Cloudflare API (${apiPath}) failed.`, notes: [{ text: "too many rows read: 104233 of 51022, last 'ada@example.com': SQLITE_ERROR [code: 7500]" }] } }, null, 2)}\n` },
      stderr: [`portfolio-app: wrangler d1 execute on "demo-preprod" failed (${WITHHELD}); ${EMPTIED}`],
      counts: [] },
    { what: "the app's after-seed.sql",
      extraFiles: { "preprod/after-seed.sql": "UPDATE region SET name = name;\n" },
      fail: { when: "--file \\S*after-seed\\.sql", stderr: `✘ [ERROR] near "ada@example.com": syntax error at offset 1532 in row 48213: SQLITE_ERROR\n\n  UPDATE people SET email = 'ada@example.com' WHERE id = 48213;\n` },
      stderr: [`portfolio-app: preprod/after-seed.sql failed on "demo-preprod" (exit 1); ${EMPTIED}`, "  wrangler's reason:", '    [ERROR] near "…": syntax error at offset # in row #: SQLITE_ERROR'],
      counts: ["  counts match: yes"] },
    { what: "the scan for addresses",
      fail: { when: "--file \\S*scan\\.sql", stderr: `✘ [ERROR] A request to the Cloudflare API (${apiPath.replace("query", "import")}) failed.\n\n  statement 48213 of 51022 took too long: 812.44ms [code: 7500]${QUOTED_ROW}` },
      stderr: [`portfolio-app: scanning the columns of "demo-preprod" for email addresses failed (exit 1); ${EMPTIED}`, "  wrangler's reason:", "    [ERROR] statement # of # took too long: # [code: 7500]"],
      counts: ["  counts match: yes"] },
  ];
  for (const { what, fail, extraFiles = {}, stderr, counts } of cases) {
    const sc = scene({ plan: { fail: [fail] }, extraFiles });
    const r = job(sc, "seed");
    assert.equal(r.code, 1, what);
    assert.equal(r.stderr, `${stderr.join("\n")}\n`, what);
    assert.deepEqual(countsLines(r), counts, `${what}: the comparison is reported once where it was made, and not at all where it was not reached`);
    assertNoFigure(r);
    assert.deepEqual(held(sc), {}, `${what}: the twin is left empty`);
  }
});

test("the migrate action in pre-prod: the same one line for the copy, then which tables' row counts the migration changed, never a count", () => {
  const capital = { "migrations/0003_capital.sql": "CREATE TABLE capital (region_code TEXT PRIMARY KEY REFERENCES region(code), name TEXT NOT NULL);\nINSERT INTO capital (region_code, name) VALUES ('KA', 'Bengaluru');\n" };
  const sc = scene({ extraFiles: capital });
  const r = job(sc, "migrate", { env: "preprod" });
  assert.equal(r.code, 0, r.everything);
  assert.equal(r.stdout, [
    `"demo-preprod": 3 migration(s) pending — refreshing it from prod first, so they run on today's data`,
    '"demo-preprod": copying prod into it',
    "  counts match: yes",
    'seeded "demo-preprod" from a copy of prod: no foreign-key violation',
    '  contact columns: none declared for "demo" in preprod/contact-columns.json',
    "  contact columns: every other column scanned: no email address found but the owner's and placeholders",
    '"demo-preprod": applying 0003_capital.sql',
    `  Time Travel bookmark before the migration (restore point): ${BOOKMARK}`,
    "  after the migration, contact columns: every other column scanned: no email address found but the owner's and placeholders",
    "  applied 1 migration(s); no foreign-key violation",
    "  row counts changed in: capital (new), d1_migrations",
    "preprod: 1 migration(s) applied",
    "",
  ].join("\n"));
  assert.equal(r.stderr, "");
  assert.deepEqual(countsLines(r), ["  counts match: yes"]);
  assertNoFigure(r);
  assert.deepEqual(held(sc), { ...dumps.lateParent.counts, capital: 1, d1_migrations: 3 });

  // A migration that fails on the copy: wrangler names the file, gives D1's reason and quotes the statement.
  const failing = scene({ extraFiles: capital, plan: { fail: [{ when: "^d1 migrations apply demo-preprod", stdout: "Migrations to be applied:\n│ 0003_capital.sql │\n",
    stderr: `✘ [ERROR] Migration 0003_capital.sql failed with the following errors:\n\n✘ [ERROR] A request to the Cloudflare API (/accounts/${CREDENTIALS["cloudflare-account-id"]}/d1/database/${TWIN_ID}/query) failed.\n\n  UNIQUE constraint failed: capital.region_code (row 48213 of 51022): SQLITE_CONSTRAINT [code: 7500]${QUOTED_ROW}` }] } });
  const failed = job(failing, "migrate", { env: "preprod" });
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, [
    'portfolio-app: wrangler d1 migrations apply on "demo-preprod" failed (exit 1)',
    "  wrangler's reason:",
    "    [ERROR] Migration 0003_capital.sql failed",
    "    [ERROR] UNIQUE constraint failed: capital.region_code (row # of #): SQLITE_CONSTRAINT",
    "",
  ].join("\n"));
  assert.deepEqual(countsLines(failed), ["  counts match: yes"]);
  assertNoFigure(failed);
});

test("the migrate action in production prints no row count of the live database, applied or failed", () => {
  const fixture = { dump: "", migrations: { "0001_init.sql": "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\n", "0002_notes.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);\nINSERT INTO notes (body) SELECT name FROM people;\nDELETE FROM people WHERE id = 3;\n" } };
  const live = `CREATE TABLE "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');
    CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO people (name) VALUES ('Ada Lovelace'), ('Grace'), ('Edsger');
    CREATE TABLE places (id INTEGER PRIMARY KEY);
    INSERT INTO places DEFAULT VALUES;`;
  const sc = scene({ fixture, live });
  const r = job(sc, "migrate", { env: "production" });
  assert.equal(r.code, 0, r.everything);
  assert.equal(r.stdout, [
    '"demo": applying 0002_notes.sql',
    `  Time Travel bookmark before the migration (restore point): ${BOOKMARK}`,
    "  applied 1 migration(s); no foreign-key violation",
    "  row counts changed in: d1_migrations, notes (new), people",
    "production: 1 migration(s) applied",
    "",
  ].join("\n"));
  assert.equal(r.stderr, "");
  assertNoFigure(r);
  assert.deepEqual(held(sc, "live.sqlite"), { d1_migrations: 2, notes: 3, people: 2, places: 1 }, "the counts did change, by these numbers");
  assert.ok(r.calls.every((args) => !args.includes("--env")), "the live database, and no other");

  const failing = scene({ fixture, live, plan: { fail: [{ when: "^d1 migrations apply demo ", stderr: `✘ [ERROR] Migration 0002_notes.sql failed with the following errors:\n\n✘ [ERROR] NOT NULL constraint failed: notes.body in row 48213 of 51022: SQLITE_CONSTRAINT [code: 7500]${QUOTED_ROW}` }] } });
  const failed = job(failing, "migrate", { env: "production" });
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, [
    'portfolio-app: wrangler d1 migrations apply on "demo" failed (exit 1)',
    "  wrangler's reason:",
    "    [ERROR] Migration 0002_notes.sql failed",
    "    [ERROR] NOT NULL constraint failed: notes.body in row # of #: SQLITE_CONSTRAINT",
    "",
  ].join("\n"));
  assertNoFigure(failed);

  // A query of the tool's own that D1 refuses, with a figure in what D1 says.
  const refused = scene({ fixture, live, plan: { fail: [{ when: "PRAGMA foreign_key_check", stdout: `${JSON.stringify({ error: { text: `A request to the Cloudflare API (/accounts/${CREDENTIALS["cloudflare-account-id"]}/d1/database/${LIVE_ID}/query) failed.`, notes: [{ text: "the database gave up after 104233 rows: SQLITE_ERROR [code: 7500]" }] } }, null, 2)}\n` }] } });
  const stopped = job(refused, "migrate", { env: "production" });
  assert.equal(stopped.code, 1);
  assert.equal(stopped.stderr, 'portfolio-app: wrangler d1 execute on "demo" failed: [ERROR] the database gave up after # rows: SQLITE_ERROR\n');
  assertNoFigure(stopped);
});

test("--counts prints the row counts on a person's own machine, and is refused in a job before anything runs", () => {
  // On a runner, however the flag arrives: as a step of the workflow, or as an input handed to the action's command.
  for (const [what, run] of [
    ["seed --counts as a workflow step", (sc) => commandLine(sc, ["seed", "--env", "preprod", "--counts"], sc.runner)],
    ["migrate --counts as a workflow step", (sc) => commandLine(sc, ["migrate", "--env", "production", "--counts"], sc.runner)],
    ["with GITHUB_ACTIONS alone", (sc) => commandLine(sc, ["seed", "--env", "preprod", "--counts"], { ...sc.machine, GITHUB_ACTIONS: "true" })],
    ["with CI alone", (sc) => commandLine(sc, ["seed", "--env", "preprod", "--counts"], { ...sc.machine, CI: "1" })],
    ["as INPUT_COUNTS of the seed action", (sc) => { sc.runner.INPUT_COUNTS = "true"; return job(sc, "seed"); }],
    ["as INPUT_COUNTS of the migrate action", (sc) => { sc.runner.INPUT_COUNTS = "true"; return job(sc, "migrate", { env: "preprod" }); }],
    ["as INPUT_COUNTS where no CI variable is set", (sc) => commandLine(sc, ["action", "seed"], { ...sc.machine, INPUT_ENV: "preprod", INPUT_COUNTS: "true" })],
  ]) {
    const sc = scene();
    const r = run(sc);
    assert.equal(r.code, 2, `${what}: ${r.everything}`);
    assert.match(r.stderr, /^portfolio-app: (?:--counts prints row counts, and a job's log, summary and artifacts can be read by others: it is for your own machine and is refused in CI \((?:GITHUB_ACTIONS|CI) is set\)|an action never prints row counts: a job's log, summary and artifacts can be read by others; --counts is for your own machine)$/m, what);
    assert.deepEqual(r.calls, [], `${what}: wrangler was not started`);
    assert.equal(r.stdout, "", what);
  }

  // At a person's own machine: no CI variable, and the flag typed.
  const sc = scene({ extraFiles: { "migrations/0003_capital.sql": "CREATE TABLE capital (region_code TEXT PRIMARY KEY REFERENCES region(code), name TEXT NOT NULL);\nINSERT INTO capital (region_code, name) VALUES ('KA', 'Bengaluru');\n" } });
  const seeded = commandLine(sc, ["seed", "--env", "preprod", "--counts"], sc.machine);
  assert.equal(seeded.code, 0, seeded.everything);
  assert.match(seeded.stdout, /^  counts match: yes$/m);
  assert.match(seeded.stdout, new RegExp(`^  rows per table \\(--counts\\):\\n${Object.entries(dumps.lateParent.counts).map(([table, n]) => `    ${table}: ${n}`).join("\\n")}$`, "m"));
  const migrated = commandLine(sc, ["migrate", "--env", "preprod", "--counts"], sc.machine);
  assert.equal(migrated.code, 0, migrated.everything);
  assert.match(migrated.stdout, /^  row counts changed in: capital \(new\), d1_migrations\n  rows per table, before → after \(--counts\):\n    capital: \(new\) → 1\n    d1_migrations: 2 → 3$/m);

  // Without the flag the same machine prints what a job prints.
  const quiet = commandLine(scene(), ["seed", "--env", "preprod"], sc.machine);
  assert.equal(quiet.code, 0, quiet.everything);
  assert.doesNotMatch(quiet.stdout, /\d/);

  const lost = scene({ plan: { afterImport: "DELETE FROM house WHERE id = 'TN-LC'" } });
  const shown = commandLine(lost, ["seed", "--env", "preprod", "--counts"], lost.machine);
  assert.equal(shown.code, 1);
  assert.match(shown.stdout, /^  counts match: no\n    house: the copy has 2 row\(s\), the export has 3$/m, "which table, and the two numbers, for the person who asked");
});
