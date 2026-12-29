// migrate and seed: the order of the wrangler commands, what is printed and what is
// withheld. What the two commands print as processes of their own, on stdout, on stderr and
// into the job's summary, is preprod-quiet-output.test.mjs. wrangler itself is a stub here that keeps a few databases in memory and answers
// in the shapes wrangler 4.152.0 printed for a local database (fixtures/wrangler-d1-lab.json),
// except a refused query, whose remote shape is read from wrangler's source (remoteD1Error).
// So these show the order and content of the commands, not that wrangler or D1 behave as the
// stub does. Whether the SQL the tool imports loads at all is preprod-seed-copy.test.mjs, which
// runs it in SQLite. The same flow was run, during development, with the real wrangler on
// local databases (see the README's research notes); it has never run against a remote one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { countSql, parseWranglerJson, seedPair } from "../skills/portfolio-app/scripts/lib/data.mjs";
import { parseJsonc } from "../skills/portfolio-app/scripts/lib/wrangler-config.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";
import { cloneWith, fixtureText, noContactColumns, preprodFetch, preprodRun, preprodWorld, recorded, remoteD1Error } from "./preprod-helpers.mjs";

const lab = JSON.parse(fixtureText("wrangler-d1-lab.json"));
const T2 = fixtureText("t2.wrangler.jsonc");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";
const TWIN_ID = "22222222-2222-2222-2222-222222222222";
const ROW = "a-row-value-not-for-output";

/** wrangler's `--json` answer for a list of result sets, in the recorded shape. */
const jsonAnswer = (...sets) => ({ code: 0, stderr: "", stdout: `\n${JSON.stringify(sets.map((results) => ({ ...parseWranglerJson(lab.executeRows.stdout)[0], results })), null, 2)}\n` });

/** A stub database as a dump in the export's shape: each table's CREATE and rows, then the views. */
const dumpOf = (db) => ["PRAGMA defer_foreign_keys=TRUE;",
  ...Object.entries(db.tables).flatMap(([name, n]) => [`CREATE TABLE ${name} (v);`, ...Array.from({ length: n }, (_, i) => `INSERT INTO "${name}" ("v") VALUES(${name === "d1_migrations" ? `'${db.migrations[i]}'` : i});`)]),
  ...db.views.map((name) => `CREATE VIEW ${name} AS SELECT 1;`)].join("\n");

/** The stub database an imported dump makes. */
function loadDump(sql) {
  const db = { tables: {}, views: [], migrations: null };
  for (const line of sql.split("\n")) {
    const [, table] = /^CREATE TABLE (\S+) /.exec(line) ?? [];
    const [, into, value] = /^INSERT INTO "([^"]+)" \("v"\) VALUES\('?([^')]*)'?\);$/.exec(line) ?? [];
    const [, view] = /^CREATE VIEW (\S+) /.exec(line) ?? [];
    if (table) db.tables[table] = 0;
    if (table === "d1_migrations") db.migrations = [];
    if (into) db.tables[into] += 1;
    if (into === "d1_migrations") db.migrations.push(value);
    if (view) db.views.push(view);
  }
  return db;
}

/**
 * An in-memory wrangler for the d1 commands the tool runs. `dbs` maps a database name to
 * `{ tables: { name: rows }, views: [], migrations: [files] | null }`. `violations` is what
 * `PRAGMA foreign_key_check` answers, or a function of how many times it was asked before.
 */
function wranglerStub(dbs, { files, failImport = false, failAfterSeed = false, failScan = false, failDropOf = null, failQuery = null, violations = [] } = {}) {
  const ran = [];
  let checks = 0;
  const wrangler = (args, opts) => {
    ran.push({ args, env: opts.env, cwd: opts.cwd });
    const flag = (name) => args[args.indexOf(name) + 1];
    const db = dbs[args[2]] ?? dbs[args[3]];
    if (args[0] === "d1" && args[1] === "migrations" && args[2] === "apply") {
      const target = dbs[args[3]];
      target.migrations ??= [];
      target.tables.d1_migrations = 0;
      for (const file of files.filter((f) => !target.migrations.includes(f))) {
        target.migrations.push(file);
        if (file.includes("notes")) target.tables.notes = 0;
      }
      target.tables.d1_migrations = target.migrations.length;
      return { code: 0, stdout: lab.migrationsApply.stdout, stderr: "" };
    }
    if (args[0] === "d1" && args[1] === "export") {
      writeFileSync(flag("--output"), dumpOf(db));
      return { code: 0, stdout: lab.export.stdout, stderr: "" };
    }
    if (args[0] === "d1" && args[1] === "execute" && args.includes("--file")) {
      const file = flag("--file");
      if (file.endsWith("after-seed.sql")) {
        if (failAfterSeed) return { code: 1, stdout: "", stderr: "✘ [ERROR] no such column: nickname: SQLITE_ERROR" };
        db.afterSeed = readFileSync(file, "utf8");
        return { code: 0, stdout: lab.executeFile.stdout, stderr: "" };
      }
      // The scan's file: one statement for each table, which leaves that table's row of the answer.
      if (file.endsWith("scan.sql")) {
        if (failScan) return { code: 1, stdout: "", stderr: "✘ [ERROR] no such column: v: SQLITE_ERROR" };
        db.scan = [...readFileSync(file, "utf8").matchAll(/^INSERT INTO "_portfolio_app_contact_scan" \(name, part, flags\) SELECT '([^']+)', 0, /gm)].map(([, name]) => name);
        return { code: 0, stdout: lab.executeFile.stdout, stderr: "" };
      }
      // An import that fails may quote the statement it failed on: that is a row of real data.
      if (failImport) {
        const reason = failImport === "no reason" ? "import stopped" : "UNIQUE constraint failed: people.id: SQLITE_CONSTRAINT";
        return { code: 1, stdout: "", stderr: `\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m ${reason}\n\n  INSERT INTO "people" ("v") VALUES('Ada\n${ROW}')\n\n  POST /accounts/${ACCOUNT}/d1/database/22222222-2222-2222-2222-222222222222/import, Bearer ${opts.env.CLOUDFLARE_API_TOKEN}\n` };
      }
      Object.assign(db, loadDump(readFileSync(file, "utf8")), { afterSeed: undefined });
      return { code: 0, stdout: lab.executeFile.stdout, stderr: "" };
    }
    if (args[0] === "d1" && args[1] === "execute") {
      const sql = flag("--command");
      if (failQuery?.test(sql)) return remoteD1Error("D1 says no: SQLITE_ERROR");
      if (/^SELECT name FROM "d1_migrations"$/.test(sql)) return db.migrations ? jsonAnswer(db.migrations.map((name) => ({ name }))) : remoteD1Error("no such table: d1_migrations: SQLITE_ERROR");
      const oneTable = /^SELECT name FROM sqlite_master WHERE type = 'table' AND name = '([^']+)'$/.exec(sql);
      if (oneTable) return jsonAnswer(oneTable[1] in db.tables ? [{ name: oneTable[1] }] : []);
      if (/FROM sqlite_master/.test(sql)) return jsonAnswer([...Object.keys(db.tables).sort().map((name) => ({ type: "table", name })), ...db.views.map((name) => ({ type: "view", name }))]);
      if (/count\(\*\)/.test(sql)) {
        const statements = sql.split("; ").map((s) => s.split(" UNION ALL "));
        // Seen with wrangler 4.152.0 on a local database: 5 terms run, 6 do not.
        if (statements.some((terms) => terms.length > 5)) return remoteD1Error("too many terms in compound SELECT: SQLITE_ERROR");
        return jsonAnswer(...statements.map((terms) => terms.map((term) => {
          const name = /^SELECT '([^']+)' AS name, count\(\*\) AS n FROM "\1"$/.exec(term)[1];
          return { name, n: db.tables[name] };
        })));
      }
      if (/^PRAGMA defer_foreign_keys = on; DROP /.test(sql)) {
        if (failDropOf in db.tables) return { code: 1, stdout: "", stderr: "drop refused" };
        Object.assign(db, { tables: {}, views: [], migrations: null });
        return jsonAnswer([], []);
      }
      // Every table of the stub has the one column `v`, and none of its rows holds an address.
      if (/^PRAGMA table_xinfo\(/.test(sql)) return jsonAnswer(...sql.split("; ").map(() => [{ cid: 0, name: "v", type: "", notnull: 0, dflt_value: null, pk: 0, hidden: 0 }]));
      if (sql === 'SELECT name, part, flags FROM "_portfolio_app_contact_scan"; DROP TABLE "_portfolio_app_contact_scan"') return jsonAnswer((db.scan ?? []).map((name) => ({ name, part: 0, flags: "0" })), []);
      if (sql === "PRAGMA foreign_key_check") return jsonAnswer(typeof violations === "function" ? violations(checks++) : violations);
    }
    return { code: 1, stdout: "", stderr: `unexpected wrangler call: ${args.join(" ")}` };
  };
  return { wrangler, ran };
}

/** A repo with T2's config, the given migration files, prod at `prodMigrations`, and the twin as given. */
function scene({ files = ["0001_init.sql", "0002_notes.sql"], prodMigrations = ["0001_init.sql"], twin = { tables: {}, views: [], migrations: null }, extraFiles = {}, stub = {} } = {}) {
  const world = preprodWorld();
  world.site.d1 = [{ uuid: LIVE_ID, name: "demo" }, { uuid: TWIN_ID, name: "demo-preprod" }];
  const dbs = { demo: { tables: { people: 3, d1_migrations: prodMigrations.length }, views: ["people_names"], migrations: [...prodMigrations] }, "demo-preprod": twin };
  const s = wranglerStub(dbs, { files, ...stub });
  world.local.wrangler = s.wrangler;
  const cloneDir = cloneWith({ "wrangler.jsonc": T2, ...noContactColumns("demo"), ...Object.fromEntries(files.map((f) => [`migrations/${f}`, "-- sql\n"])), ...extraFiles });
  return { world, dbs, ran: s.ran, cloneDir };
}

async function cli(sc, argv, env = { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }) {
  const http = preprodFetch(sc.world.site);
  const proc = preprodRun(sc.world.local);
  const out = [];
  const code = await main([...argv, "--clone", sc.cloneDir, "--wrangler", "wrangler.jsonc"], { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env });
  return { code, out: out.join("\n"), http, proc };
}
const d1 = (ran) => ran.map(({ args }) => {
  const env = args.includes("--env") ? " [env preprod]" : "";
  if (args[1] === "migrations") return `apply ${args[3]}${env}`;
  if (args[1] === "export") return `export ${args[2]}${env}`;
  if (args.includes("--file")) return `file ${args[2]}${env}`;
  return `sql ${args[2]}${env}`;
});

test("parseWranglerJson reads what wrangler really printed, for rows and for an error", () => {
  assert.deepEqual(parseWranglerJson(lab.executeRows.stdout)[0].results, [{ name: "0001_init.sql" }]);
  assert.equal(parseWranglerJson(lab.executeTwoStatements.stdout).length, 2);
  assert.match(parseWranglerJson(lab.executeNoTable.stdout).error.text, /no such table: d1_migrations/);
  assert.equal(lab.executeNoTable.code, 1);
  assert.deepEqual(parseWranglerJson(lab.foreignKeyCheckClean.stdout)[0].results, []);
  assert.throws(() => parseWranglerJson(lab.migrationsApply.stdout.replace(/[[{]/g, "")), /no JSON/);
});

test("countSql counts up to five tables in one statement and quotes awkward names", () => {
  assert.equal(countSql(["a", 'we"ird', "o'k"]), `SELECT 'a' AS name, count(*) AS n FROM "a" UNION ALL SELECT 'we"ird' AS name, count(*) AS n FROM "we""ird" UNION ALL SELECT 'o''k' AS name, count(*) AS n FROM "o'k"`);
});

test("migrate and seed count a database with more tables than one compound SELECT may have", async () => {
  const sc = scene();
  const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${String(i).padStart(2, "0")}`, i]));
  Object.assign(sc.dbs.demo.tables, many);
  const migrated = await cli(sc, ["migrate", "--env", "production"]);
  assert.equal(migrated.code, 0, migrated.out);
  assert.match(migrated.out, /^  row counts changed in: d1_migrations, notes \(new\)$/m, "the 11 and people were counted too, and did not change");
  const seeded = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(seeded.code, 0, seeded.out);
  assert.match(seeded.out, /^  counts match: yes$/m, "all 14 tables were counted and compared");
  for (const [table, n] of Object.entries(many)) assert.doesNotMatch(seeded.out, new RegExp(`${table}: ${n}$`, "m"));
  // On a person's own machine, asked for: the counts themselves.
  const shown = await cli(sc, ["seed", "--env", "preprod", "--counts"]);
  assert.equal(shown.code, 0, shown.out);
  for (const [table, n] of Object.entries(many)) assert.match(shown.out, new RegExp(`^    ${table}: ${n}$`, "m"));
});

test("migrate --env production: bookmark, apply, foreign-key check, which tables changed — on the live database, token in the child's environment", async () => {
  const sc = scene();
  const r = await cli(sc, ["migrate", "--env", "production"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(d1(sc.ran), ["sql demo", "sql demo", "sql demo", "sql demo", "apply demo", "sql demo", "sql demo", "sql demo"]);
  assert.match(r.out, /"demo": applying 0002_notes\.sql/);
  assert.match(r.out, new RegExp(`Time Travel bookmark before the migration \\(restore point\\): ${recorded.d1Bookmark.result.bookmark}`));
  assert.match(r.out, /^  applied 1 migration\(s\); no foreign-key violation\n  row counts changed in: d1_migrations, notes \(new\)$/m);
  assert.doesNotMatch(r.out, /→|people/, "no row count of the live database, and no table that did not change");
  const shown = await cli(scene(), ["migrate", "--env", "production", "--counts"]);
  assert.match(shown.out, /^  rows per table, before → after \(--counts\):\n    d1_migrations: 1 → 2\n    notes: \(new\) → 0$/m, "asked for, on a person's own machine");
  for (const call of sc.ran) {
    assert.ok(call.args.includes("--remote") && !call.args.includes("--local") && !call.args.includes("--env"));
    assert.ok(call.args.includes(`wrangler@4.152.0`) === false && !call.args.join(" ").includes(DEPLOY_TOKEN), "the token is never an argument");
    assert.equal(call.env.CLOUDFLARE_API_TOKEN, DEPLOY_TOKEN);
  }
  assert.ok(r.proc.calls.every((c) => c.cmd === "npx" && c.args[1] === "wrangler@4.152.0"), "one pinned wrangler, and no keychain read in a deploy job");
  assert.ok(r.http.calls.every((c) => c.method === "GET" && c.token === "deploy"));
  assert.ok(!r.out.includes(DEPLOY_TOKEN));
});

test("migrate --env preprod with a pending migration seeds from prod first, then applies only what prod lacks", async () => {
  const sc = scene();
  const r = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  const steps = d1(sc.ran);
  assert.deepEqual(steps.slice(0, 5), ["sql demo-preprod [env preprod]", "export demo", "sql demo-preprod [env preprod]", "file demo-preprod [env preprod]", "sql demo-preprod [env preprod]"],
    "pending check on the twin; export of the LIVE database without --env; then the twin only");
  assert.equal(steps.filter((s) => s === "export demo").length, 1);
  assert.ok(steps.every((s) => s === "export demo" || s.endsWith("[env preprod]")), "nothing but the export touches the live database");
  assert.match(r.out, /2 migration\(s\) pending — refreshing it from prod first/);
  assert.match(r.out, /"demo-preprod": applying 0002_notes\.sql/, "0001 came with the copy; only 0002 is left");
  assert.deepEqual(sc.dbs["demo-preprod"].migrations, ["0001_init.sql", "0002_notes.sql"]);
  assert.deepEqual(sc.dbs.demo.migrations, ["0001_init.sql"], "prod is not migrated by a pre-prod run");
});

test("migrate on an empty database, one with no migrations table, seeds the twin and applies every migration", async () => {
  const sc = scene({ prodMigrations: [] });
  Object.assign(sc.dbs.demo, { tables: {}, views: [], migrations: null });
  const preprod = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(preprod.code, 0, preprod.out);
  assert.match(preprod.out, /^  counts match: yes\nseeded "demo-preprod" from a copy of prod: no foreign-key violation$/m, "an empty export and an empty copy match");
  assert.match(preprod.out, /"demo-preprod": applying 0001_init\.sql, 0002_notes\.sql/);
  assert.deepEqual(sc.dbs["demo-preprod"].migrations, ["0001_init.sql", "0002_notes.sql"]);
  const production = await cli(sc, ["migrate", "--env", "production"]);
  assert.equal(production.code, 0, production.out);
  assert.deepEqual(sc.dbs.demo.migrations, ["0001_init.sql", "0002_notes.sql"]);
});

test("a refused query reports D1's own reason and nothing else wrangler said, and not even that where seed handles rows", async () => {
  const sc = scene({ stub: { failQuery: /^PRAGMA foreign_key_check$/ } });
  const migrated = await cli(sc, ["migrate", "--env", "production"]);
  assert.equal(migrated.code, 1);
  assert.match(migrated.out, /^portfolio-app: wrangler d1 execute on "demo" failed: \[ERROR\] D1 says no: SQLITE_ERROR$/m);
  assert.ok(!migrated.out.includes(ACCOUNT) && !migrated.out.includes("22222222"), "neither the account nor the request it was");
  const seeding = scene({ stub: { failQuery: /count\(\*\)/ } });
  const seeded = await cli(seeding, ["seed", "--env", "preprod"]);
  assert.equal(seeded.code, 1);
  assert.match(seeded.out, /wrangler d1 execute on "demo-preprod" failed \(wrangler's output is withheld, .* on your own machine/);
  assert.ok(!seeded.out.includes("D1 says no"));
  assert.match(seeded.out, /"demo-preprod" was emptied again/);
  assert.deepEqual(seeding.dbs["demo-preprod"].tables, {}, "a copy that could not be checked is not kept");
  assert.ok(!seeded.out.includes(ACCOUNT));
});

test("migrate --env preprod with nothing pending does not touch prod at all", async () => {
  const sc = scene({ twin: { tables: { people: 3, d1_migrations: 2 }, views: [], migrations: ["0001_init.sql", "0002_notes.sql"] } });
  const r = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(d1(sc.ran), Array(3).fill("sql demo-preprod [env preprod]"));
  assert.match(r.out, /all 2 migration\(s\) are applied, no foreign-key violation — nothing to do/);
});

test("a foreign-key violation after a migration fails the step and says the migration is not rolled back", async () => {
  const sc = scene({ stub: { violations: [{ table: "child", rowid: 1, parent: "parent", fkid: 0 }] } });
  const r = await cli(sc, ["migrate", "--env", "production"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /"demo" fails the foreign-key check after the migration \(in child\); it was applied and is NOT rolled back/);
  assert.doesNotMatch(r.out, /\d+ (?:foreign-key|row)/, "which table, not how many rows");
  assert.deepEqual(sc.dbs.demo.migrations, ["0001_init.sql", "0002_notes.sql"]);
  const again = await cli(sc, ["migrate", "--env", "production"]);
  assert.equal(again.code, 1, "nothing is pending now, and a re-run still fails");
  assert.match(again.out, /"demo" fails the foreign-key check \(in child\) with no migration left to apply/);
  const shown = await cli(sc, ["migrate", "--env", "production", "--counts"]);
  assert.match(shown.out, /"demo" fails the foreign-key check, for 1 row\(s\), \(in child\) with no migration left to apply/, "asked for, on a person's own machine");
});

test("the foreign-key check also runs when a refresh from prod leaves no migration to apply", async () => {
  const violation = [{ table: "child", rowid: 1, parent: "parent", fkid: 0 }];
  // The copy itself is sound (the first check); after-seed.sql is the app's, and ran since.
  const sc = scene({ prodMigrations: ["0001_init.sql", "0002_notes.sql"], stub: { violations: (asked) => (asked === 0 ? [] : violation) } });
  const r = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /seeded "demo-preprod"/);
  assert.match(r.out, /"demo-preprod" fails the foreign-key check \(in child\) with no migration left to apply/);
});

test("a copy with a foreign-key violation in it is not kept", async () => {
  const sc = scene({ stub: { violations: [{ table: "child", rowid: 1, parent: "parent", fkid: 0 }] } });
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /"demo-preprod" fails the foreign-key check in the copy \(in child\); "demo-preprod" was emptied again/);
  assert.deepEqual(sc.dbs["demo-preprod"].tables, {});
});

test("a config with two databases: refreshing the second does not undo the first one's migration", async () => {
  const sc = scene();
  const config = parseJsonc(T2);
  config.d1_databases.push({ binding: "B", database_name: "more", database_id: "33333333-3333-3333-3333-333333333333", migrations_dir: "migrations" });
  config.env.preprod.d1_databases.push({ binding: "B", database_name: "more-preprod", database_id: "44444444-4444-4444-4444-444444444444", migrations_dir: "migrations" });
  writeFileSync(join(sc.cloneDir, "wrangler.jsonc"), JSON.stringify(config));
  writeFileSync(join(sc.cloneDir, "preprod/contact-columns.json"), noContactColumns("demo", "more")["preprod/contact-columns.json"]);
  sc.world.site.d1.push({ uuid: "44444444-4444-4444-4444-444444444444", name: "more-preprod" });
  sc.dbs.more = { tables: { items: 1, d1_migrations: 1 }, views: [], migrations: ["0001_init.sql"] };
  sc.dbs["more-preprod"] = { tables: {}, views: [], migrations: null };
  const r = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(d1(sc.ran).filter((s) => s.startsWith("export")), ["export demo", "export more"], "each is copied once");
  for (const name of ["demo-preprod", "more-preprod"]) assert.deepEqual(sc.dbs[name].migrations, ["0001_init.sql", "0002_notes.sql"], name);
});

test("an id in env.preprod that belongs to another database is refused before wrangler runs at all", async () => {
  for (const command of ["seed", "migrate"]) {
    const sc = scene();
    sc.world.site.d1 = [{ uuid: TWIN_ID, name: "another-live-app" }];
    const r = await cli(sc, [command, "--env", "preprod"]);
    assert.equal(r.code, 1, command);
    assert.match(r.out, /gives "demo-preprod" the database_id 22222222-.*Cloudflare says is the database "another-live-app"; refusing to touch it/);
    assert.deepEqual(sc.ran, [], command);
    assert.ok(r.http.calls.every((c) => c.method === "GET" && c.token === "deploy"), "read with the narrow token");

    sc.world.site.d1 = [];
    assert.equal((await cli(sc, [command, "--env", "preprod"])).code, 1, "an id no database has");
    assert.deepEqual(sc.ran, [], command);
  }
});

test("when after-seed.sql fails, the twin is emptied, and the next migrate seeds again instead of passing", async () => {
  const files = ["0001_init.sql"];
  const extraFiles = { "preprod/after-seed.sql": "DELETE FROM api_keys;\n" };
  const sc = scene({ files, extraFiles, stub: { failAfterSeed: true } });
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /preprod\/after-seed\.sql failed on "demo-preprod" \(exit 1\); "demo-preprod" was emptied again, so it holds no uncleared copy of prod/);
  assert.match(r.out, /^  wrangler's reason:\n    \[ERROR\] no such column: nickname: SQLITE_ERROR$/m, "the app's own SQL is at fault, and wrangler's reason is shown");
  assert.deepEqual(sc.dbs["demo-preprod"], { ...sc.dbs["demo-preprod"], tables: {}, views: [], migrations: null });
  assert.deepEqual(sc.dbs.demo.tables, { people: 3, d1_migrations: 1 }, "prod is untouched");
  const next = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(next.code, 1, "prod is at the same level, and the failure still shows");
  assert.match(next.out, /1 migration\(s\) pending/);

  const stuck = scene({ files, extraFiles, stub: { failAfterSeed: true, failDropOf: "people" } });
  const left = await cli(stuck, ["seed", "--env", "preprod"]);
  assert.equal(left.code, 1);
  assert.match(left.out, /emptying it again failed too .*may hold prod's rows uncleared/, "an emptying that fails is not reported as done");
});

test("seed replaces the twin with a copy of prod, runs after-seed.sql, prints no count and deletes the dump", async () => {
  const sc = scene({ twin: { tables: { old: 9 }, views: ["old_view"], migrations: ["0001_init.sql", "0002_notes.sql"] }, extraFiles: { "preprod/after-seed.sql": "DELETE FROM api_keys;\n" } });
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 0, r.out);
  const twin = "demo-preprod [env preprod]";
  assert.deepEqual(d1(sc.ran), ["export demo", `sql ${twin}`, `sql ${twin}`, `file ${twin}`, `sql ${twin}`, `sql ${twin}`, `sql ${twin}`, `file ${twin}`, `sql ${twin}`, `sql ${twin}`,
    `file ${twin}`, `sql ${twin}`], "after after-seed.sql comes the scan (the tables, their columns, the scan's file, its answer), and nothing is counted again: no count is printed");
  const sqlOf = (call) => call.args[call.args.indexOf("--command") + 1];
  const fileOf = (call) => call.args[call.args.indexOf("--file") + 1];
  assert.equal(sqlOf(sc.ran[9]), 'PRAGMA table_xinfo("d1_migrations"); PRAGMA table_xinfo("people")', "every table the copy has, and no view");
  assert.ok(fileOf(sc.ran[10]).endsWith("scan.sql") && !existsSync(fileOf(sc.ran[10])) && !fileOf(sc.ran[10]).startsWith(sc.cloneDir), "the scan's file is outside the checkout and is deleted");
  assert.deepEqual(sc.dbs["demo-preprod"].scan, ["d1_migrations", "people"], "one statement for each table: its rows are read once");
  assert.equal(sqlOf(sc.ran[11]), 'SELECT name, part, flags FROM "_portfolio_app_contact_scan"; DROP TABLE "_portfolio_app_contact_scan"', "the answer is read and its table dropped");
  assert.equal(r.out, [
    '"demo-preprod": copying prod into it',
    "  counts match: yes",
    'seeded "demo-preprod" from a copy of prod: no foreign-key violation; preprod/after-seed.sql applied',
    '  contact columns: none declared for "demo" in preprod/contact-columns.json',
    "  contact columns: every other column scanned: no email address found but the owner's and placeholders",
  ].join("\n"), "all a seed prints: names and yes/no lines");
  assert.equal(sqlOf(sc.ran[2]), 'PRAGMA defer_foreign_keys = on; DROP TABLE IF EXISTS "old"; DROP VIEW IF EXISTS "old_view"');
  assert.equal(sqlOf(sc.ran[5]), countSql(["d1_migrations", "people"]), "the copy is counted");
  assert.equal(sqlOf(sc.ran[6]), "PRAGMA foreign_key_check", "and checked, before after-seed.sql changes it");
  assert.ok(sc.ran[7].args.at(sc.ran[7].args.indexOf("--file") + 1).endsWith("after-seed.sql"));
  assert.deepEqual(sc.dbs["demo-preprod"].tables, { people: 3, d1_migrations: 1 });
  assert.deepEqual(sc.dbs["demo-preprod"].migrations, ["0001_init.sql"], "the twin is at prod's schema level, not ahead of it");
  assert.equal(sc.dbs["demo-preprod"].afterSeed, "DELETE FROM api_keys;\n");
  const dump = sc.ran[0].args[sc.ran[0].args.indexOf("--output") + 1];
  assert.ok(!existsSync(dump), "the dump holds real rows and is deleted");
  // Its own directory, not a count of such directories: other test files seed at the same time.
  assert.ok(basename(dirname(dump)).startsWith("portfolio-app-seed-") && !existsSync(dirname(dump)), "with the directory made for it");
  assert.ok(!dump.startsWith(sc.cloneDir), "and it was never inside the checkout");
});

test("when the import fails, only its reason is shown, not the row it quotes over two lines, and the dump is still deleted", async () => {
  const sc = scene({ stub: { failImport: true } });
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, [
    '"demo-preprod": copying prod into it',
    'portfolio-app: importing the copy into "demo-preprod" failed (exit 1); "demo-preprod" was emptied again, so it holds no uncleared copy of prod',
    "  wrangler's reason:",
    "    [ERROR] UNIQUE constraint failed: people.id: SQLITE_CONSTRAINT",
  ].join("\n"));
  assert.ok(!r.out.includes(ROW) && !r.out.includes(DEPLOY_TOKEN) && !r.out.includes(ACCOUNT));
  assert.ok(!existsSync(sc.ran[0].args[sc.ran[0].args.indexOf("--output") + 1]));
});

test("when the scan for addresses cannot run or does not answer for every table, the seed fails and the twin is emptied", async () => {
  const failed = scene({ stub: { failScan: true } });
  const r = await cli(failed, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, [
    '"demo-preprod": copying prod into it',
    "  counts match: yes",
    'portfolio-app: scanning the columns of "demo-preprod" for email addresses failed (exit 1); "demo-preprod" was emptied again, so it holds no uncleared copy of prod',
    "  wrangler's reason:",
    "    [ERROR] no such column: v: SQLITE_ERROR",
  ].join("\n"));
  assert.deepEqual(failed.dbs["demo-preprod"].tables, {});

  // An answer that lacks a table is not read as "no address there".
  const silent = scene();
  const real = silent.world.local.wrangler;
  silent.world.local.wrangler = (args, opts) => {
    const res = real(args, opts);
    if (args.includes("--file") && args[args.indexOf("--file") + 1].endsWith("scan.sql")) silent.dbs["demo-preprod"].scan.pop();
    return res;
  };
  const short = await cli(silent, ["seed", "--env", "preprod"]);
  assert.equal(short.code, 1);
  assert.match(short.out, /the scan of "demo-preprod" for email addresses did not answer for every table and column; "demo-preprod" was emptied again/);
  assert.deepEqual(silent.dbs["demo-preprod"].tables, {});

  const unreadable = scene({ stub: { failQuery: /^PRAGMA table_xinfo/ } });
  const refused = await cli(unreadable, ["seed", "--env", "preprod"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /wrangler d1 execute on "demo-preprod" failed \(wrangler's output is withheld[^\n]*; "demo-preprod" was emptied again/);
  assert.doesNotMatch(refused.out, /D1 says no/);
});

test("when a failed import gives no reason that can be recognised, nothing of wrangler's output is shown", async () => {
  const sc = scene({ stub: { failImport: "no reason" } });
  const r = await cli(sc, ["seed", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /was emptied again, so it holds no uncleared copy of prod\n  wrangler's output is withheld, since it can quote rows and figures about them: to see it, [^\n]*$/);
  assert.ok(!r.out.includes("import stopped") && !r.out.includes(ROW) && !r.out.includes("people"));
});

test("seed refuses a target that is not the derived twin with an id of its own", () => {
  const config = () => parseJsonc(T2);
  assert.deepEqual(seedPair(config()).map((p) => [p.source.name, p.target.name]), [["demo", "demo-preprod"]]);
  const liveId = config();
  liveId.env.preprod.d1_databases[0].database_id = liveId.d1_databases[0].database_id;
  assert.throws(() => seedPair(liveId), /carries the LIVE database_id; refusing to drop its tables/);
  const renamed = config();
  renamed.env.preprod.d1_databases[0].database_name = "demo";
  assert.throws(() => seedPair(renamed), /env\.preprod has no database "demo-preprod"/);
  const placeholder = config();
  placeholder.env.preprod.d1_databases[0].database_id = "REPLACE_AFTER_d1_create";
  assert.throws(() => seedPair(placeholder), /has no database_id yet/);
  const stray = config();
  stray.env.preprod.d1_databases.push({ binding: "X", database_name: "another-live-app", database_id: "55555555-5555-5555-5555-555555555555" });
  assert.throws(() => seedPair(stray), /binds "another-live-app", which is the twin of no live database/);
  const none = config();
  delete none.env;
  assert.throws(() => seedPair(none), /env\.preprod has no database "demo-preprod"/);
});

test("migrate --env preprod on a config whose live database has no twin fails, instead of reporting nothing to do", async () => {
  const sc = scene();
  sc.cloneDir = cloneWith({ "wrangler.jsonc": fixtureText("election-atlas.wrangler.jsonc"), ...noContactColumns("election-atlas"), "migrations/0001_init.sql": "-- sql\n" });
  const r = await cli(sc, ["migrate", "--env", "preprod"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /env\.preprod has no database "election-atlas-preprod"/);
  assert.deepEqual(sc.ran, []);
});

test("seed is a pre-prod command only, and migrate needs to be told which environment", async () => {
  const sc = scene();
  assert.equal((await cli(sc, ["seed", "--env", "production"])).code, 2);
  assert.equal((await cli(sc, ["seed"])).code, 2);
  assert.equal((await cli(sc, ["migrate"])).code, 2);
  assert.deepEqual(sc.ran, [], "no wrangler command ran");
});
