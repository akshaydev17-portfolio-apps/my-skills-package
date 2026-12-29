// migrate and seed: the D1 step of a deploy, the same in every app.
//
// Both drive wrangler, at one pinned version for every app, through `run`, with the narrow
// deploy token in the child's environment (never an argv).
//
// migrate, for each database a config binds:
//   1. which migration files are not yet in the database's migrations table
//   2. pre-prod only, and only if one is pending: seed that database first, so the migration
//      runs on a copy of today's prod at prod's schema level
//   3. print the Time Travel bookmark (the point to restore to; none for a copy that lacks a
//      declared contact column, which may hold addresses not replaced yet), then
//      `wrangler d1 migrations apply`
//   4. pre-prod only: replace the declared contact columns the seed did not find, redact the
//      declared free-text columns, scan every column but the contact columns for an address,
//      as the seed does (a column declared as not an address is held to its shape instead),
//      and prove the contact columns; also when a migration
//      failed, since one before it may have been applied (unless the seed did not find a
//      declared column: then a failed migration empties the database at once)
//   5. `PRAGMA foreign_key_check` must come back empty; it runs when nothing was pending too,
//      so re-running a step that failed on it fails again
//   6. print which tables' row counts the migration changed: their names, never a count
// `wrangler d1 migrations apply` reports no rows read or written, only the commands it ran,
// so the tables whose row count changed are what stands in for a forecast of the same migration
// on prod.
//
// seed (pre-prod only) replaces the pre-prod database with a copy of prod:
//   export prod → put the dump in an order D1 can import (dump.mjs) → drop everything in the
//   twin → import the dump → replace other people's addresses in the app's contact columns and
//   prove it (contacts.mjs) → check the copy → run the app's `preprod/after-seed.sql` if it
//   has one → redact the declared free-text columns and scan every column but the contact
//   columns for an email address (`redactAndScan`) → prove the contact columns again, if
//   after-seed.sql or a redaction ran → delete the dump.
// The check: the twin has as many tables as the dump creates, each with as many rows as the
// dump inserts, and `PRAGMA foreign_key_check` is empty. It runs before after-seed.sql, which
// may delete rows.
// The contact columns come first of all, so the copy holds other people's addresses for as
// short a time as a separate step allows. A seed copies prod's schema, and the declaration is
// the repo's: a declared column the copy does not have fails a seed on its own. Only migrate
// goes on, since it applies the pending migrations and then replaces and proves that column in
// the same run; if anything fails before that, it empties the twin. For those two steps seed
// prints one yes/no line per column and nothing else: no count, no value. For the check it
// prints one line too, `counts match: yes` or `counts match: no`, and fails on no.
// The scan comes after all that writes, on the copy as the seed leaves it, so that rows `after-seed.sql`
// deletes are not held against the app and rows it adds are looked at. It reads every row of
// every table once. An address in any of them fails the seed, a free-text column
// included, and the message names the table and the column and nothing else. An app's triggers
// fire on the redaction, and may write into any table, so the contact columns, which the scan
// leaves out, are proved after it.
// A column declared as holding an `@` and no address (`notAddress`) is kept as copied, and the
// same scan holds each of its values to the declared shape (contacts.mjs, "the shape"); the seed
// prints one yes line for it. A seed on its own fails when the copy lacks such a column, as it
// does for a contact column; inside migrate it waits for the migrations, after which the column
// must be there.
// The dump carries prod's migrations table, so afterwards the twin is at exactly prod's
// schema level (wrangler 4.152.0, local databases; test/fixtures/wrangler-d1-lab.json).
//
// What reaches the output. The log of a deploy job may be public (three of the apps' repos are),
// and so are a job's summary, its annotations and its artifacts: a runner has no place that
// only the owner can read afterwards. So neither command prints a figure about the data, in any
// environment, on success or on failure: no row count, per table or in total, no number of
// tables, no number of violations, no value, no row, no statement text. Nor do they say how many
// migrations are pending or applied. They print names (databases, tables, columns, migration
// files), yes/no lines, and the Time Travel bookmark. No option prints the counts: a person who
// wants them queries the database on their own machine.
// wrangler's own output is never passed on as it is: every child process's stdout and stderr is
// captured. Of a failed command the one thing printed is the error reason with its SQLite or D1
// code (`errorReason`), each number in it shown as `#`, because a failure nobody can read cannot
// be fixed; without such a reason, and when a query that drops, counts or checks the copy
// fails, only that the output is withheld. That holds for a failed migration too.
// If the import, the contact columns, the check, after-seed.sql or the scan fails, the twin is emptied
// again: it never keeps prod's rows uncleared, and the next migrate finds every migration pending and seeds afresh.
//
// Neither touches a pre-prod database that is not the derived twin of a live one: the config
// must say so, and so must Cloudflare, asked for the name of the database the id belongs to.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { d1Bookmark, getD1 } from "./cloudflare.mjs";
import { databasesOf } from "./configs.mjs";
import { CONTACTS_FILE, OWNER_EMAIL_HOW, SCAN_READ_SQL, SCAN_TABLE, columnKey, columnLabel, entriesFor, foldName, freeTextFor, notAddressFor, placeholderFormSql, proofSql, provesPlaceholders, rewriteSql, scanFileSql, scanParts } from "./contacts.mjs";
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

/** Text wrangler printed, without its colour codes, the deploy token, the account id or the owner's address. */
export function masked({ env = {}, contacts = null }, text) {
  let words = String(text).replace(/\u001b\[[0-9;]*m/g, "");
  for (const secret of [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID]) if (secret) words = words.split(secret).join("***");
  // The address is compared without regard to case, so it is masked without regard to case.
  if (contacts?.owner) words = words.replace(new RegExp(contacts.owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "***");
  return words.replace(/\/accounts\/[0-9a-f]{32}/gi, "/accounts/***");
}

const WITHHELD = "wrangler's output is withheld, since it can quote rows and figures about them: to see it, repeat the step on a local database on your own machine (the README's `seed` section says how)";

/**
 * A reason of wrangler's with nothing in it that could be a figure about the data or a person's
 * address: every word that starts with a digit (a row, an offset, a size, a duration: `48213`,
 * `12.4`, `812ms`, `0x1F`) becomes `#`, and anything around an `@` becomes `…`. A name that holds
 * a digit, such as `d1_migrations`, starts with a letter and stays.
 */
const withoutFigures = (reason) => reason
  .replace(/[^\s"'<>(),;:]*@[^\s"'<>(),;:]*/g, "…")
  .replace(/[A-Za-z_]\w*|\d\w*(?:[.,]\d\w*)*/g, (word) => (/^\d/.test(word) ? "#" : word));

/**
 * For an unnamed CHECK constraint SQLite gives the constraint's expression, unquoted, where it
 * gives the name of a named one. A bare identifier stays; anything else becomes `…`.
 */
const withoutCheckExpression = (reason) => reason
  .replace(/(\bCHECK constraint failed:\s*)(.*?)(:?\s*)$/i, (_, lead, what, tail) => `${lead}${/^[A-Za-z_]\w*$/.test(what) ? what : "…"}${tail}`);

/**
 * The reason lines of a failed wrangler command that handled prod's rows, and nothing else it
 * printed: `[ERROR]`, what follows it on that line, up to a SQLite code (`SQLITE_…`) or a D1 one
 * (`[code: …]`). For a refused API call wrangler puts the reason under its `[ERROR]` line; it is
 * read from there. Everything from the first `VALUES (` to the end of the text is dropped before
 * the search, and what a reason has in quotes is replaced by `"…"`, since SQLite quotes the
 * statement there, and so is the expression of an unnamed CHECK constraint, by `…`
 * (`withoutCheckExpression`). Every number in a reason is replaced by `#` (`withoutFigures`): D1 may say
 * which row, at what offset or of what size, and those are figures about the data. The code that
 * ends the reason stays as it is. The token and account id are masked. One more line is read: which
 * migration file failed, `[ERROR] Migration <file> failed`, the file's name being the repo's own.
 * Empty when there is no such line.
 */
export function errorReason(ctx, text) {
  const words = masked(ctx, text).replace(/\bVALUES\s*\([^]*$/i, "").replace(/["'].*["']/g, '"…"');
  const reasons = words.matchAll(/\[ERROR\][^\S\n]*(?:Migration ([\w.-]+\.sql) failed\b|(?:A request to the Cloudflare API \([^)\n]*\) failed\.\s*)?([^\n]*?)(\bSQLITE_[A-Z_]+|\[code: \d+\]))/g);
  return [...reasons].map(([, migration, said, code]) => `[ERROR] ${migration ? `Migration ${migration} failed` : `${withoutFigures(withoutCheckExpression(said))}${code}`}`).join("\n");
}

/** A failed wrangler command as an Error: what failed, its exit code, and as `said` the reason, or that the output is withheld. */
function wranglerFailed(ctx, what, res) {
  const reason = errorReason(ctx, res.stderr.trim() || res.stdout.trim());
  const said = reason ? `wrangler's reason:\n${reason.replace(/^/gm, "    ")}` : WITHHELD;
  return Object.assign(new Error(`${what} (exit ${res.code})`), { said });
}

/** The error's message with its `said` under it, when it carries that. */
const withSaid = (message, err) => (err.said ? `${message}\n  ${err.said}` : message);

/** Runs `work`; an error that leaves it carries its `said` in its message, which is what the command line prints. */
async function saying(work) {
  try {
    return await work();
  } catch (err) {
    throw err.said ? new Error(withSaid(err.message, err)) : err;
  }
}

/**
 * Runs SQL and returns the rows of each of its statements, in order: one list per statement.
 * When it fails, the error carries wrangler's reason as `errorReason` reads it and nothing else
 * of what wrangler printed; `quiet` withholds the reason too, for the steps that handle real rows.
 */
function querySets(ctx, configPath, environment, database, sql, { quiet = false } = {}) {
  const res = wrangler(ctx, configPath, environment, ["d1", "execute", database, "--json", "--command", sql]);
  let parsed = null;
  try {
    parsed = parseWranglerJson(res.stdout);
  } catch {
    // Reported below by exit code.
  }
  if (res.code !== 0 || !Array.isArray(parsed)) {
    const error = parsed?.error;
    const said = [error?.text, ...(error?.notes ?? []).map((note) => note.text)].filter(Boolean).join(" ") || res.stderr.trim();
    // With `--json` wrangler prints the error as JSON, with no `[ERROR]` in front of it.
    const reason = quiet ? "" : errorReason(ctx, said.includes("[ERROR]") ? said : `[ERROR] ${said}`).replace(/\n/g, "; ");
    throw new Error(`wrangler d1 execute on "${database}" failed${reason ? `: ${reason}` : ` (${WITHHELD})`}`);
  }
  return parsed.map((set) => set.results ?? []);
}

/** `querySets`, as one list: the rows of all the statements, in order. */
const query = (...args) => querySets(...args).flat();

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
 * Compares the twin with what the dump said it would hold: as many tables as it creates, each
 * with as many rows as it inserts. Logs the one line a log gets about it, `counts match: yes` or
 * `counts match: no`, and throws on no. Neither the line nor the error holds a number or says
 * which tables differ.
 */
function checkCopy(ctx, configPath, database, expected) {
  const copied = tableCounts(ctx, configPath, PREPROD, database, { quiet: true });
  const tables = [...new Set([...Object.keys(expected.rows), ...Object.keys(copied)])];
  const match = Object.keys(copied).length === expected.tables && tables.every((t) => copied[t] === (expected.rows[t] ?? 0));
  ctx.log(`  counts match: ${match ? "yes" : "no"}`);
  if (!match) throw new Error(`the copy in "${database}" does not have the export's tables and rows`);
}

/**
 * Runs `work` on a pre-prod database that holds a copy of prod; if it throws, the database is
 * emptied again before the error goes on, so it never keeps rows that were not cleared.
 */
async function orEmptied(ctx, configPath, database, work) {
  try {
    return await work();
  } catch (err) {
    try {
      emptyDatabase(ctx, configPath, database);
    } catch (left) {
      throw Object.assign(new Error(`${err.message}; emptying it again failed too (${left.message}), so it may hold prod's rows uncleared: run seed again before anything else`), { said: err.said });
    }
    throw Object.assign(new Error(`${err.message}; "${database}" was emptied again, so it holds no uncleared copy of prod`), { said: err.said });
  }
}

const labels = (entries) => entries.map(columnLabel).join(", ");

/** What to do about a declared column that was not found. */
const FIX_DECLARATION = "correct the entry if its name is misspelt or the column was renamed; take an entry out only when live no longer has its column, after the release that drops it";

/** The tables `entries` name, each once. */
const tablesOf = (entries) => [...new Map(entries.map((e) => [foldName(e.table), e.table])).values()];

/** Whether a row of `PRAGMA table_xinfo` is a generated column, virtual or stored. */
const isGenerated = ({ hidden }) => hidden === 2 || hidden === 3;

/** What to do about an address in a generated column, whether an entry names the column or not. */
const CLEAN_SOURCES = `a generated column cannot be changed: change the columns it is computed from in ${AFTER_SEED_FILE}, which runs before the scan (declaring those columns helps only when one of them holds the whole address by itself, not half of it)`;

/**
 * Reads the tables of `entries` and returns `has(entry, column)`: whether the entry's table is
 * there with that column, one that can be written; and `generated(entry, column)`: whether it is
 * there with that column as a generated one.
 */
function readColumns(ctx, configPath, database, entries) {
  const tables = tablesOf(entries);
  if (tables.length === 0) return { has: () => false, generated: () => false };
  const schema = querySets(ctx, configPath, PREPROD, database, tables.map((table) => `PRAGMA table_xinfo(${ident(table)})`).join("; "), { quiet: true });
  if (schema.length !== tables.length) throw new Error(`reading the tables of the contact columns of "${database}" did not answer for every table`);
  const columnsOf = new Map(tables.map((table, i) => [foldName(table), new Map(schema[i].map((column) => [foldName(column.name), column]))]));
  const find = (entry, column) => columnsOf.get(foldName(entry.table)).get(foldName(column));
  return {
    has: (entry, column) => find(entry, column)?.hidden === 0,
    generated: (entry, column) => isGenerated(find(entry, column) ?? {}),
  };
}

/** Throws when an entry declared for `source`, of either kind, names a generated column of the pre-prod database: no UPDATE can clean it. */
function refuseGenerated(ctx, configPath, database, source) {
  const entries = [...entriesFor(ctx.contacts.listed, source), ...freeTextFor(ctx.contacts.listed, source)];
  const { generated } = readColumns(ctx, configPath, database, entries);
  const computed = entries.filter((entry) => generated(entry, entry.column));
  if (computed.length > 0) throw new Error(`${CONTACTS_FILE} names ${labels(computed)}, and ${CLEAN_SOURCES}, and take the entry out`);
}

/**
 * Replaces other people's addresses in the declared columns of a pre-prod database, then proves
 * it: per column, no value is left that is neither the owner's address nor its row's
 * placeholder. Returns `{ lines, present, lagging }`: a yes line per column proved, the entries
 * proved, and those whose table or column the database does not have (prod's schema may be
 * behind the repo's).
 * Throws when a column cannot be rewritten or its proof says no.
 *
 * The owner's address is in one place only: the SQL file of the rewrite, which is written into
 * a directory of its own outside the checkout and deleted as soon as wrangler has run it. It is
 * in no argument of a child process, and the proof's query does not name it: the values it
 * returns are compared here, in memory, and never printed. A trigger on a declared table would
 * fire on the rewrite and change rows the copy must keep as they are, so those triggers are
 * dropped for the rewrite and made again, word for word, in the same file.
 */
function replaceContacts(ctx, configPath, database, entries) {
  const { has } = readColumns(ctx, configPath, database, entries);
  const lagging = entries.filter((entry) => !has(entry, entry.column));
  const present = entries.filter((entry) => has(entry, entry.column));
  const noId = present.filter((entry) => !has(entry, entry.id));
  if (noId.length > 0) throw new Error(`${CONTACTS_FILE} builds the placeholder of ${labels(noId)} from an "id" column the table does not have (${noId.map((e) => `"${e.id}"`).join(", ")})`);
  if (present.length === 0) return { lines: [], present, lagging };

  const triggers = query(ctx, configPath, PREPROD, database, `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) IN (${tablesOf(present).map((table) => `lower(${literal(table)})`).join(", ")})`, { quiet: true });
  const scratch = mkdtempSync(join(tmpdir(), "portfolio-app-contacts-"));
  try {
    const file = join(scratch, "contacts.sql");
    writeFileSync(file, `${[
      ...triggers.map((trigger) => `DROP TRIGGER ${ident(trigger.name)};`),
      ...present.map((entry) => `${rewriteSql(entry, ctx.contacts.owner)};`),
      ...triggers.map((trigger) => `${trigger.sql};`),
    ].join("\n")}\n`, { mode: 0o600 });
    const res = wrangler(ctx, configPath, PREPROD, ["d1", "execute", database, "--yes", "--file", file]);
    if (res.code !== 0) throw wranglerFailed(ctx, `replacing other people's addresses in the contact columns of "${database}" failed`, res);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { lines: proveContacts(ctx, configPath, database, present, proofSql), present, lagging };
}

/** The proof alone, for columns the database has, by the query `sqlOf` makes: a yes line per entry, or it throws. */
function proveContacts(ctx, configPath, database, present, sqlOf) {
  if (present.length === 0) return [];
  const proofs = querySets(ctx, configPath, PREPROD, database, present.map(sqlOf).join("; "), { quiet: true });
  if (proofs.length !== present.length) throw new Error(`the check of the contact columns of "${database}" did not answer for every column`);
  const unproved = present.filter((entry, i) => !provesPlaceholders(proofs[i], ctx.contacts.owner));
  if (unproved.length > 0) throw new Error(`contact columns: ${labels(unproved)}: placeholders verified: no`);
  return present.map((entry) => `contact columns: ${columnLabel(entry)}: placeholders verified: yes`);
}

/** A virtual table stores nothing under its own name: what it holds is in the tables it keeps beside it. */
const isVirtual = (object) => /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(object.sql ?? "");

/**
 * Redacts the free-text columns that the declaration of `source`, the live database, names, then
 * scans every column of the pre-prod one that is not a declared contact column for a value
 * shaped like an email address that is neither the owner's nor a placeholder (contacts.mjs says
 * what that is, exactly). Returns `{ lines, absent }`: the lines for the log, and the declared
 * not-an-address columns that no table stores. Throws when a column holds one,
 * declared free text or not: the message names table and column, never a value, a row or how
 * many.
 *
 * A column declared as holding an `@` and no address is in the same scan, under its own rule:
 * each value that is not NULL is text of the declared pattern, with the pattern's scheme directly
 * after its last `@` and nothing shaped like an address before it. A column that holds another
 * value fails the run in the same way, by table and column. `absentShapes` says what a declared
 * column of that kind means when no table of the database stores it: "fail" (a seed on its own),
 * "wait" (a seed that migrations follow), or, after the migrations, the list of those the seed
 * did not find, which must be there now.
 *
 * Which columns. Every column of every table the app owns, whatever type it declares: in
 * SQLite a declared type is an affinity, so a column declared INTEGER stores `ada@example.com`
 * as text all the same. The two kinds that cannot hold text, a rowid alias (`INTEGER PRIMARY
 * KEY`) and a column of a STRICT table declared INT, INTEGER, REAL or BLOB, are scanned like
 * the rest and never match, because the scan asks each value what it is stored as and looks
 * at text only. So no table is left out for its declared types, and a value stored as a BLOB
 * is not looked at, whatever its bytes spell. Generated columns are columns (`table_xinfo`
 * lists them; `table_info` would not). Not scanned: a view, which stores nothing; a virtual
 * table, whose text is in the ordinary tables it keeps beside it, which are scanned under
 * their own names; SQLite's and Cloudflare's own tables (`sqlite_…`, `_cf_…`), which the copy
 * does not carry. A WITHOUT ROWID table is scanned like any other.
 *
 * One statement reads the rows of a table once for up to `SCAN_COLUMNS` of its columns; a
 * wider table takes several. The redaction's statements stand before them in the same file. All
 * name the owner's address, so they go in a file of their own, as the rewrite does, written
 * outside the checkout and deleted at once; the file leaves one row for each scan statement in
 * a table of the twin that the next query reads and drops, and that row holds the table's name,
 * the part of it that was scanned and a 0 or 1 for each column.
 */
function redactAndScan(ctx, configPath, database, source, { absentShapes = "fail" } = {}) {
  const { listed, owner } = ctx.contacts;
  const replaced = new Set(entriesFor(listed, source).map(columnKey));
  const freeText = freeTextFor(listed, source);
  const shapes = notAddressFor(listed, source);
  const { columnsOf, computed } = scannedColumns(ctx, configPath, database);
  const absent = absentFrom(columnsOf, shapes);
  const awaited = absentShapes === "fail" ? absent : absentShapes === "wait" ? [] : absent.filter((entry) => absentShapes.some((missing) => columnKey(missing) === columnKey(entry)));
  if (awaited.length > 0) {
    throw new Error(absentShapes === "fail"
      ? `${CONTACTS_FILE} names ${labels(awaited)} as "notAddress", which the copy in "${database}" does not have, so its values could not be held to their shape: if a pending migration brings it, run migrate --env ${PREPROD}, which seeds, migrates and then verifies it; otherwise ${FIX_DECLARATION}`
      : `${CONTACTS_FILE} names ${labels(awaited)} as "notAddress", which "${database}" had neither before nor after the migrations: ${FIX_DECLARATION}`);
  }
  const shapeOf = new Map(shapes.map((entry) => [columnKey(entry), entry]));
  // A declared contact column was replaced and proved just now, strictly; the scan is for the rest.
  const plan = columnsOf.map(({ table, columns }) => ({ table, columns: columns.filter((column) => !replaced.has(columnKey({ table, column }))) })).filter(({ columns }) => columns.length > 0);

  const parts = scanParts(plan);
  const declaredText = new Set(freeText.map(columnKey));
  const toRedact = plan.map(({ table, columns }) => ({ table, columns: columns.filter((column) => declaredText.has(columnKey({ table, column }))) })).filter(({ columns }) => columns.length > 0);

  const found = [];
  if (parts.length > 0) {
    const scratch = mkdtempSync(join(tmpdir(), "portfolio-app-scan-"));
    try {
      const file = join(scratch, "scan.sql");
      writeFileSync(file, scanFileSql(parts, owner, toRedact, (table, column) => shapeOf.get(columnKey({ table, column }))), { mode: 0o600 });
      const res = wrangler(ctx, configPath, PREPROD, ["d1", "execute", database, "--yes", "--file", file]);
      if (res.code !== 0) throw wranglerFailed(ctx, `${toRedact.length > 0 ? "redacting the free-text columns and " : ""}scanning the columns of "${database}" for email addresses failed`, res);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const [answers = []] = querySets(ctx, configPath, PREPROD, database, SCAN_READ_SQL, { quiet: true });
    for (const { table, part, columns } of parts) {
      const flags = String(answers.find((row) => row.name === table && row.part === part)?.flags ?? "");
      // No answer is not "no address": a table, or a part of one, the scan did not report on fails the run.
      if (answers.length !== parts.length || flags.length !== columns.length || /[^01]/.test(flags)) throw new Error(`the scan of "${database}" for email addresses did not answer for every table and column`);
      found.push(...columns.filter((_, i) => flags[i] === "1").map((column) => ({ table, column })));
    }
  }

  const whose = owner ? "neither the owner's nor a placeholder" : `not a placeholder (the owner's address did not reach this run, so the owner's own counts as anyone's: ${OWNER_EMAIL_HOW})`;
  const broken = found.filter((column) => shapeOf.has(columnKey(column)));
  const stray = found.filter((column) => !declaredText.has(columnKey(column)) && !shapeOf.has(columnKey(column)));
  const strayComputed = stray.filter((column) => computed.has(columnKey(column)));
  const strayPlain = stray.filter((column) => !computed.has(columnKey(column)));
  const problems = [];
  if (strayPlain.length > 0) {
    problems.push(`${CONTACTS_FILE} does not name ${labels(strayPlain)}, and in "${database}" a value there is shaped like an email address that is ${whose}: declare each in ${CONTACTS_FILE}, as a contact column ({ "table", "column", "id" }) so that the whole value is replaced, or, when it is free text in which people may have written an address, as { "table", "column", "freeText": "<the reason>" } so that the addresses inside it are, or, when its values hold an at sign and are not addresses (a model's name joined to a URL), as { "table", "column", "notAddress": "<the reason>", "pattern": "<their shape>" } so that the copy keeps them and each is held to that shape`);
  }
  if (strayComputed.length > 0) problems.push(`in "${database}" a value of ${labels(strayComputed)} is shaped like an email address that is ${whose}, and ${CLEAN_SOURCES}`);
  if (broken.length > 0) {
    problems.push(`contact columns: ${labels(broken)}: declared shape verified: no: ${CONTACTS_FILE} declares ${broken.length > 1 ? "each" : "it"} as "notAddress", and in "${database}" a value there is not text of the declared pattern with the pattern's scheme directly after its last at sign and nothing shaped like an email address before it. If the column holds addresses, declare it as a contact column or as free text instead; if its values have another shape, correct the pattern`);
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  if (found.length > 0) throw new Error(`${labels(found)}: declared free text and redacted, and in "${database}" a value there is still shaped like an email address that is ${whose}: a trigger of the app may have written it back`);
  const stored = new Set(toRedact.flatMap(({ table, columns }) => columns.map((column) => columnKey({ table, column }))));
  const lines = [
    "contact columns: every other column scanned: no email address found but the owner's and placeholders",
    ...freeText.filter((entry) => !stored.has(columnKey(entry))).map((entry) => `contact columns: ${columnLabel(entry)}: declared free text, and no table of the copy stores such a column: nothing to redact`),
    ...shapes.map((entry) => (absent.includes(entry)
      ? `contact columns: ${columnLabel(entry)}: declared as not an address, and ${absentShapes === "wait" ? "prod does not have it yet; its shape is verified once the pending migration has added it" : "no table stores such a column: nothing to verify"}`
      : `contact columns: ${columnLabel(entry)}: declared shape verified: yes`)),
  ];
  return { lines, absent };
}

/**
 * The columns a scan reads: `{ columnsOf: [{ table, columns }], computed }`, every column of every
 * table the app owns, by name, and the keys of those that are generated.
 */
function scannedColumns(ctx, configPath, database) {
  const tables = listObjects(ctx, configPath, PREPROD, database, { quiet: true })
    .filter((object) => object.type === "table" && !isVirtual(object) && foldName(object.name) !== SCAN_TABLE).map((object) => object.name);
  const schema = tables.length === 0 ? [] : querySets(ctx, configPath, PREPROD, database, tables.map((table) => `PRAGMA table_xinfo(${ident(table)})`).join("; "), { quiet: true });
  // A table always has a column: an empty answer is a question that was not answered, and its table would go unscanned.
  if (schema.length !== tables.length || schema.some((columns) => columns.length === 0)) throw new Error(`reading the columns of "${database}" for the scan did not answer for every table`);
  const computed = new Set(tables.flatMap((table, i) => schema[i].filter(isGenerated).map((column) => columnKey({ table, column: column.name }))));
  return { columnsOf: tables.map((table, i) => ({ table, columns: schema[i].map((column) => column.name) })), computed };
}

/** Those of `entries` whose column no table of `columnsOf` stores. */
function absentFrom(columnsOf, entries) {
  const stored = new Set(columnsOf.flatMap(({ table, columns }) => columns.map((column) => columnKey({ table, column }))));
  return entries.filter((entry) => !stored.has(columnKey(entry)));
}

/**
 * Replaces one verified pre-prod database with a copy of its live one. A declared contact column
 * the copy does not have fails it, unless `migrationsFollow`: then the caller applies the pending
 * migrations, then replaces and proves it in the same run, and the scan of the other columns
 * waits for that too, since until then the addresses may be under another name. Returns
 * `{ lagging, awaited }`: those columns, and the not-an-address columns the copy does not have,
 * which fail a seed on its own in the same way and wait for the migrations otherwise.
 */
async function seedDatabase(ctx, configPath, { source, target }, cloneDir, { migrationsFollow = false } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "portfolio-app-seed-"));
  const dump = join(scratch, "dump.sql");
  const afterSeed = join(cloneDir, AFTER_SEED_FILE);
  const entries = entriesFor(ctx.contacts.listed, source.name);
  const shapes = notAddressFor(ctx.contacts.listed, source.name);
  let contact;
  let scan = null;
  let awaited = [];
  ctx.log(`"${target.name}": copying prod into it`);
  try {
    const exported = wrangler(ctx, configPath, PRODUCTION, ["d1", "export", source.name, "--output", dump]);
    if (exported.code !== 0 || !existsSync(dump)) throw wranglerFailed(ctx, "wrangler d1 export of the live database failed", exported);
    // The export's own order cannot always be imported; see dump.mjs.
    const expected = orderDump(readFileSync(dump, "utf8"));
    writeFileSync(dump, expected.sql);

    emptyDatabase(ctx, configPath, target.name);
    await orEmptied(ctx, configPath, target.name, () => {
      const imported = wrangler(ctx, configPath, PREPROD, ["d1", "execute", target.name, "--yes", "--file", dump]);
      if (imported.code !== 0) throw wranglerFailed(ctx, `importing the copy into "${target.name}" failed`, imported);
      refuseGenerated(ctx, configPath, target.name, source.name);
      // First of all, so that the copy holds other people's addresses no longer than it must.
      contact = replaceContacts(ctx, configPath, target.name, entries);
      // A column the copy lacks may be new, renamed or misspelt; the addresses may be under another name.
      if (contact.lagging.length > 0 && !migrationsFollow) {
        throw new Error(`${CONTACTS_FILE} names ${labels(contact.lagging)}, which the copy in "${target.name}" does not have, so it could not be replaced: if a pending migration brings it, run migrate --env ${PREPROD}, which seeds, migrates and then replaces it; otherwise ${FIX_DECLARATION}`);
      }
      checkCopy(ctx, configPath, target.name, expected);
      checkForeignKeys(ctx, configPath, PREPROD, target.name, (tables) => `in the copy (in ${tables})`, { quiet: true });
      if (existsSync(afterSeed)) {
        const cleared = wrangler(ctx, configPath, PREPROD, ["d1", "execute", target.name, "--yes", "--file", afterSeed]);
        if (cleared.code !== 0) throw wranglerFailed(ctx, `${AFTER_SEED_FILE} failed on "${target.name}"`, cleared);
      }
      // On the copy as the seed leaves it: what after-seed.sql deleted is gone, what it added is looked at.
      if (contact.lagging.length === 0) ({ lines: scan, absent: awaited } = redactAndScan(ctx, configPath, target.name, source.name, { absentShapes: migrationsFollow ? "wait" : "fail" }));
      // Which of them the copy has is asked even when the scan waits: after the migrations, one it lacked must be there.
      else if (shapes.length > 0) awaited = absentFrom(scannedColumns(ctx, configPath, target.name).columnsOf, shapes);
      if (existsSync(afterSeed) || freeTextFor(ctx.contacts.listed, source.name).length > 0) contact.lines = proveContacts(ctx, configPath, target.name, contact.present, proofSql);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  ctx.log(`seeded "${target.name}" from a copy of prod: no foreign-key violation${existsSync(afterSeed) ? `; ${AFTER_SEED_FILE} applied` : ""}`);
  if (entries.length === 0) ctx.log(`  contact columns: none declared for "${source.name}" in ${CONTACTS_FILE}`);
  for (const line of contact.lines) ctx.log(`  ${line}`);
  for (const entry of contact.lagging) ctx.log(`  contact columns: ${columnLabel(entry)}: prod does not have it yet; migrate replaces and proves it once the pending migration has added it`);
  for (const line of scan ?? ["contact columns: the other columns are scanned after the migration, once every declared column is there"]) ctx.log(`  ${line}`);
  return { lagging: contact.lagging, awaited };
}

/**
 * After the migrations of a pre-prod database that was seeded in this run. The declared columns
 * in `missingAtSeed`, which the seed did not find, are replaced and proved now, as a seed does
 * it, and must exist. Those the seed proved are checked without their id column, as far as they
 * still exist: every value is a placeholder or the owner's address, so a migration that wrote
 * another address into one fails. Before those proofs the free-text columns are redacted and
 * every other column is scanned, as at the end of a seed, so a migration that wrote an address
 * into a column the declaration does not name fails too. A not-an-address column the seed did
 * not find (`awaited`) must be there now, and each such column is held to its shape by that scan.
 * If this throws, the caller empties the database.
 */
function contactsAfterMigration(ctx, configPath, { source, target }, missingAtSeed, awaited) {
  refuseGenerated(ctx, configPath, target.name, source.name);
  const { present, lagging } = replaceContacts(ctx, configPath, target.name, missingAtSeed);
  if (lagging.length > 0) throw new Error(`${CONTACTS_FILE} names ${labels(lagging)}, which "${target.name}" had neither before nor after the migrations: ${FIX_DECLARATION}`);
  const provedAtSeed = entriesFor(ctx.contacts.listed, source.name).filter((entry) => !missingAtSeed.includes(entry));
  const { has } = readColumns(ctx, configPath, target.name, provedAtSeed);
  const still = provedAtSeed.filter((entry) => has(entry, entry.column));
  const { lines: scanned } = redactAndScan(ctx, configPath, target.name, source.name, { absentShapes: awaited });
  const proved = [...proveContacts(ctx, configPath, target.name, still, placeholderFormSql), ...proveContacts(ctx, configPath, target.name, present, proofSql)];
  for (const line of [...proved, ...scanned]) ctx.log(`  after the migration, ${line}`);
}

/** Fails on any row of `PRAGMA foreign_key_check`, naming the tables and not how many rows; `state` says what is true of the migrations by then. */
function checkForeignKeys(ctx, configPath, environment, database, state, opts) {
  const violations = query(ctx, configPath, environment, database, "PRAGMA foreign_key_check", opts);
  if (violations.length === 0) return;
  const tables = [...new Set(violations.map((v) => v.table))].join(", ");
  throw new Error(`"${database}" fails the foreign-key check ${state(tables)}`);
}

/**
 * Replaces each pre-prod database of `loaded` with a copy of its live one.
 * `ctx = { run, env, log, cf, contacts }` (`contacts` from `loadContacts`); `cloneDir` is where `preprod/after-seed.sql` is looked for;
 * `done` collects the names seeded, across the configs of one run.
 */
export async function seedConfig(ctx, loaded, { cloneDir, done }) {
  for (const pair of await verifiedPairs(ctx, loaded.config)) {
    // Two Worker configs of one app may bind the same database; it is copied once.
    if (done.has(pair.target.name)) continue;
    done.add(pair.target.name);
    await saying(() => seedDatabase(ctx, loaded.path, pair, cloneDir));
  }
}

/**
 * Applies the pending migrations of every database `loaded` binds in `environment`.
 * `ctx = { run, env, log, cf, contacts }` (`contacts` from `loadContacts`, for pre-prod); `done` collects the names migrated, across the configs of one run.
 * Returns whether any migration was applied.
 */
export const migrateConfig = (ctx, loaded, opts) => saying(() => migrateDatabases(ctx, loaded, opts));

async function migrateDatabases(ctx, loaded, { environment, cloneDir, done }) {
  const { log } = ctx;
  let applied = false;
  const noneLeft = (tables) => `(in ${tables}) with no migration left to apply — restore to the bookmark an earlier run printed, or fix forward`;
  const seedAfresh = "fix the migration and run migrate again, which seeds afresh";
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
      log(`"${database.name}": every migration is applied, no foreign-key violation — nothing to do`);
      continue;
    }
    const pair = pairs.find((p) => p.target.name === database.name);
    let lagging = [];
    let awaited = [];
    if (environment === PREPROD) {
      log(`"${database.name}": migrations pending — refreshing it from prod first, so they run on today's data`);
      ({ lagging, awaited } = await seedDatabase(ctx, loaded.path, pair, cloneDir, { migrationsFollow: true }));
    }
    const emptiedIf = (condition, work) => (condition ? orEmptied(ctx, loaded.path, database.name, work) : work());
    const migrateSeeded = async () => {
      if (environment === PREPROD) state = pendingMigrations(ctx, loaded, environment, database);
      if (state.pending.length === 0) {
        if (lagging.length + awaited.length > 0) throw new Error(`${CONTACTS_FILE} names ${labels([...lagging, ...awaited])}, which "${database.name}" does not have, and no migration is pending that could add it: ${FIX_DECLARATION}`);
        return null;
      }
      log(`"${database.name}": applying ${state.pending.join(", ")}`);
      if (lagging.length > 0) {
        log(`  no bookmark to go back to: this copy may still hold addresses that are not replaced. If anything fails before they are, it is emptied; ${seedAfresh}`);
      } else if (database.id) {
        log(`  Time Travel bookmark before the migration (restore point): ${await d1Bookmark(ctx.cf, database.id)}`);
      }
      const counts = tableCounts(ctx, loaded.path, environment, database.name);
      const res = wrangler(ctx, loaded.path, environment, ["d1", "migrations", "apply", database.name]);
      // The reason and the file that failed, and nothing else wrangler printed: its output may hold the statement and what D1 said of the rows.
      const failed = res.code === 0 ? null : wranglerFailed(ctx, `wrangler d1 migrations apply on "${database.name}" failed`, res);
      if (environment === PREPROD && !(failed && lagging.length > 0)) {
        await emptiedIf(lagging.length === 0, () => {
          try {
            // A migration that failed may be the one that was to add an awaited column: its absence is then the migration's failure, reported as that.
            contactsAfterMigration(ctx, loaded.path, pair, lagging, failed ? [] : awaited);
          } catch (err) {
            // The migration's reason stays under the migration's line; what the proof found comes after it.
            throw failed ? Object.assign(new Error(`${withSaid(failed.message, failed)}\n  ${err.message}`), { said: err.said }) : err;
          }
        });
      }
      if (failed) throw failed;
      checkForeignKeys(ctx, loaded.path, environment, database.name,
        (tables) => `after the migration (in ${tables}); ${lagging.length > 0 ? seedAfresh : "it was applied and is NOT rolled back — restore to the bookmark above, or fix forward"}`);
      return counts;
    };
    // A copy with a declared contact column still to come may hold addresses under another
    // name (a column the migration renames), so it is not kept if anything fails before the proof.
    const before = await emptiedIf(lagging.length > 0, migrateSeeded);
    if (before === null) {
      checkForeignKeys(ctx, loaded.path, environment, database.name, noneLeft);
      log(`"${database.name}": prod already has every migration — nothing left to apply`);
      continue;
    }
    const after = tableCounts(ctx, loaded.path, environment, database.name);
    // Which tables, never how many rows: the log may be public.
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().filter((table) => before[table] !== after[table]);
    const named = changed.map((table) => (table in before ? (table in after ? table : `${table} (dropped)`) : `${table} (new)`));
    log(`  migrations applied; no foreign-key violation`);
    log(`  row counts changed in: ${named.length > 0 ? named.join(", ") : "no table"}`);
    applied = true;
  }
  return applied;
}
