// wrangler's d1 commands over one real SQL engine, for the tests that must run the tool's SQL
// and not only read it (preprod-seed-copy.test.mjs, preprod-contacts.test.mjs).
//
// It is a stub of wrangler, not of the database: the pre-prod database, the twin, is kept in
// SQLite (node:sqlite, foreign keys enforced, as D1 enforces them), and every statement the tool
// sends is executed there. The live database exists only as `dump`, the text its export writes;
// any other command on it is refused.
//
// What this does not show: that a remote D1 behaves as SQLite does here. A file is run either
// in one transaction, as wrangler does for a local database, or statement by statement, where
// the export's `PRAGMA defer_foreign_keys` holds for nothing: the least a remote import could
// give. How a remote import really runs a file was not observed.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * `{ wrangler, twin, ran, imported, files }`. `afterImport(twin)` runs once the dump has
 * loaded and `afterFile(name, twin)` after any file has run, to stand in for a step that
 * reports success and is wrong. `files` records each file the tool had run: its path, its text
 * as it was then, and (asked later) whether it is still on disk.
 */
export function sqliteWrangler({ dump, oneTransaction = true, afterImport = null, afterFile = null }) {
  const twin = new DatabaseSync(":memory:");
  twin.exec("PRAGMA foreign_keys = ON");
  const ran = [];
  const imported = [];
  const files = [];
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
      const path = flag("--file");
      const sql = readFileSync(path, "utf8");
      files.push({ path, name: basename(path), sql, stillThere: () => existsSync(path) });
      try {
        if (oneTransaction) inTransaction(() => twin.exec(sql));
        else twin.exec(sql);
      } catch (err) {
        return { code: 1, stdout: "", stderr: failed(err) };
      }
      if (path.endsWith("dump.sql")) {
        imported.push(sql);
        afterImport?.(twin);
      }
      afterFile?.(basename(path), twin);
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
  return { wrangler, twin, ran, imported, files };
}

/** The rows of a query on the twin, as plain objects. */
export const rows = (twin, sql) => twin.prepare(sql).all().map((row) => ({ ...row }));
