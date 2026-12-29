// seed and migrate against a real SQL engine: is the copy the tool loads the database that was
// exported?
//
// wrangler is a stub here too, but one that keeps the pre-prod database in SQLite
// (sqlite-wrangler.mjs) and hands out, as the export of the live database, a dump that wrangler
// 4.152.0 really wrote for a local database (fixtures/wrangler-d1-dumps.json, which also
// records what each source database held). So the SQL the tool imports runs for real, and the
// result is compared with the source.
//
// What this does not show: that a remote D1 import behaves as SQLite does here; see
// sqlite-wrangler.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";
import { cloneWith, fixtureText, noContactColumns, preprodFetch, preprodRun, preprodWorld } from "./preprod-helpers.mjs";
import { rows, sqliteWrangler } from "./sqlite-wrangler.mjs";

const dumps = JSON.parse(fixtureText("wrangler-d1-dumps.json"));
const T2 = fixtureText("t2.wrangler.jsonc");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";
const TWIN_ID = "22222222-2222-2222-2222-222222222222";
const APP_OBJECTS = "substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 4) <> '_cf_'";

/** A repo with T2's config and the fixture's migration files; the twin starts empty. */
function scene(fixture, { stub = {}, extraFiles = {} } = {}) {
  const world = preprodWorld();
  world.site.d1 = [{ uuid: LIVE_ID, name: "demo" }, { uuid: TWIN_ID, name: "demo-preprod" }];
  const s = sqliteWrangler({ dump: fixture.dump, ...stub });
  world.local.wrangler = s.wrangler;
  const cloneDir = cloneWith({ "wrangler.jsonc": T2, ...noContactColumns("demo"), ...Object.fromEntries(Object.entries(fixture.migrations).map(([f, sql]) => [`migrations/${f}`, sql])), ...extraFiles });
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
  assert.equal(r.out, [
    '"demo-preprod": copying prod into it',
    "  counts match: yes",
    'seeded "demo-preprod" from a copy of prod: no foreign-key violation',
    '  contact columns: none declared for "demo" in preprod/contact-columns.json',
    "  contact columns: every other column scanned: no email address found but the owner's and placeholders",
  ].join("\n"), "no count, per table or in total");
  const live = sc.ran.filter(({ args }) => !args.includes("--env"));
  assert.deepEqual(live.map(({ args }) => args.slice(0, 3)), [["d1", "export", "demo"]], "the live database is read once, by the export, and never written");
  // Asked for on a person's own machine, the counts are the source's.
  const shown = await cli(scene(fixture), ["seed", "--env", "preprod", "--counts"]);
  assert.equal(shown.code, 0, shown.out);
  for (const [table, n] of Object.entries(fixture.counts)) assert.match(shown.out, new RegExp(`^    ${table}: ${n}$`, "m"));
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
  assert.match(r.out, /^  applied 1 migration\(s\); no foreign-key violation\n  row counts changed in: capital \(new\), d1_migrations$/m);
  assert.doesNotMatch(r.out, /→|unchanged/, "which tables, never how many rows");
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
  assert.match(r.out, /FOREIGN KEY constraint failed/, "wrangler's reason is shown");
  assert.match(r.out, /"demo-preprod" was emptied again/);
  assert.deepEqual(appTables(notHeld.twin), [], "a half-loaded copy is not left behind");
});

test("a copy that loads but is not the export is refused and emptied", async () => {
  const lost = scene(dumps.lateParent, { stub: { afterImport: (twin) => twin.exec("DELETE FROM house WHERE id = 'TN-LC'") } });
  const r = await cli(lost, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, [
    '"demo-preprod": copying prod into it',
    "  counts match: no",
    'portfolio-app: the copy in "demo-preprod" does not have the export\'s tables and rows; "demo-preprod" was emptied again, so it holds no uncleared copy of prod',
  ].join("\n"), "neither of the two numbers, nor which table");
  assert.deepEqual(appTables(lost.twin), []);
  const shown = await cli(scene(dumps.lateParent, { stub: { afterImport: (twin) => twin.exec("DELETE FROM house WHERE id = 'TN-LC'") } }), ["seed", "--env", "preprod", "--counts"]);
  assert.match(shown.out, /^  counts match: no\n    house: the copy has 2 row\(s\), the export has 3$/m, "asked for on a person's own machine, the two numbers");

  const fewer = scene(dumps.lateParent, { stub: { afterImport: (twin) => twin.exec("DROP TABLE house") } });
  const short = await cli(fewer, ["seed", "--env", "preprod"]);
  assert.equal(short.code, 1);
  assert.equal(short.out.match(/counts match: (?:yes|no)/g).join(), "counts match: no", "a table too few is the same one line");
  assert.doesNotMatch(short.out, /\d/);

  const orphaned = scene(dumps.lateParent, { stub: { afterImport: (twin) => twin.exec("PRAGMA foreign_keys = OFF; UPDATE house SET region_code = 'XX' WHERE id = 'TN-LC'; PRAGMA foreign_keys = ON") } });
  const broken = await cli(orphaned, ["seed", "--env", "preprod"]);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /"demo-preprod" fails the foreign-key check in the copy \(in house\)/);
  assert.doesNotMatch(broken.out, /\d/);
  assert.deepEqual(appTables(orphaned.twin), []);
});

test("a table whose name fits the old LIKE pattern for Cloudflare's own tables is copied, counted and dropped like any other", async () => {
  const sc = scene(dumps.orderLab);
  const r = await cli(sc, ["seed", "--env", "preprod", "--counts"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^    acf_fields: 2$/m);
  assert.match(r.out, /^    odd; name: 2$/m);
});
