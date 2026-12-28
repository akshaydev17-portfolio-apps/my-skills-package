// seed and migrate against a real SQL engine: is the copy the tool loads the database that was
// exported?
//
// wrangler is a stub here too, but one that keeps the pre-prod database in SQLite (node:sqlite,
// foreign keys enforced, as D1 enforces them) and hands out, as the export of the live
// database, a dump that wrangler 4.152.0 really wrote for a local database
// (fixtures/wrangler-d1-dumps.json, which also records what each source database held). So the
// SQL the tool imports runs for real, and the result is compared with the source.
//
// What this does not show: that a remote D1 import behaves as SQLite does here. The stub runs
// the imported file either in one transaction, as wrangler does for a local database, or
// statement by statement, where the export's `PRAGMA defer_foreign_keys` holds for nothing:
// the least a remote import could give. How a remote import really runs a file was not
// observed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";
import { cloneWith, fixtureText, preprodFetch, preprodRun, preprodWorld } from "./preprod-helpers.mjs";

const dumps = JSON.parse(fixtureText("wrangler-d1-dumps.json"));
const T2 = fixtureText("t2.wrangler.jsonc");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";
const TWIN_ID = "22222222-2222-2222-2222-222222222222";
const APP_OBJECTS = "substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 4) <> '_cf_'";

/**
 * wrangler's d1 commands over one SQLite database, the twin. The live database exists only as
 * `dump`, the text its export writes; any other command on it is refused. `afterImport(twin)`
 * runs once the file has loaded, to stand in for an import that reports success and is wrong.
 */
function sqliteWrangler({ dump, oneTransaction = true, afterImport = null }) {
  const twin = new DatabaseSync(":memory:");
  twin.exec("PRAGMA foreign_keys = ON");
  const ran = [];
  const imported = [];
  const failed = (err) => `✘ [ERROR] ${err.message}: SQLITE_ERROR\n`;
  const inTransaction = (work) => {
    twin.exec("BEGIN");
    try {
      const result = work();
      twin.exec("COMMIT");
      return result;
    } catch (err) {
      twin.exec("ROLLBACK");
      throw err;
    }
  };
  const wrangler = (args, opts) => {
    ran.push({ args, env: opts.env });
    const flag = (name) => args[args.indexOf(name) + 1];
    const onTwin = args.includes("--env") && flag("--env") === "preprod";
    if (args[0] === "d1" && args[1] === "export" && args[2] === "demo" && !onTwin) {
      writeFileSync(flag("--output"), dump);
      return { code: 0, stdout: "Done!\n", stderr: "" };
    }
    const database = args[1] === "migrations" ? args[3] : args[2];
    if (database !== "demo-preprod" || !onTwin) return { code: 1, stdout: "", stderr: `the live database is only ever exported; refused: ${args.join(" ")}` };
    if (args[1] === "migrations" && args[2] === "apply") {
      const dir = join(opts.cwd, "migrations");
      twin.exec('CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
      const applied = twin.prepare('SELECT name FROM "d1_migrations"').all().map((r) => r.name);
      try {
        for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql") && !applied.includes(f)).sort()) {
          inTransaction(() => {
            twin.exec(readFileSync(join(dir, file), "utf8"));
            twin.prepare('INSERT INTO "d1_migrations" (name) VALUES (?)').run(file);
          });
        }
      } catch (err) {
        return { code: 1, stdout: "", stderr: failed(err) };
      }
      return { code: 0, stdout: "applied\n", stderr: "" };
    }
    if (args[1] === "execute" && args.includes("--file")) {
      const sql = readFileSync(flag("--file"), "utf8");
      try {
        if (oneTransaction) inTransaction(() => twin.exec(sql));
        else twin.exec(sql);
      } catch (err) {
        return { code: 1, stdout: "", stderr: failed(err) };
      }
      if (flag("--file").endsWith("dump.sql")) {
        imported.push(sql);
        afterImport?.(twin);
      }
      return { code: 0, stdout: "executed\n", stderr: "" };
    }
    if (args[1] === "execute") {
      // The tool joins its own statements with "; "; a table name may hold one too.
      const statements = flag("--command").split(/; (?=SELECT |DROP |PRAGMA )/);
      try {
        const sets = inTransaction(() => statements.map((statement) => ({ results: twin.prepare(statement).all().map((row) => ({ ...row })), success: true, meta: { duration: 0 } })));
        return { code: 0, stdout: `${JSON.stringify(sets, null, 2)}\n`, stderr: "" };
      } catch (err) {
        return { code: 1, stdout: `\n${JSON.stringify({ error: { text: `${err.message}: SQLITE_ERROR` } }, null, 2)}\n`, stderr: "" };
      }
    }
    return { code: 1, stdout: "", stderr: `unexpected wrangler call: ${args.join(" ")}` };
  };
  return { wrangler, twin, ran, imported };
}

/** A repo with T2's config and the fixture's migration files; the twin starts empty. */
function scene(fixture, { stub = {}, extraFiles = {} } = {}) {
  const world = preprodWorld();
  world.site.d1 = [{ uuid: LIVE_ID, name: "demo" }, { uuid: TWIN_ID, name: "demo-preprod" }];
  const s = sqliteWrangler({ dump: fixture.dump, ...stub });
  world.local.wrangler = s.wrangler;
  const cloneDir = cloneWith({ "wrangler.jsonc": T2, ...Object.fromEntries(Object.entries(fixture.migrations).map(([f, sql]) => [`migrations/${f}`, sql])), ...extraFiles });
  return { world, cloneDir, ...s };
}

async function cli(sc, argv) {
  const out = [];
  const code = await main([...argv, "--clone", sc.cloneDir, "--wrangler", "wrangler.jsonc"], {
    fetch: preprodFetch(sc.world.site).fetch, run: preprodRun(sc.world.local).run, log: (l) => out.push(l), error: (l) => out.push(l),
    env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
  });
  return { code, out: out.join("\n") };
}

const rows = (twin, sql) => twin.prepare(sql).all().map((row) => ({ ...row }));
const appTables = (twin) => rows(twin, `SELECT name FROM sqlite_master WHERE type = 'table' AND ${APP_OBJECTS} ORDER BY name`).map((r) => r.name);

/** The twin holds what the source held: tables, rows per table, schema text, sqlite_sequence, and no foreign-key violation. */
function assertIsCopy(twin, fixture) {
  const counts = Object.fromEntries(appTables(twin).map((t) => [t, rows(twin, `SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`)[0].n]));
  assert.deepEqual(counts, fixture.counts, "rows per table equal the source's");
  assert.deepEqual(rows(twin, "PRAGMA foreign_key_check"), [], "no foreign-key violation");
  assert.deepEqual(rows(twin, `SELECT type, name, sql FROM sqlite_master WHERE ${APP_OBJECTS} AND sql IS NOT NULL ORDER BY type, name`), fixture.schema, "every table, index, trigger and view, as the source defines it");
  assert.deepEqual(rows(twin, "SELECT name, seq FROM sqlite_sequence ORDER BY name"), fixture.sequence, "AUTOINCREMENT continues where the source's would");
}

test("seed copies a database whose referenced table was made after the tables that reference it", async () => {
  const fixture = dumps.lateParent;
  assert.ok(fixture.dump.indexOf('INSERT INTO "party"') < fixture.dump.indexOf("CREATE TABLE country"), "the export writes party's rows before the table they reference exists");
  const sc = scene(fixture);
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assertIsCopy(sc.twin, fixture);
  assert.match(r.out, /seeded "demo-preprod" from a copy of prod: 5 table\(s\), 10 row\(s\)/);
  for (const [table, n] of Object.entries(fixture.counts)) assert.match(r.out, new RegExp(`^  ${table}: ${n}$`, "m"));
  const live = sc.ran.filter(({ args }) => !args.includes("--env"));
  assert.deepEqual(live.map(({ args }) => args.slice(0, 3)), [["d1", "export", "demo"]], "the live database is read once, by the export, and never written");
});

test("the copy does not lean on the export's PRAGMA: it loads statement by statement too", async () => {
  for (const name of ["lateParent", "orderLab"]) {
    const sc = scene(dumps[name], { stub: { oneTransaction: false } });
    const r = await cli(sc, ["seed", "--env", "preprod"]);
    assert.equal(r.code, 0, `${name}: ${r.out}`);
    assertIsCopy(sc.twin, dumps[name]);
  }
});

test("seed copies what else depends on order: a unique index a foreign key needs, a trigger, a view, sqlite_sequence", async () => {
  const fixture = dumps.orderLab;
  const sc = scene(fixture);
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assertIsCopy(sc.twin, fixture);
  assert.deepEqual(rows(sc.twin, "SELECT what FROM audit ORDER BY id"), [{ what: "one" }, { what: "two" }, { what: "three" }], "the trigger on pet did not fire for the copied pets");
  assert.deepEqual(rows(sc.twin, "SELECT DISTINCT pets FROM owner"), [{ pets: 0 }], "nor did it count them");
  assert.deepEqual(rows(sc.twin, "SELECT name, length(photo) AS bytes, weight FROM pet ORDER BY id"), [
    { name: "Rex", bytes: 3, weight: 4.5 }, { name: "it's; -- a name", bytes: null, weight: null },
    { name: `INSERT INTO "audit" ("what") VALUES('x');`, bytes: null, weight: 1000 }, { name: "two\nlines", bytes: 0, weight: 0.25 },
  ], "values that look like SQL arrive as values");
  assert.deepEqual(rows(sc.twin, "SELECT pet, owner FROM pet_owners WHERE pet = 'Rex'"), [{ pet: "Rex", owner: "ada" }], "the view works");
  sc.twin.exec("INSERT INTO pet (owner_handle, name) VALUES ('bob', 'Ink')");
  assert.deepEqual(rows(sc.twin, "SELECT id, what FROM audit WHERE id > 3"), [{ id: 6, what: "pet Ink; unweighed" }], "and afterwards the trigger fires, with the next id the source would give");

  const again = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(again.code, 0, again.out);
  assertIsCopy(sc.twin, fixture);
});

test("migrate --env preprod rehearses a new migration on the copy of such a database", async () => {
  const fixture = dumps.lateParent;
  const sc = scene(fixture, { extraFiles: { "migrations/0003_capital.sql": "CREATE TABLE capital (region_code TEXT PRIMARY KEY REFERENCES region(code), name TEXT NOT NULL);\nINSERT INTO capital (region_code, name) VALUES ('KA', 'Bengaluru');\n" } });
  const r = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /3 migration\(s\) pending — refreshing it from prod first/);
  assert.match(r.out, /"demo-preprod": applying 0003_capital\.sql$/m, "the first two came with the copy");
  assert.match(r.out, /applied 1 migration\(s\); 0 foreign-key violations/);
  assert.match(r.out, /capital: \(new\) → 1/);
  assert.match(r.out, /d1_migrations: 2 → 3/);
  assert.match(r.out, /4 table\(s\) unchanged/);
  assert.deepEqual(rows(sc.twin, "PRAGMA foreign_key_check"), []);
});

test("rows that no order can satisfy one by one load in one transaction, and fail loudly where the PRAGMA does not hold", async () => {
  const fixture = dumps.needsDeferral;
  const held = scene(fixture);
  const ok = await cli(held, ["seed", "--env", "preprod"]);
  assert.equal(ok.code, 0, ok.out);
  assertIsCopy(held.twin, fixture);

  const notHeld = scene(fixture, { stub: { oneTransaction: false } });
  const r = await cli(notHeld, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /importing the copy into "demo-preprod" failed/);
  assert.match(r.out, /FOREIGN KEY constraint failed/, "wrangler's own words are shown");
  assert.match(r.out, /"demo-preprod" was emptied again/);
  assert.deepEqual(appTables(notHeld.twin), [], "a half-loaded copy is not left behind");
});

test("a copy that loads but is not the export is refused and emptied", async () => {
  const lost = scene(dumps.lateParent, { stub: { afterImport: (twin) => twin.exec("DELETE FROM house WHERE id = 'TN-LC'") } });
  const r = await cli(lost, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /house has 2 row\(s\), the export has 3/);
  assert.match(r.out, /"demo-preprod" was emptied again/);
  assert.deepEqual(appTables(lost.twin), []);

  const orphaned = scene(dumps.lateParent, { stub: { afterImport: (twin) => twin.exec("PRAGMA foreign_keys = OFF; UPDATE house SET region_code = 'XX' WHERE id = 'TN-LC'; PRAGMA foreign_keys = ON") } });
  const broken = await cli(orphaned, ["seed", "--env", "preprod"]);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /1 foreign-key violation\(s\) in the copy \(in house\)/);
  assert.deepEqual(appTables(orphaned.twin), []);
});

test("a table whose name fits the old LIKE pattern for Cloudflare's own tables is copied, counted and dropped like any other", async () => {
  const sc = scene(dumps.orderLab);
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^  acf_fields: 2$/m);
  assert.match(r.out, /^  odd; name: 2$/m);
});
