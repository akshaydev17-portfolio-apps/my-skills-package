// migrate and seed: the D1 step of a deploy, the same in every app.
//
// Both drive wrangler, at one pinned version for every app, through `run`, with the narrow
// deploy token in the child's environment (never an argv). `--local` swaps wrangler's
// `--remote` for `--local`, which is how the flow is rehearsed on a throwaway database.
//
// migrate, for each database a config binds:
//   1. which migration files are not yet in the database's migrations table
//   2. pre-prod only, and only if one is pending: seed first, so the migration runs on a
//      copy of today's prod at prod's schema level
//   3. print the Time Travel bookmark (the point to restore to), then
//      `wrangler d1 migrations apply`
//   4. `PRAGMA foreign_key_check` must come back empty
//   5. print each table's row count before and after
// `wrangler d1 migrations apply` reports no rows read or written, only the commands it ran,
// so the row counts per table are what stands in for a forecast of the same migration on prod.
//
// seed (pre-prod only) replaces the pre-prod database with a copy of prod:
//   export prod → drop everything in the twin → import the dump → run the app's
//   `preprod/after-seed.sql` if it has one → delete the dump.
// The dump carries prod's migrations table, so afterwards the twin is at exactly prod's
// schema level (wrangler 4.152.0, local databases; test/fixtures/wrangler-d1-lab.json).
// The dump holds real rows and may pass through a public CI log, so seed prints table and
// row counts only and withholds wrangler's own output, which can quote a row in an error.
// It refuses any target that is not the derived twin of its source.

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { d1Bookmark } from "./cloudflare.mjs";
import { databasesOf } from "./configs.mjs";
import { PREPROD, PRODUCTION, twinName } from "./env.mjs";
import { D1_PLACEHOLDERS } from "./wrangler-config.mjs";

/** The one wrangler every app's D1 step runs: the version the export-and-import behaviour was observed on. */
export const WRANGLER_VERSION = "4.152.0";
export const AFTER_SEED_FILE = "preprod/after-seed.sql";

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Runs wrangler against one config. `ctx = { run, env, local }`; returns `{ code, stdout, stderr }`. */
function wrangler({ run, env = {}, local = false }, configPath, environment, args) {
  const where = local ? "--local" : "--remote";
  const full = ["--yes", `wrangler@${WRANGLER_VERSION}`, ...args, where, "--config", configPath, ...(environment === PREPROD ? ["--env", PREPROD] : [])];
  return run("npx", full, { cwd: dirname(configPath), env: { ...env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } });
}

/** The first JSON value in wrangler's stdout: with `--json` it is the whole output, bar a banner some versions print first. */
export function parseWranglerJson(stdout) {
  const start = stdout.search(/[[{]/);
  if (start === -1) throw new Error("wrangler printed no JSON");
  return JSON.parse(stdout.slice(start));
}

/**
 * Runs SQL and returns the rows of its last statement. `quiet` withholds wrangler's own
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
    const said = parsed?.error?.text ?? (res.stderr.trim() || `exit ${res.code}`);
    throw Object.assign(new Error(`wrangler d1 execute on "${database}" failed${quiet ? " (its output is withheld: it can quote rows)" : `: ${said}`}`), { said });
  }
  return parsed.at(-1)?.results ?? [];
}

/** Tables and views the app owns: not SQLite's own, not Cloudflare's. */
function listObjects(ctx, configPath, environment, database, opts) {
  return query(ctx, configPath, environment, database,
    "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name", opts);
}

/** `{ table: rows }` for every table. */
export function tableCounts(ctx, configPath, environment, database, opts) {
  const tables = listObjects(ctx, configPath, environment, database, opts).filter((o) => o.type === "table").map((o) => o.name);
  if (tables.length === 0) return {};
  const rows = query(ctx, configPath, environment, database, countSql(tables), opts);
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}

/** One statement counting every table: `SELECT 'a' AS name, count(*) AS n FROM "a" UNION ALL …`. */
export function countSql(tables) {
  return tables.map((t) => `SELECT '${String(t).replace(/'/g, "''")}' AS name, count(*) AS n FROM ${ident(t)}`).join(" UNION ALL ");
}

/** The migration files not yet applied, in order. A database with no migrations table has had none. */
export function pendingMigrations(ctx, { path }, environment, database) {
  const dir = resolve(dirname(path), database.migrationsDir);
  if (!existsSync(dir)) return { dir, files: [], pending: [] };
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  let applied = [];
  try {
    applied = query(ctx, path, environment, database.name, `SELECT name FROM ${ident(database.migrationsTable)}`).map((r) => r.name);
  } catch (err) {
    if (!/no such table/i.test(err.said ?? "")) throw err;
  }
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
  return pairs;
}

/**
 * Replaces each pre-prod database of `loaded` with a copy of its live one.
 * `ctx = { run, env, local, log }`; `cloneDir` is where `preprod/after-seed.sql` is looked for;
 * `done` collects the names seeded, across the configs of one run.
 */
export function seedConfig(ctx, loaded, { cloneDir, done = new Set() }) {
  const { log } = ctx;
  const quiet = { quiet: true };
  for (const { source, target } of seedPair(loaded.config)) {
    // Two Worker configs of one app may bind the same database; it is copied once.
    if (done.has(target.name)) continue;
    done.add(target.name);
    const scratch = mkdtempSync(join(tmpdir(), "portfolio-app-seed-"));
    const dump = join(scratch, "dump.sql");
    try {
      const exported = wrangler(ctx, loaded.path, PRODUCTION, ["d1", "export", source.name, "--output", dump]);
      if (exported.code !== 0 || !existsSync(dump)) throw new Error(`wrangler d1 export of the live database failed (exit ${exported.code}; its output is withheld)`);

      const objects = listObjects(ctx, loaded.path, PREPROD, target.name, quiet);
      if (objects.length > 0) {
        const drops = objects.map((o) => `DROP ${o.type === "view" ? "VIEW" : "TABLE"} IF EXISTS ${ident(o.name)}`);
        query(ctx, loaded.path, PREPROD, target.name, ["PRAGMA defer_foreign_keys = on", ...drops].join("; "), quiet);
      }
      const imported = wrangler(ctx, loaded.path, PREPROD, ["d1", "execute", target.name, "--yes", "--file", dump]);
      if (imported.code !== 0) throw new Error(`importing the copy into "${target.name}" failed (exit ${imported.code}; wrangler's output is withheld: it can quote rows)`);

      const afterSeed = join(cloneDir, AFTER_SEED_FILE);
      if (existsSync(afterSeed)) {
        const cleared = wrangler(ctx, loaded.path, PREPROD, ["d1", "execute", target.name, "--yes", "--file", afterSeed]);
        if (cleared.code !== 0) throw new Error(`${AFTER_SEED_FILE} failed on "${target.name}" (exit ${cleared.code}; wrangler's output is withheld)`);
      }
      const counts = tableCounts(ctx, loaded.path, PREPROD, target.name, quiet);
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      log(`seeded "${target.name}" from a copy of prod: ${Object.keys(counts).length} table(s), ${total} row(s)${existsSync(afterSeed) ? `; ${AFTER_SEED_FILE} applied` : ""}`);
      for (const [table, n] of Object.entries(counts)) log(`  ${table}: ${n}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/**
 * Applies the pending migrations of every database `loaded` binds in `environment`.
 * `ctx = { run, env, local, log, cf }` (`cf` only for the bookmark, remote only).
 * Returns the number of migrations applied.
 */
export async function migrateConfig(ctx, loaded, { environment, cloneDir, done = new Set() }) {
  const { log } = ctx;
  let applied = 0;
  // A config with a live database and no twin for it must not read as "nothing to migrate".
  if (environment === PREPROD) seedPair(loaded.config);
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
      log(`"${database.name}": all ${state.files.length} migration(s) are applied — nothing to do`);
      continue;
    }
    if (environment === PREPROD) {
      log(`"${database.name}": ${state.pending.length} migration(s) pending — refreshing it from prod first, so they run on today's data`);
      seedConfig(ctx, loaded, { cloneDir });
      state = pendingMigrations(ctx, loaded, environment, database);
      if (state.pending.length === 0) {
        log(`"${database.name}": prod already has every migration — nothing left to apply`);
        continue;
      }
    }
    log(`"${database.name}": applying ${state.pending.join(", ")}`);
    if (!ctx.local && database.id) {
      log(`  Time Travel bookmark before the migration (restore point): ${await d1Bookmark(ctx.cf, database.id)}`);
    }
    const before = tableCounts(ctx, loaded.path, environment, database.name);
    const res = wrangler(ctx, loaded.path, environment, ["d1", "migrations", "apply", database.name]);
    if (res.code !== 0) throw new Error(`wrangler d1 migrations apply on "${database.name}" failed (exit ${res.code}):\n${(res.stderr.trim() || res.stdout.trim()).split("\n").slice(-12).join("\n")}`);
    const violations = query(ctx, loaded.path, environment, database.name, "PRAGMA foreign_key_check");
    if (violations.length > 0) {
      const tables = [...new Set(violations.map((v) => v.table))].join(", ");
      throw new Error(`"${database.name}" has ${violations.length} foreign-key violation(s) after the migration (in ${tables}); it was applied and is NOT rolled back — restore to the bookmark above, or fix forward`);
    }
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
