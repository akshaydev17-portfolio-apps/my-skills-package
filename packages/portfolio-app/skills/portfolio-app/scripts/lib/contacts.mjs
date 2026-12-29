// Contact columns: in a pre-prod copy, nobody's stored email address but the owner's.
//
// A seed copies live rows, and four of the apps store other people's addresses. So after
// every copy, in every app, each column the app has declared as holding an address is
// rewritten: a row whose value is the owner's address keeps it, so the owner signed in on
// pre-prod sees their own data; every other row gets `user-<id>@preprod.invalid`, built from
// that row's id column. `.invalid` is reserved (RFC 2606) and can never be delivered to. A
// placeholder is unique where the id is, so a UNIQUE constraint on the column keeps holding.
// Names, times and every other column stay as copied.
//
// The declaration is `preprod/contact-columns.json` in the app's repo, beside the two other
// files the tool reads from there (`preprod/after-seed.sql`, `preprod/secrets.json`): it is in
// the checkout, so the token-free `check-env` of a pull request, the seed on a runner and
// `bootstrap` on the owner's machine all read the same text. It maps each LIVE database name
// to its list:
//   { "time-track": [{ "table": "users", "column": "email", "id": "id" }] }
// An app that stores no address says so with an empty list, `{ "election-atlas": [] }`. A
// database with no entry is refused by `check-env`, `seed` and `migrate --env preprod`: the
// tool cannot know whether an app stores addresses, so a missing answer is never read as "none".
//
// The list checks itself. After the declared columns are replaced and proved, every other
// column of the copy is scanned for values shaped like an email address (`scanFileSql`). One
// that is neither the owner's address nor a placeholder, in a column the list does not name,
// fails the seed: the app declares that column. A column of free text, where people may have
// written an address (a note, a chat message), is declared too, with the reason in words:
//   { "table": "messages", "column": "body", "freeText": "what people typed into a chat" }
// It is kept as copied and still scanned; the log then says whether it holds an address, yes
// or no, and the seed does not fail for it.
//
// How values are compared. The owner's address is trimmed and lower-cased; a stored value
// counts as the owner's when `lower(trim(value))` equals it, which is how the apps store
// addresses. SQLite's `lower` folds ASCII letters only and its `trim` removes spaces only, so
// any other spelling of the owner's address is replaced like anyone else's. NULL and a value
// that is empty once trimmed hold no address and stay as they are.
//
// The owner's address reaches a run as PREPROD_OWNER_EMAIL, a secret of the repo's GitHub
// `preprod` environment that `bootstrap --env preprod` sets from the config on the owner's
// machine. It is never printed and never an argument of a child process.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { databasesOf } from "./configs.mjs";
import { PREPROD, PRODUCTION } from "./env.mjs";
import { parseJsonc } from "./wrangler-config.mjs";

export const CONTACTS_FILE = "preprod/contact-columns.json";
export const OWNER_EMAIL_SECRET = "PREPROD_OWNER_EMAIL";
/** The config key that names the owner's address when the sign-in list holds more than one. */
export const OWNER_EMAIL_KEY = "ownerEmail";
export const PLACEHOLDER_DOMAIN = "preprod.invalid";

export const PLACEHOLDER_AT = `@${PLACEHOLDER_DOMAIN}`;
/** The table the scan writes its answer to and drops again: table names and yes/no marks, never a value. */
export const SCAN_TABLE = "_portfolio_app_contact_scan";

const CONTACT_KEYS = ["table", "column", "id"];
const FREE_TEXT_KEYS = ["table", "column", "freeText"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A name that can be printed on one line: not empty, no control character. */
const isName = (v) => typeof v === "string" && v !== "" && !/\p{Cc}/u.test(v);
/** SQLite compares the names of tables and columns without regard to ASCII case. */
export const foldName = (name) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;

/** `users.email`, for a line of output. The names are the app's own, from its repo. */
export const columnLabel = ({ table, column }) => `${table}.${column}`;

/** Whether an entry declares free text (kept, scanned, reported) and not a contact column (replaced, proved). */
export const isFreeText = (entry) => Object.hasOwn(entry, "freeText");
/** A reason in words: a line of text that is not empty once trimmed. */
const isReason = (v) => typeof v === "string" && v.trim() !== "" && !/\p{Cc}/u.test(v);
/** One name for a column, whatever the case of its letters: what two mentions of it are compared by. */
export const columnKey = ({ table, column }) => JSON.stringify([foldName(table), foldName(column)]);

/** An address as it is compared: trimmed, lower case. */
export const normalizeAddress = (text) => String(text).trim().toLowerCase();

/** Whether `text`, once trimmed, is one address: something@something, no space, no control character. */
const isAddress = (text) => typeof text === "string" && /^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u.test(text.trim());

/**
 * `preprod/contact-columns.json` parsed and checked: `{ value }` (null when the file is
 * absent), or `{ problem }`. `value` maps a live database name to its entries, each either
 * `{ table, column, id }` (a contact column) or `{ table, column, freeText }` (free text, with
 * the reason).
 */
export function readContactColumns(cloneDir) {
  const path = join(cloneDir, CONTACTS_FILE);
  if (!existsSync(path)) return { value: null };
  let raw;
  try {
    raw = parseJsonc(readFileSync(path, "utf8"));
  } catch (err) {
    return { problem: `${CONTACTS_FILE}: ${err.message}` };
  }
  if (!isObject(raw) || !Object.values(raw).every(Array.isArray)) {
    return { problem: `${CONTACTS_FILE} must map each live database name to a list of { "table", "column", "id" } entries (an empty list for a database that stores no address)` };
  }
  for (const [database, entries] of Object.entries(raw)) {
    const where = (i) => `${CONTACTS_FILE}: entry ${i + 1} of "${database}"`;
    for (const [i, entry] of entries.entries()) {
      if (isObject(entry) && isFreeText(entry)) {
        // An exemption is never silent: it names its column and says why, or it is refused.
        if (Object.hasOwn(entry, "id")) return { problem: `${where(i)} has both "id" and "freeText": a column is either replaced by placeholders ("id") or kept as free text ("freeText")` };
        if (!isName(entry.table) || !isName(entry.column)) return { problem: `${where(i)} must name "table" and "column", each a non-empty name, beside its "freeText"` };
        if (!isReason(entry.freeText)) return { problem: `${where(i)} gives no reason: "freeText" must say in words, on one line, why ${columnLabel(entry)} may hold addresses that stay in the copy` };
        const extra = Object.keys(entry).filter((key) => !FREE_TEXT_KEYS.includes(key));
        if (extra.length > 0) return { problem: `${where(i)} has ${extra.map((k) => `"${k}"`).join(", ")}; a free-text entry holds "table", "column" and "freeText" and nothing else` };
        continue;
      }
      if (!isObject(entry) || !CONTACT_KEYS.every((key) => isName(entry[key]))) return { problem: `${where(i)} must name "table", "column" and "id", each a non-empty name (or, for a column of free text, "table", "column" and "freeText": the reason it may hold addresses)` };
      const extra = Object.keys(entry).filter((key) => !CONTACT_KEYS.includes(key));
      if (extra.length > 0) return { problem: `${where(i)} has ${extra.map((k) => `"${k}"`).join(", ")}; an entry holds "table", "column" and "id" and nothing else` };
    }
    for (const [i, entry] of entries.entries()) {
      if (entries.findIndex((other) => columnKey(other) === columnKey(entry)) !== i) return { problem: `${where(i)} names ${columnLabel(entry)} a second time` };
      if (isFreeText(entry)) continue;
      // The placeholder is built from the id column, so an address there would be copied into it.
      const source = entries.find((other) => columnKey(other) === columnKey({ table: entry.table, column: entry.id }));
      if (source) {
        return { problem: `${where(i)} builds the placeholder from "${entry.id}", which is itself a ${isFreeText(source) ? "free-text" : "contact"} column of "${entry.table}"; name the row's primary key` };
      }
    }
  }
  return { value: raw };
}

/**
 * Why the declaration does not cover `databases` (live database names), as a list of
 * sentences; empty when every one has its list.
 */
export function coverageProblems(listed, databases) {
  if (databases.length === 0) return listed.problem ? [listed.problem] : [];
  if (listed.problem) return [listed.problem];
  const example = `{ "${databases[0]}": [{ "table": "users", "column": "email", "id": "id" }] }`;
  if (listed.value === null) {
    return [`${CONTACTS_FILE} does not exist, and this repo has a database that a seed copies from live (${databases.map((d) => `"${d}"`).join(", ")}): declare each column that stores a person's email address, as ${example}, or an empty list for a database that stores none`];
  }
  return databases.filter((name) => !Object.hasOwn(listed.value, name))
    .map((name) => `${CONTACTS_FILE} has no entry for the database "${name}": declare its contact columns, or "${name}": [] if it stores no email address`);
}

/** The contact columns declared for one live database: those a seed replaces and proves. Empty when it declares none. */
export const entriesFor = (listed, database) => (listed.value?.[database] ?? []).filter((entry) => !isFreeText(entry));

/** The free-text columns declared for one live database: kept as copied, scanned and reported. */
export const freeTextFor = (listed, database) => (listed.value?.[database] ?? []).filter(isFreeText);

/** Whether any database of the declaration has a column to rewrite. */
export const declaresColumns = (listed) => Object.values(listed.value ?? {}).some((entries) => entries.some((entry) => !isFreeText(entry)));

/**
 * The owner's address from the tool's config, for `bootstrap --env preprod` and for a seed run
 * on the owner's machine: `{ value, source }`, or `{ problem }`. The explicit key first; else
 * the sign-in list when it holds exactly one address. With several and no key it is not guessed.
 */
export function ownerAddress(config) {
  if (config[OWNER_EMAIL_KEY]) return { value: normalizeAddress(config[OWNER_EMAIL_KEY]), source: `the config's "${OWNER_EMAIL_KEY}"` };
  if (config.allowedEmails.length === 1) return { value: normalizeAddress(config.allowedEmails[0]), source: `the config's "allowedEmails" (its one address)` };
  return { problem: `the config's "allowedEmails" holds more than one address and nothing says which is the owner's: add "${OWNER_EMAIL_KEY}": "<the owner's address>" to the config file` };
}

/** `'user-' || "id" || '@preprod.invalid'`: the placeholder of a row. */
const placeholderSql = ({ id }) => `('user-' || ${ident(id)} || ${literal(`@${PLACEHOLDER_DOMAIN}`)})`;

/** A value that holds an address at all: not NULL, not empty once trimmed. */
const holdsValue = ({ column }) => `${ident(column)} IS NOT NULL AND trim(${ident(column)}) <> ''`;

/**
 * The statement that rewrites one column: every row that holds a value, is not the owner's and
 * is not already its own placeholder. `IS NOT` and not `<>`, so a row whose id is NULL is not
 * skipped (its placeholder is NULL, and the address still goes).
 */
export function rewriteSql(entry, owner) {
  const column = ident(entry.column);
  return `UPDATE ${ident(entry.table)} SET ${column} = ${placeholderSql(entry)} WHERE ${holdsValue(entry)} AND lower(trim(${column})) <> ${literal(owner)} AND ${column} IS NOT ${placeholderSql(entry)}`;
}

/**
 * The proof's query, which names no address: up to two distinct values, trimmed and
 * lower-cased, of the rows that hold something other than their own placeholder. The caller
 * compares them with the owner's address; see `provesPlaceholders`.
 */
export function proofSql(entry) {
  const column = ident(entry.column);
  return `SELECT DISTINCT lower(trim(${column})) AS v FROM ${ident(entry.table)} WHERE ${holdsValue(entry)} AND ${column} IS NOT ${placeholderSql(entry)} LIMIT 2`;
}

/**
 * The query of the proof after the migrations, for a column the seed has replaced and proved. A
 * migration may have renamed or rebuilt the id column, so this names none: it gives up to two
 * distinct values, as `proofSql` does, of the rows that hold something other than a placeholder
 * of the form `user-<something>@preprod.invalid`.
 */
export function placeholderFormSql({ table, column }) {
  const name = ident(column);
  return `SELECT DISTINCT lower(trim(${name})) AS v FROM ${ident(table)} WHERE ${holdsValue({ column })} AND ${name} NOT GLOB ${literal(`user-?*@${PLACEHOLDER_DOMAIN}`)} LIMIT 2`;
}

/**
 * Whether `rows`, the answer to `proofSql` or `placeholderFormSql`, show that the count of
 * values that are neither the owner's address nor a placeholder is 0: every value left is the owner's. Two
 * distinct values are enough to know, since at most one of them can be the owner's.
 */
export const provesPlaceholders = (rows, owner) => rows.every((row) => row.v === owner);

// --- the scan: every other column -------------------------------------------------------
//
// What "shaped like an email address" means, exactly. A value is looked at only when SQLite
// stores it as text (`typeof(value) = 'text'`), whatever type its column declares, and it is
// lower-cased first (ASCII letters, as SQLite's `lower` does). It is shaped like an address
// when either holds:
//   inside  anywhere in it there is an `@` with a letter, a digit or one of `._%+-` directly
//           before it and a letter or a digit directly after it, and later a `.` directly
//           followed by two letters: `ada@example.com` in a note, a JSON value or a URL;
//   whole   the value, without the spaces, tabs and line ends around it, is
//           something@something.xx: one `@`, something before it, and after it a `.` with at
//           least two characters behind; inside it no space, tab or line end and no `/` (so
//           the address of a page, `https://example.com/@name`, is not one). This sees an
//           address written in any script, which "inside" does not.
// D1 has no regular expressions, so both are GLOB patterns, each under D1's 50 bytes. "Inside"
// cannot say that the dot belongs to the `@`: `see x@y, then a.bc` is a hit too. Two letters
// after the dot is what every domain ends in; it keeps out a name written `FIRST@ALIAS.Y`, as
// election-atlas's published candidate lists write an alias. A hit that is not an address is
// answered as any other: declare the column.
//
// Two kinds of address are not hits, wherever they stand in the value. Before the patterns
// run, every occurrence of the owner's address is replaced by one mark character and every
// `@preprod.invalid` by another, so neither has an `@` left. An occurrence with more of an
// address around it is somebody else's and is a hit: a mark with a letter, a digit or one of
// `._%+-` before the owner's (`xowner@example.com`), or with a letter, a digit, `-` or a dot
// and a letter or digit after either (`owner@example.com.au`, `@preprod.invalid.example.com`).
// So in the scan a placeholder is any address at `preprod.invalid`, whatever stands before
// the `@`: only in a declared column can the tool tie `user-<id>` to its row, and that strict
// proof stays as it is. The domain is reserved, so no person has an address there.

/** The mark that stands for the owner's address, and the one for `@preprod.invalid`: characters no address holds. */
const OWNER_MARK = "char(1)";
const PLACEHOLDER_MARK = "char(2)";
const LOCAL_PART = "[a-z0-9._%+-]";
/** Space, tab, line feed, carriage return. */
const BLANKS = "char(32, 9, 10, 13)";

/**
 * A column's value as the scan searches it: NULL unless it is stored as text and holds an `@`;
 * else lower-cased, with the owner's address (when `owner` is known) and `@preprod.invalid`
 * replaced by their marks.
 */
export function searchedSql(column, owner) {
  const name = ident(column);
  const lowered = owner ? `replace(lower(${name}), ${literal(owner)}, ${OWNER_MARK})` : `lower(${name})`;
  return `CASE WHEN typeof(${name}) = 'text' AND instr(${name}, '@') > 0 THEN replace(${lowered}, ${literal(PLACEHOLDER_AT)}, ${PLACEHOLDER_MARK}) END`;
}

/** Whether `s`, a value as `searchedSql` gives it, is shaped like an address that is neither the owner's nor a placeholder: 1, 0, or NULL for NULL. */
export function emailShapedSql(s, owner) {
  const whole = `trim(${s}, ${BLANKS})`;
  const after = (mark) => [`${s} GLOB ('*' || ${mark} || '[a-z0-9-]*')`, `${s} GLOB ('*' || ${mark} || '.[a-z0-9]*')`];
  return [
    `${s} GLOB '*${LOCAL_PART}@[a-z0-9]*.[a-z][a-z]*'`,
    `(${whole} GLOB '?*@?*.??*' AND ${whole} NOT GLOB '*@*@*' AND ${whole} NOT GLOB ('*[/' || ${BLANKS} || ']*'))`,
    ...(owner ? [`${s} GLOB ('*${LOCAL_PART}' || ${OWNER_MARK} || '*')`, ...after(OWNER_MARK)] : []),
    ...after(PLACEHOLDER_MARK),
  ].join(" OR ");
}

/**
 * The statement that scans one table in one pass and writes one row of the answer: the table's
 * name and, for each of `columns` in order, `1` when some row holds such a value there and `0`
 * when none does. It names no rowid, so a WITHOUT ROWID table is scanned like any other.
 */
export function scanTableSql(table, columns, owner) {
  const searched = columns.map((column, i) => `${searchedSql(column, owner)} AS s${i}`);
  const marks = columns.map((_, i) => `coalesce(max(${emailShapedSql(`s${i}`, owner)}), 0)`);
  return `INSERT INTO ${ident(SCAN_TABLE)} (name, flags) SELECT ${literal(table)}, ${["''", ...marks].join(" || ")} FROM (SELECT ${searched.join(", ")} FROM ${ident(table)})`;
}

/**
 * The file of a scan: `plan` is `[{ table, columns }]`. The owner's address is in it, as in the
 * rewrite's file and nowhere else, so it is run as a file and its answer is read afterwards by
 * `SCAN_READ_SQL`, which names no address.
 */
export function scanFileSql(plan, owner) {
  return `${[
    `DROP TABLE IF EXISTS ${ident(SCAN_TABLE)};`,
    `CREATE TABLE ${ident(SCAN_TABLE)} (name TEXT NOT NULL, flags TEXT NOT NULL);`,
    ...plan.map(({ table, columns }) => `${scanTableSql(table, columns, owner)};`),
  ].join("\n")}\n`;
}

/** Reads the scan's answer and drops its table. */
export const SCAN_READ_SQL = `SELECT name, flags FROM ${ident(SCAN_TABLE)}; DROP TABLE ${ident(SCAN_TABLE)}`;

/** The live database names of a repo's Worker configs: what a seed copies from. */
export const liveDatabases = (configs) => [...new Set(configs.flatMap(({ config }) => (config ? databasesOf(config, PRODUCTION).map((d) => d.name) : [])))];

/**
 * check-env's reading of the declaration, which needs the files alone:
 * `{ ok, lines: [{ ok, reason }] }`.
 */
export function checkContactColumns(cloneDir, configs) {
  const listed = readContactColumns(cloneDir);
  const databases = liveDatabases(configs);
  const problems = coverageProblems(listed, databases);
  if (problems.length > 0) return { ok: false, lines: problems.map((reason) => ({ ok: false, reason })) };
  const lines = databases.flatMap((name) => {
    const entries = entriesFor(listed, name);
    return [{ ok: true, reason: entries.length === 0
      ? `${CONTACTS_FILE}: "${name}" declares no contact column, so its copy in pre-prod stays as copied; a seed fails if a column of it holds an email address`
      : `${CONTACTS_FILE}: in the pre-prod copy of "${name}", other people's addresses in ${entries.map(columnLabel).join(", ")} are replaced by placeholders; a seed fails if another column holds one` },
    // The reason is the app's own, from its repo; a reviewer reads it here, beside the column it excuses.
    ...freeTextFor(listed, name).map((entry) => ({ ok: true, reason: `${CONTACTS_FILE}: in the pre-prod copy of "${name}", ${columnLabel(entry)} is kept as free text that may hold addresses: ${entry.freeText.trim()}` }))];
  });
  return { ok: true, lines };
}

/** Where a run that lacks the owner's address can get it. No value is ever part of this. */
export const OWNER_EMAIL_HOW = `in a job that declares "environment: ${PREPROD}", give the action the input "preprod-owner-email: \${{ secrets.${OWNER_EMAIL_SECRET} }}" (bootstrap --env ${PREPROD} --apply sets that secret); on the owner's machine it is read from the tool's config`;

/** `raw` as the owner's address, trimmed and lower-cased; throws, without quoting it, when it is not one address. */
export function ownerFromSecret(raw) {
  if (!isAddress(raw)) throw new Error(`${OWNER_EMAIL_SECRET} does not hold one email address (something@something, with no space); its value is not shown`);
  return normalizeAddress(raw);
}

/**
 * What a pre-prod `seed` or `migrate` needs before it copies anything: `{ listed, owner }`.
 * Throws unless every live database of `configs` has its list and, when any column is
 * declared, the owner's address reached the run: `env.PREPROD_OWNER_EMAIL`, else
 * `ownerFromConfig()`, which gives the address from the config on the owner's machine or null
 * where there is no config. With no contact column declared nothing is rewritten and the run
 * does not need the address: `owner` is then the address if it reached the run all the same,
 * so that the scan can tell it from another person's, and null if it did not.
 */
export function loadContacts(cloneDir, configs, { env = {}, ownerFromConfig = () => null } = {}) {
  const listed = readContactColumns(cloneDir);
  const problems = coverageProblems(listed, liveDatabases(configs));
  if (problems.length > 0) throw new Error(problems.join("\n  "));
  const given = env[OWNER_EMAIL_SECRET];
  const fromSecret = typeof given === "string" && given.trim() !== "";
  if (!declaresColumns(listed)) {
    if (fromSecret) return { listed, owner: ownerFromSecret(given) };
    try {
      return { listed, owner: ownerFromConfig() };
    } catch {
      // A config that cannot say whose address it is: not needed here, so not a refusal.
      return { listed, owner: null };
    }
  }
  const owner = fromSecret ? ownerFromSecret(given) : ownerFromConfig();
  if (!owner) throw new Error(`${CONTACTS_FILE} declares contact columns, and the owner's address did not reach this run (${OWNER_EMAIL_SECRET} is empty), so nothing says whose address stays: ${OWNER_EMAIL_HOW}`);
  return { listed, owner };
}
