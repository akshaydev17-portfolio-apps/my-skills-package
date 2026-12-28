// migrate and seed: the D1 step of a deploy, the same in every app.
//
// Both drive wrangler, at one pinned version for every app, through `run`, with the narrow
// deploy token in the child's environment (never an argv).
//
// migrate, for each database a config binds:
//   1. which migration files are not yet in the database's migrations table
//   2. pre-prod only, and only if one is pending: seed that database first, so the migration
//      runs on a copy of today's prod at prod's schema level
//   3. print the Time Travel bookmark (the point to restore to), then
//      `wrangler d1 migrations apply`
//   4. `PRAGMA foreign_key_check` must come back empty; it runs when nothing was pending too,
//      so re-running a step that failed on it fails again
//   5. print each table's row count before and after
// `wrangler d1 migrations apply` reports no rows read or written, only the commands it ran,
// so the row counts per table are what stands in for a forecast of the same migration on prod.
//
// seed (pre-prod only) replaces the pre-prod database with a copy of prod:
//   export prod → put the dump in an order D1 can import (dump.mjs) → drop everything in the
//   twin → import the dump → check the copy → run the app's `preprod/after-seed.sql` if it
//   has one → delete the dump.
// The check: the twin has as many tables as the dump creates, each with as many rows as the
// dump inserts, and `PRAGMA foreign_key_check` is empty. It runs before after-seed.sql, which
// may delete rows.
// The dump carries prod's migrations table, so afterwards the twin is at exactly prod's
// schema level (wrangler 4.152.0, local databases; test/fixtures/wrangler-d1-lab.json).
// The dump holds real rows and may pass through a public CI log, so seed prints table and
// row counts only. When the export, the import or after-seed.sql fails, the one thing printed of
// wrangler's output is the error reason with its SQLite or D1 code (`errorReason`), because a
// failure nobody can read cannot be fixed; without such a reason, and when a query that drops,
// counts or checks the copy fails, only that the output is withheld. A failed migration's output
// is the app's own SQL, so it is printed, with the token and account id masked.
// If the import, the check or after-seed.sql fails, the twin is emptied again: it never keeps
// prod's rows uncleared, and the next migrate finds every migration pending and seeds afresh.
//
// Neither touches a pre-prod database that is not the derived twin of a live one: the config
// must say so, and so must Cloudflare, asked for the name of the database the id belongs to.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { d1Bookmark, getD1 } from "./cloudflare.mjs";
import { databasesOf } from "./configs.mjs";
import { dependenciesFirst, fold, orderDump, referencedTables } from "./dump.mjs";
import { PREPROD, PRODUCTION, twinName } from "./env.mjs";
import { D1_PLACEHOLDERS } from "./wrangler-config.mjs";

/** The one wrangler every app's D1 step runs: the version the export-and-import behaviour was observed on. */
export const WRANGLER_VERSION = "4.152.0";
export const AFTER_SEED_FILE = "preprod/after-seed.sql";

/** D1 refuses a compound SELECT of more terms ("too many terms in compound SELECT"). */
export const MAX_COMPOUND_TERMS = 5;

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;

/** Runs wrangler against one config. `ctx = { run, env }`; returns `{ code, stdout, stderr }`. */
function wrangler({ run, env }, configPath, environment, args) {
  const full = ["--yes", `wrangler@${WRANGLER_VERSION}`, ...args, "--remote", "--config", configPath, ...(environment === PREPROD ? ["--env", PREPROD] : [])];
  return run("npx", full, { cwd: dirname(configPath), env: { ...env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
}

/** The first JSON value in wrangler's stdout: with `--json` it is the whole output, bar a banner some versions print first. */
export function parseWranglerJson(stdout) {
  const start = stdout.search(/[[{]/);
  if (start === -1) throw new Error("wrangler printed no JSON");
  return JSON.parse(stdout.slice(start));
}

/** Text wrangler printed, without its colour codes, the deploy token or the account id. */
export function masked({ env = {} }, text) {
  let words = String(text).replace(/\u001b\[[0-9;]*m/g, "");
  for (const secret of [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID]) if (secret) words = words.split(secret).join("***");
  return words.replace(/\/accounts\/[0-9a-f]{32}/gi, "/accounts/***");
}

const WITHHELD = "wrangler's output is withheld, since it can quote rows: to see it, repeat the step on a local database on your own machine (the README's `seed` section says how)";

/**
 * The reason lines of a failed wrangler command that handled prod's rows, and nothing else it
 * printed: `[ERROR]`, what follows it on that line, up to a SQLite code (`SQLITE_…`) or a D1 one
 * (`[code: …]`). For a refused API call wrangler puts the reason under its `[ERROR]` line; it is
 * read from there. Everything from the first `VALUES (` to the end of the text is dropped before
 * the search, and what a reason has in quotes is replaced by `"…"`, since SQLite quotes the
 * statement there. The token and account id are masked. Empty when there is no such line.
 */
export function errorReason(ctx, text) {
  const words = masked(ctx, text).replace(/\bVALUES\s*\([^]*$/i, "").replace(/["'].*["']/g, '"…"');
  const reasons = words.matchAll(/\[ERROR\][^\S\n]*(?:A request to the Cloudflare API \([^)\n]*\) failed\.\s*)?([^\n]*?(?:\bSQLITE_[A-Z_]+|\[code: \d+\]))/g);
  return [...reasons].map(([, reason]) => `[ERROR] ${reason}`).join("\n");
}

/** A failed wrangler command as an Error: what failed, its exit code, and as `said` the reason, or that the output is withheld. */
function wranglerFailed(ctx, what, res) {
  const reason = errorReason(ctx, res.stderr.trim() || res.stdout.trim());
  const said = reason ? `wrangler's reason:\n${reason.replace(/^/gm, "    ")}` : WITHHELD;
  return Object.assign(new Error(`${what} (exit ${res.code})`), { said });
}

/** The error's message with its `said` under it, when it carries that. */
const withSaid = (message, err) => (err.said ? `${message}\n  ${err.said}` : message);

/**
 * Runs SQL and returns the rows of all its statements, in order. `quiet` withholds wrangler's own
 * words from the error, for the steps that handle real rows.
 */
function query(ctx, configPath, environment, database, sql, { quiet = false } = {}) {
  const res = wrangler(ctx, configPath, environment, ["d1", "execute", database, "--json", "--command", sql]);
  let parsed = null;
  try {
    parsed = parseWranglerJson(res.stdout);
  } catch {
    // Reported below by exit code.
  }
  if (res.code !== 0 || !Array.isArray(parsed)) {
    const error = parsed?.error;
    const said = [error?.text, ...(error?.notes ?? []).map((note) => note.text)].filter(Boolean).join(" ") || res.stderr.trim() || `exit ${res.code}`;
    throw new Error(`wrangler d1 execute on "${database}" failed${quiet ? ` (${WITHHELD})` : `: ${masked(ctx, said)}`}`);
  }
  return parsed.flatMap((set) => set.results ?? []);
}

/**
 * Tables and views the app owns: not SQLite's own (`sqlite_…`), not Cloudflare's (`_cf_…`),
 * the two prefixes the export leaves out. Compared as text: in LIKE, `_` stands for any
 * character, so `_cf_%` would also hide a table named `acf_fields`.
 */
function listObjects(ctx, configPath, environment, database, opts) {
  return query(ctx, configPath, environment, database,
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'view') AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 4) <> '_cf_' ORDER BY type, name", opts);
}

/** `{ table: rows }` for every table. */
export function tableCounts(ctx, configPath, environment, database, opts) {
  const tables = listObjects(ctx, configPath, environment, database, opts).filter((o) => o.type === "table").map((o) => o.name);
  if (tables.length === 0) return {};
  const rows = query(ctx, configPath, environment, database, countSql(tables), opts);
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}

/** Counts every table, `SELECT 'a' AS name, count(*) AS n FROM "a" UNION ALL …`, in as many statements as D1's limit needs. */
export function countSql(tables) {
  const terms = tables.map((t) => `SELECT ${literal(t)} AS name, count(*) AS n FROM ${ident(t)}`);
  const statements = [];
  for (let i = 0; i < terms.length; i += MAX_COMPOUND_TERMS) statements.push(terms.slice(i, i + MAX_COMPOUND_TERMS).join(" UNION ALL "));
  return statements.join("; ");
}

/** The migration files not yet applied, in order. A database with no migrations table has had none. */
export function pendingMigrations(ctx, { path }, environment, database) {
  const dir = resolve(dirname(path), database.migrationsDir);
  if (!existsSync(dir)) return { dir, files: [], pending: [] };
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const read = (sql) => query(ctx, path, environment, database.name, sql).map((r) => r.name);
  const hasTable = read(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${literal(database.migrationsTable)}`).length > 0;
  const applied = hasTable ? read(`SELECT name FROM ${ident(database.migrationsTable)}`) : [];
  return { dir, files, pending: files.filter((f) => !applied.includes(f)) };
}

/** Refuses anything but "the twin of the live database": the right derived name, an id of its own. */
export function seedPair(config) {
  const sources = databasesOf(config, PRODUCTION);
  const targets = databasesOf(config, PREPROD);
  const pairs = [];
  for (const source of sources) {
    const target = targets.find((t) => t.name === twinName(source.name));
    if (!target) throw new Error(`env.${PREPROD} has no database "${twinName(source.name)}" to seed from "${source.name}"`);
    if (!target.id || D1_PLACEHOLDERS.includes(target.id)) throw new Error(`"${target.name}" has no database_id yet; bootstrap --env ${PREPROD} writes it`);
    if (sources.some((s) => s.id === target.id)) throw new Error(`"${target.name}" carries the LIVE database_id; refusing to drop its tables`);
    pairs.push({ source, target });
  }
  const stray = targets.find((t) => !pairs.some((p) => p.target === t));
  if (stray) throw new Error(`env.${PREPROD} binds "${stray.name}", which is the twin of no live database in this config`);
  return pairs;
}

/** `seedPair`, once Cloudflare has confirmed that each target's id belongs to a database of the twin's name. */
async function verifiedPairs(ctx, config) {
  const pairs = seedPair(config);
  for (const { target } of pairs) {
    const actual = (await getD1(ctx.cf, target.id))?.name;
    if (actual !== target.name) throw new Error(`env.${PREPROD} gives "${target.name}" the database_id ${target.id}, which Cloudflare says is the database "${actual}"; refusing to touch it`);
  }
  return pairs;
}

/**
 * Drops every table and view of a pre-prod database. DROP TABLE deletes the table's rows
 * first, which a row that references one of them refuses, so a table goes only after every
 * table that references it. Tables that reference each other in a cycle need the PRAGMA.
 */
function emptyDatabase(ctx, configPath, database) {
  const objects = listObjects(ctx, configPath, PREPROD, database, { quiet: true });
  if (objects.length === 0) return;
  const parents = new Map(objects.map((o) => [o, o.type === "table" ? referencedTables(o.sql ?? "") : new Set()]));
  const tables = dependenciesFirst(objects.filter((o) => o.type === "table"), (table, other) => parents.get(other).has(fold(table.name)));
  const drops = [...tables, ...objects.filter((o) => o.type === "view")].map((o) => `DROP ${o.type === "view" ? "VIEW" : "TABLE"} IF EXISTS ${ident(o.name)}`);
  query(ctx, configPath, PREPROD, database, ["PRAGMA defer_foreign_keys = on", ...drops].join("; "), { quiet: true });
}

/**
 * Fails unless the twin holds what the dump said it would: as many tables as it creates, each
 * with as many rows as it inserts. Returns the twin's `{ table: rows }`.
 */
function checkCopy(ctx, configPath, database, expected) {
  const copied = tableCounts(ctx, configPath, PREPROD, database, { quiet: true });
  const tables = Object.keys(copied).length;
  if (tables !== expected.tables) throw new Error(`the copy in "${database}" has ${tables} table(s), the export has ${expected.tables}`);
  const wrong = [...new Set([...Object.keys(expected.rows), ...Object.keys(copied)])].sort().filter((t) => copied[t] !== (expected.rows[t] ?? 0));
  if (wrong.length > 0) throw new Error(`the copy in "${database}" is not the export: ${wrong.map((t) => `${t} has ${copied[t] ?? "no"} row(s), the export has ${expected.rows[t] ?? 0}`).join("; ")}`);
  return copied;
}

/** Replaces one verified pre-prod database with a copy of its live one. */
function seedDatabase(ctx, configPath, { source, target }, cloneDir) {
  const scratch = mkdtempSync(join(tmpdir(), "portfolio-app-seed-"));
  const dump = join(scratch, "dump.sql");
  const afterSeed = join(cloneDir, AFTER_SEED_FILE);
  let counts;
  try {
    const exported = wrangler(ctx, configPath, PRODUCTION, ["d1", "export", source.name, "--output", dump]);
    if (exported.code !== 0 || !existsSync(dump)) {
      const failed = wranglerFailed(ctx, "wrangler d1 export of the live database failed", exported);
      throw new Error(withSaid(failed.message, failed));
    }
    // The export's own order cannot always be imported; see dump.mjs.
    const expected = orderDump(readFileSync(dump, "utf8"));
    writeFileSync(dump, expected.sql);

    emptyDatabase(ctx, configPath, target.name);
    try {
      const imported = wrangler(ctx, configPath, PREPROD, ["d1", "execute", target.name, "--yes", "--file", dump]);
      if (imported.code !== 0) throw wranglerFailed(ctx, `importing the copy into "${target.name}" failed`, imported);
      counts = checkCopy(ctx, configPath, target.name, expected);
      checkForeignKeys(ctx, configPath, PREPROD, target.name, (tables) => `in the copy (in ${tables})`, { quiet: true });
      if (existsSync(afterSeed)) {
        const cleared = wrangler(ctx, configPath, PREPROD, ["d1", "execute", target.name, "--yes", "--file", afterSeed]);
        if (cleared.code !== 0) throw wranglerFailed(ctx, `${AFTER_SEED_FILE} failed on "${target.name}"`, cleared);
        counts = tableCounts(ctx, configPath, PREPROD, target.name, { quiet: true });
      }
    } catch (err) {
      try {
        emptyDatabase(ctx, configPath, target.name);
      } catch (left) {
        throw new Error(withSaid(`${err.message}; emptying it again failed too (${left.message}), so it may hold prod's rows uncleared: run seed again before anything else`, err));
      }
      throw new Error(withSaid(`${err.message}; "${target.name}" was emptied again, so it holds no uncleared copy of prod`, err));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  ctx.log(`seeded "${target.name}" from a copy of prod: ${Object.keys(counts).length} table(s), ${total} row(s); every table had the export's row count, 0 foreign-key violations${existsSync(afterSeed) ? `; ${AFTER_SEED_FILE} applied` : ""}`);
  for (const [table, n] of Object.entries(counts)) ctx.log(`  ${table}: ${n}`);
}

/** Fails on any row of `PRAGMA foreign_key_check`; `state` says what is true of the migrations by then. */
function checkForeignKeys(ctx, configPath, environment, database, state, opts) {
  const violations = query(ctx, configPath, environment, database, "PRAGMA foreign_key_check", opts);
  if (violations.length === 0) return;
  const tables = [...new Set(violations.map((v) => v.table))].join(", ");
  throw new Error(`"${database}" has ${violations.length} foreign-key violation(s) ${state(tables)}`);
}

/**
 * Replaces each pre-prod database of `loaded` with a copy of its live one.
 * `ctx = { run, env, log, cf }`; `cloneDir` is where `preprod/after-seed.sql` is looked for;
 * `done` collects the names seeded, across the configs of one run.
 */
export async function seedConfig(ctx, loaded, { cloneDir, done }) {
  for (const pair of await verifiedPairs(ctx, loaded.config)) {
    // Two Worker configs of one app may bind the same database; it is copied once.
    if (done.has(pair.target.name)) continue;
    done.add(pair.target.name);
    seedDatabase(ctx, loaded.path, pair, cloneDir);
  }
}

/**
 * Applies the pending migrations of every database `loaded` binds in `environment`.
 * `ctx = { run, env, log, cf }`; `done` collects the names migrated, across the configs of one run.
 * Returns the number of migrations applied.
 */
export async function migrateConfig(ctx, loaded, { environment, cloneDir, done }) {
  const { log } = ctx;
  let applied = 0;
  const noneLeft = (tables) => `(in ${tables}) with no migration left to apply — restore to the bookmark an earlier run printed, or fix forward`;
  // A config with a live database and no twin for it must not read as "nothing to migrate".
  const pairs = environment === PREPROD ? await verifiedPairs(ctx, loaded.config) : [];
  for (const database of databasesOf(loaded.config, environment)) {
    // A database bound by two configs is migrated by the first that has its migration files.
    if (done.has(database.name)) continue;
    let state = pendingMigrations(ctx, loaded, environment, database);
    if (state.files.length === 0) {
      log(`"${database.name}": no migration files in ${state.dir} — nothing to do`);
      continue;
    }
    done.add(database.name);
    if (state.pending.length === 0) {
      checkForeignKeys(ctx, loaded.path, environment, database.name, noneLeft);
      log(`"${database.name}": all ${state.files.length} migration(s) are applied, 0 foreign-key violations — nothing to do`);
      continue;
    }
    if (environment === PREPROD) {
      log(`"${database.name}": ${state.pending.length} migration(s) pending — refreshing it from prod first, so they run on today's data`);
      seedDatabase(ctx, loaded.path, pairs.find((p) => p.target.name === database.name), cloneDir);
      state = pendingMigrations(ctx, loaded, environment, database);
      if (state.pending.length === 0) {
        checkForeignKeys(ctx, loaded.path, environment, database.name, noneLeft);
        log(`"${database.name}": prod already has every migration — nothing left to apply`);
        continue;
      }
    }
    log(`"${database.name}": applying ${state.pending.join(", ")}`);
    if (database.id) {
      log(`  Time Travel bookmark before the migration (restore point): ${await d1Bookmark(ctx.cf, database.id)}`);
    }
    const before = tableCounts(ctx, loaded.path, environment, database.name);
    const res = wrangler(ctx, loaded.path, environment, ["d1", "migrations", "apply", database.name]);
    if (res.code !== 0) throw new Error(`wrangler d1 migrations apply on "${database.name}" failed (exit ${res.code}):\n${masked(ctx, (res.stderr.trim() || res.stdout.trim()).split("\n").slice(-12).join("\n"))}`);
    checkForeignKeys(ctx, loaded.path, environment, database.name,
      (tables) => `after the migration (in ${tables}); it was applied and is NOT rolled back — restore to the bookmark above, or fix forward`);
    const after = tableCounts(ctx, loaded.path, environment, database.name);
    log(`  applied ${state.pending.length} migration(s); 0 foreign-key violations; rows per table, before → after:`);
    for (const table of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const was = before[table] ?? "(new)";
      const is = after[table] ?? "(dropped)";
      if (was !== is) log(`    ${table}: ${was} → ${is}`);
    }
    const unchanged = Object.keys(after).filter((t) => before[t] === after[t]).length;
    log(`    ${unchanged} table(s) unchanged`);
    applied += state.pending.length;
  }
  return applied;
}
