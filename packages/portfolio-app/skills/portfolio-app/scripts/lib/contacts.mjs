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

const ENTRY_KEYS = ["table", "column", "id"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A name that can be printed on one line: not empty, no control character. */
const isName = (v) => typeof v === "string" && v !== "" && !/\p{Cc}/u.test(v);
/** SQLite compares the names of tables and columns without regard to ASCII case. */
export const foldName = (name) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;

/** `users.email`, for a line of output. The names are the app's own, from its repo. */
export const columnLabel = ({ table, column }) => `${table}.${column}`;

/** An address as it is compared: trimmed, lower case. */
export const normalizeAddress = (text) => String(text).trim().toLowerCase();

/** Whether `text`, once trimmed, is one address: something@something, no space, no control character. */
const isAddress = (text) => typeof text === "string" && /^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u.test(text.trim());

/**
 * `preprod/contact-columns.json` parsed and checked: `{ value }` (null when the file is
 * absent), or `{ problem }`. `value` maps a live database name to `[{ table, column, id }]`.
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
      if (!isObject(entry) || !ENTRY_KEYS.every((key) => isName(entry[key]))) return { problem: `${where(i)} must name "table", "column" and "id", each a non-empty name` };
      const extra = Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key));
      if (extra.length > 0) return { problem: `${where(i)} has ${extra.map((k) => `"${k}"`).join(", ")}; an entry holds "table", "column" and "id" and nothing else` };
    }
    const same = (a, b) => foldName(a.table) === foldName(b.table) && foldName(a.column) === foldName(b.column);
    for (const [i, entry] of entries.entries()) {
      if (entries.findIndex((other) => same(other, entry)) !== i) return { problem: `${where(i)} names ${columnLabel(entry)} a second time` };
      // The placeholder is built from the id column, so an address there would be copied into it.
      if (entries.some((other) => foldName(other.table) === foldName(entry.table) && foldName(other.column) === foldName(entry.id))) {
        return { problem: `${where(i)} builds the placeholder from "${entry.id}", which is itself a contact column of "${entry.table}"; name the row's primary key` };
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

/** The entries declared for one live database; an empty list when it declares none. */
export const entriesFor = (listed, database) => listed.value?.[database] ?? [];

/** Whether any database of the declaration has a column to rewrite. */
export const declaresColumns = (listed) => Object.values(listed.value ?? {}).some((entries) => entries.length > 0);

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
  const lines = databases.map((name) => {
    const entries = entriesFor(listed, name);
    return { ok: true, reason: entries.length === 0
      ? `${CONTACTS_FILE}: "${name}" declares no contact column, so its copy in pre-prod stays as copied`
      : `${CONTACTS_FILE}: in the pre-prod copy of "${name}", other people's addresses in ${entries.map(columnLabel).join(", ")} are replaced by placeholders` };
  });
  return { ok: true, lines };
}

/** Where a run that lacks the owner's address can get it. No value is ever part of this. */
const OWNER_EMAIL_HOW = `in a job that declares "environment: ${PREPROD}", give the action the input "preprod-owner-email: \${{ secrets.${OWNER_EMAIL_SECRET} }}" (bootstrap --env ${PREPROD} --apply sets that secret); on the owner's machine it is read from the tool's config`;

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
 * where there is no config. `owner` is null when no column is declared: nothing is rewritten.
 */
export function loadContacts(cloneDir, configs, { env = {}, ownerFromConfig = () => null } = {}) {
  const listed = readContactColumns(cloneDir);
  const problems = coverageProblems(listed, liveDatabases(configs));
  if (problems.length > 0) throw new Error(problems.join("\n  "));
  if (!declaresColumns(listed)) return { listed, owner: null };
  const given = env[OWNER_EMAIL_SECRET];
  const owner = typeof given === "string" && given.trim() !== "" ? ownerFromSecret(given) : ownerFromConfig();
  if (!owner) throw new Error(`${CONTACTS_FILE} declares contact columns, and the owner's address did not reach this run (${OWNER_EMAIL_SECRET} is empty), so nothing says whose address stays: ${OWNER_EMAIL_HOW}`);
  return { listed, owner };
}
