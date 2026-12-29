// The order a `wrangler d1 export` dump is put in before it is imported (lib/dump.mjs), and
// what of wrangler's own words may be printed (errorReason). Pure functions over text; whether
// the reordered SQL loads is preprod-seed-copy.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { errorReason, masked } from "../skills/portfolio-app/scripts/lib/data.mjs";
import { dependenciesFirst, orderDump, referencedTables, splitSql } from "../skills/portfolio-app/scripts/lib/dump.mjs";
import { fixtureText } from "./preprod-helpers.mjs";

const dumps = JSON.parse(fixtureText("wrangler-d1-dumps.json"));
/** The first line of each statement, to read an order by. */
const heads = (sql) => splitSql(sql).map((piece) => piece.trim().split("\n")[0]).filter(Boolean);

test("splitSql cuts at a statement's `;` only: not in a string, a quoted name or a comment", () => {
  const statements = [
    "CREATE TABLE a (x TEXT DEFAULT 'one; two', y TEXT -- why; because\n);",
    `\nINSERT INTO "a; b" ("x") VALUES('it''s; here');`,
    "\nCREATE TABLE [c; d] (`e; f` TEXT /* g; h */);",
    `\nINSERT INTO "q""; r" ("x") VALUES(X'00', '--not a comment; /* nor this');`,
  ];
  assert.deepEqual(splitSql(statements.join("")), statements);
  assert.deepEqual(splitSql("SELECT 1; -- never closed"), ["SELECT 1;", " -- never closed"]);
  assert.deepEqual(splitSql("SELECT 'never closed; SELECT 2;"), ["SELECT 'never closed; SELECT 2;"]);
  assert.deepEqual(splitSql(""), []);
});

test("every recorded dump is reordered without a statement lost, repeated or changed", () => {
  for (const [name, fixture] of Object.entries(dumps).filter(([, value]) => value?.dump)) {
    const ordered = orderDump(fixture.dump);
    assert.deepEqual(splitSql(ordered.sql).sort(), splitSql(fixture.dump).sort(), name);
    assert.equal(ordered.sql.length, fixture.dump.length, name);
    const { d1_migrations: _m, ...withoutMigrations } = fixture.counts;
    assert.deepEqual(ordered.rows, Object.fromEntries(Object.entries(fixture.counts).filter(([, n]) => n > 0)), `${name}: the rows counted in the dump are the rows the source held`);
    assert.equal(ordered.tables, Object.keys(fixture.counts).length, `${name}: as are the tables`);
    assert.ok(Object.keys(withoutMigrations).length > 0);
  }
});

test("orderDump: the PRAGMA, every table, then rows with a referenced table's first, then the rest as it was", () => {
  assert.deepEqual(heads(orderDump(dumps.lateParent.dump).sql), [
    "PRAGMA defer_foreign_keys=TRUE;",
    'CREATE TABLE IF NOT EXISTS "d1_migrations"(',
    "CREATE TABLE party (code TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT REFERENCES country(code)) WITHOUT ROWID;",
    "CREATE TABLE house (id TEXT PRIMARY KEY, region_code TEXT NOT NULL REFERENCES region(code)) WITHOUT ROWID;",
    "CREATE TABLE country (code TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID;",
    "CREATE TABLE region (code TEXT PRIMARY KEY, country TEXT NOT NULL REFERENCES country(code), name TEXT NOT NULL) WITHOUT ROWID;",
    `INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(1,'0001_init.sql','2026-12-28 18:53:07');`,
    `INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(2,'0002_countries.sql','2026-12-28 18:53:07');`,
    `INSERT INTO "country" ("code","name") VALUES('IN','India');`,
    `INSERT INTO "party" ("code","name","country") VALUES('A','Alpha','IN');`,
    `INSERT INTO "party" ("code","name","country") VALUES('B','Beta','IN');`,
    `INSERT INTO "region" ("code","country","name") VALUES('KA','IN','Karnataka');`,
    `INSERT INTO "region" ("code","country","name") VALUES('TN','IN','Tamil Nadu');`,
    `INSERT INTO "house" ("id","region_code") VALUES('KA-LA','KA');`,
    `INSERT INTO "house" ("id","region_code") VALUES('TN-LA','TN');`,
    `INSERT INTO "house" ("id","region_code") VALUES('TN-LC','TN');`,
    "DELETE FROM sqlite_sequence;",
    `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('d1_migrations',2);`,
  ]);
});

test("orderDump moves a unique index ahead of the rows and leaves a trigger, its body whole, behind them", () => {
  const ordered = heads(orderDump(dumps.orderLab.dump).sql);
  const at = (start) => {
    const index = ordered.findIndex((head) => head.startsWith(start));
    assert.notEqual(index, -1, start);
    return index;
  };
  const firstRow = ordered.findIndex((head) => head.startsWith("INSERT INTO"));
  const lastTableRow = at('INSERT INTO "toy" ("id","pet_id","label") VALUES(2');
  assert.ok(at("CREATE TABLE toy") < firstRow, "every table exists before any row");
  assert.ok(at("CREATE UNIQUE INDEX owner_handle") < firstRow && at("CREATE UNIQUE INDEX pet_name_per_owner") < firstRow, "and so does every unique index");
  assert.ok(at('INSERT INTO "owner"') < at('INSERT INTO "pet"') && at('INSERT INTO "pet"') < at('INSERT INTO "toy"'), 'pet references "Owner", written in another case; toy references pet');
  for (const later of ["ANALYZE sqlite_schema;", 'INSERT INTO "sqlite_stat1"', "DELETE FROM sqlite_sequence;", 'INSERT INTO "sqlite_sequence"', "CREATE INDEX pet_by_owner", "CREATE TRIGGER pet_added", "CREATE VIEW pet_owners"]) {
    assert.ok(at(later) > lastTableRow, `${later} stays behind the rows`);
  }
  assert.ok(at("DELETE FROM sqlite_sequence;") < at('INSERT INTO "sqlite_sequence"'));
  const trigger = dumps.orderLab.dump.slice(dumps.orderLab.dump.indexOf("CREATE TRIGGER pet_added"), dumps.orderLab.dump.indexOf("CREATE VIEW pet_owners"));
  assert.match(trigger, /BEGIN\n  INSERT INTO "audit" .*;\n  UPDATE owner .*;\nEND;\n$/s, "the trigger's body has statements of its own");
  assert.ok(orderDump(dumps.orderLab.dump).sql.includes(trigger), "and they are still together, in order");
});

test("orderDump keeps the tables of a cycle in the dump's order, and counts nothing but the rows of the dump's own tables", () => {
  const ordered = orderDump(dumps.needsDeferral.dump);
  const order = heads(ordered.sql).filter((head) => head.startsWith("INSERT INTO")).map((head) => /"([^"]+)"/.exec(head)[1]);
  assert.deepEqual([...new Set(order)], ["d1_migrations", "step", "husband", "wife", "sqlite_sequence"], "what waits on nothing goes first; husband and wife wait on each other");
  assert.deepEqual(ordered.rows, { d1_migrations: 1, husband: 2, wife: 2, step: 3 }, "sqlite_sequence is not a table of the app");
});

test("orderDump leaves alone what is not a dump, and what follows the last statement", () => {
  for (const text of ["", "\n", "not sql at all", "SELECT 1;", "PRAGMA defer_foreign_keys=TRUE;\n"]) assert.deepEqual(orderDump(text), { sql: text, tables: 0, rows: {} }, JSON.stringify(text));
  const cut = 'PRAGMA defer_foreign_keys=TRUE;\nCREATE TABLE b (a_id REFERENCES a(id));\nINSERT INTO "b" ("a_id") VALUES(1);\nCREATE TABLE a (id PRIMARY KEY);\nINSERT INTO "a" ("id") VALUES(1';
  assert.equal(orderDump(cut).sql, 'PRAGMA defer_foreign_keys=TRUE;\nCREATE TABLE b (a_id REFERENCES a(id));\nCREATE TABLE a (id PRIMARY KEY);\nINSERT INTO "b" ("a_id") VALUES(1);\nINSERT INTO "a" ("id") VALUES(1',
    "a dump cut off inside a statement still ends inside it, so the import fails on it instead of running half of it");
});

test("orderDump reads a row written with a bare table name or without a column list", () => {
  const dump = 'CREATE TABLE b (a_id REFERENCES a(id));\nINSERT INTO b VALUES(1);\nINSERT INTO b VALUES(1);\nCREATE TABLE "a ""x" (id PRIMARY KEY);\nINSERT INTO "a ""x" VALUES(1);\nCREATE TABLE a (id PRIMARY KEY);\nINSERT INTO a (id) VALUES(1);';
  const ordered = orderDump(dump);
  assert.deepEqual(ordered.rows, { 'a "x': 1, a: 1, b: 2 });
  assert.deepEqual(heads(ordered.sql).slice(3), ['INSERT INTO "a ""x" VALUES(1);', "INSERT INTO a (id) VALUES(1);", "INSERT INTO b VALUES(1);", "INSERT INTO b VALUES(1);"]);
});

test("referencedTables reads the names after REFERENCES, however quoted, and nothing in a string or comment", () => {
  const names = (sql) => [...referencedTables(sql)].sort();
  assert.deepEqual(names(`CREATE TABLE t (a REFERENCES Plain(id), b REFERENCES "Quo""ted" (id), c REFERENCES [brack et], d REFERENCES \`tick\`,
    e TEXT DEFAULT 'REFERENCES in_string(x)', -- REFERENCES in_comment(x)
    f /* REFERENCES in_block(x) */ INTEGER, FOREIGN KEY (a, b) REFERENCES /* between */ two_cols (x, y) ON DELETE CASCADE, g references lower(id))`),
  ["brack et", "lower", "plain", 'quo"ted', "tick", "two_cols"]);
  assert.deepEqual(names("CREATE TABLE t (a REFERENCES ÄB(id))"), ["Äb"], "only A to Z fold, as in SQLite");
  assert.deepEqual(names("CREATE TABLE t (a INTEGER, b TEXT)"), []);
  assert.deepEqual(names("CREATE TABLE t (a REFERENCES"), []);
});

test("dependenciesFirst is the given order unless something waits, and still ends when items wait in a cycle", () => {
  const waitsOn = (edges) => (item, other) => (edges[item] ?? []).includes(other);
  assert.deepEqual(dependenciesFirst(["a", "b", "c"], waitsOn({})), ["a", "b", "c"]);
  assert.deepEqual(dependenciesFirst(["a", "b", "c"], waitsOn({ a: ["c"], b: ["a"] })), ["c", "a", "b"]);
  assert.deepEqual(dependenciesFirst(["a", "b", "c"], waitsOn({ a: ["b"], b: ["a"], c: ["a"] })), ["a", "b", "c"]);
  assert.deepEqual(dependenciesFirst(["a"], waitsOn({ a: ["a"] })), ["a"], "an item never waits on itself");
});

test("dependenciesFirst: what only waits on a cycle comes after it, be it a single item or another cycle", () => {
  const waitsOn = (edges) => (item, other) => (edges[item] ?? []).includes(other);
  assert.deepEqual(dependenciesFirst(["c", "a", "b"], waitsOn({ c: ["a"], a: ["b"], b: ["a"] })), ["a", "c", "b"]);
  assert.deepEqual(dependenciesFirst(["c", "a", "b"], waitsOn({ c: ["c", "a"], a: ["b"], b: ["a"] })), ["a", "c", "b"], "waiting on itself does not put an item in a cycle");
  assert.deepEqual(dependenciesFirst(["c", "d", "a", "b"], waitsOn({ c: ["d", "a"], d: ["c"], a: ["b"], b: ["a"] })), ["a", "b", "c", "d"]);
});

test("errorReason keeps the reason with its code, and nothing of a statement, the token or the account id", () => {
  const ctx = { env: { CLOUDFLARE_API_TOKEN: "tok-secret-value", CLOUDFLARE_ACCOUNT_ID: "an-account-name" } };
  const reason = "[ERROR] no such table: main.country: SQLITE_ERROR";
  assert.equal(errorReason(ctx, `\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mno such table: main.country: SQLITE_ERROR\u001b[0m\n\n\n🪵  Logs were written to "/home/x/wrangler.log"`), reason);
  assert.equal(errorReason(ctx, `▲ [WARNING] something else\n✘ ${reason} in INSERT INTO country`), reason);
  assert.equal(errorReason(ctx, "✘ [ERROR] A request to the Cloudflare API (/accounts/0123456789abcdef0123456789ABCDEF/d1) failed.\n\n  no such table: main.country: SQLITE_ERROR [code: 7500]\n"), reason);
  assert.equal(errorReason(ctx, "✘ [ERROR] A request to the Cloudflare API (/x) failed.\n\n  Authentication error [code: 10000]\n"), "[ERROR] Authentication error [code: 10000]");
  assert.equal(errorReason(ctx, "[ERROR] tok-secret-value of an-account-name at /accounts/0123456789abcdef0123456789ABCDEF/d1: SQLITE_AUTH"), "[ERROR] *** of *** at /accounts/***/d1: SQLITE_AUTH");
  assert.equal(errorReason(ctx, `[ERROR] near "Ada": syntax error at offset 31: SQLITE_ERROR`), `[ERROR] near "…": syntax error at offset #: SQLITE_ERROR`);
  // A number in a reason may be a figure about the data: which row, how many, how large, how long.
  assert.equal(errorReason(ctx, "✘ [ERROR] UNIQUE constraint failed: people.id at row 48213 of 51,022 (12.4 MB, 1_000 ms): SQLITE_CONSTRAINT [code: 7500]"), "[ERROR] UNIQUE constraint failed: people.id at row # of # (# MB, # ms): SQLITE_CONSTRAINT");
  assert.equal(errorReason(ctx, "[ERROR] too many rows read: 104233 [code: 7500]"), "[ERROR] too many rows read: # [code: 7500]", "D1's own code is not a figure about the data");
  assert.equal(errorReason(ctx, "[ERROR] no such table: d1_migrations: SQLITE_ERROR"), "[ERROR] no such table: d1_migrations: SQLITE_ERROR", "digits inside a name are the name");
  assert.equal(errorReason(ctx, "[ERROR] gave up at 0x1F4 after 812.44ms and 3e6 bytes, in people2: SQLITE_ERROR"), "[ERROR] gave up at # after # and # bytes, in people2: SQLITE_ERROR", "a word that starts with a digit is a figure, whatever follows the digit");
  assert.equal(errorReason(ctx, "[ERROR] last row read was ada@example.com, then (grace.h+x@example.org): SQLITE_ERROR"), "[ERROR] last row read was …, then (…): SQLITE_ERROR", "an address outside quotes is not passed on either");
  // What wrangler 4.152.0 prints for a migration that fails: the file, then D1's reason.
  assert.equal(errorReason(ctx, "✘ [ERROR] Migration 0002_notes.sql failed with the following errors:\n\n✘ [ERROR] A request to the Cloudflare API (/accounts/0123456789abcdef0123456789ABCDEF/d1/database/x/query) failed.\n\n  NOT NULL constraint failed: notes.body, 3 of 9 rows: SQLITE_CONSTRAINT [code: 7500]\n"),
    "[ERROR] Migration 0002_notes.sql failed\n[ERROR] NOT NULL constraint failed: notes.body, # of # rows: SQLITE_CONSTRAINT");
  // For a CHECK constraint with no name SQLite gives its expression, unquoted.
  for (const [said, shown] of [["age_is_positive", "age_is_positive"], ["length(n) > 5 and s is not null", "…"], ["n IN ('Ada', 'Grace') OR n = s", "…"], ["a: b", "…"]]) {
    assert.equal(errorReason(ctx, `✘ [ERROR] CHECK constraint failed: ${said}: SQLITE_CONSTRAINT [code: 7500]`), `[ERROR] CHECK constraint failed: ${shown}: SQLITE_CONSTRAINT`);
    assert.equal(errorReason(ctx, `✘ [ERROR] CHECK constraint failed: ${said} [code: 7500]`), `[ERROR] CHECK constraint failed: ${shown} [code: 7500]`);
  }

  const row = `INSERT INTO "p" ("n") VALUES('Ada\nada@example.com 555-1234');`;
  assert.equal(errorReason(ctx, row), "");
  assert.equal(errorReason(ctx, `✘ ${reason}\n${row}\n[ERROR] ada@example.com: SQLITE_ERROR`), reason, "a value may run over lines, so nothing after the first VALUES ( is read");
  assert.equal(errorReason(ctx, `✘ [ERROR] UNIQUE constraint failed: ${row}: SQLITE_CONSTRAINT`), "");
  assert.equal(errorReason(ctx, `[ERROR] unrecognized token: "'Ada\nada@example.com": SQLITE_ERROR`), "");
  assert.equal(errorReason(ctx, "[ERROR] fetch failed\nada@example.com: SQLITE_ERROR"), "", "a line without its own code is no reason");
  assert.equal(errorReason({}, ""), "");
  assert.equal(masked(ctx, "\u001b[1mINSERT INTO country (code) VALUES ('IN')\u001b[0m by tok-secret-value"), "INSERT INTO country (code) VALUES ('IN') by ***", "a migration's own SQL is masked, not cut");
});
