// Contact columns: in a pre-prod copy, nobody's stored email address but the owner's.
//
// A seed copies live rows, and four of the apps store other people's addresses. So after
// every copy, in every app, each contact column the app has declared is
// rewritten: a row whose value is the owner's address keeps it, so the owner signed in on
// pre-prod sees their own data; every other row gets `user-<id>@preprod.invalid`, built from
// that row's id column. `.invalid` is reserved (RFC 2606) and can never be delivered to. A
// placeholder is unique where the id is, so a UNIQUE constraint on the column keeps holding.
// An address inside a column declared as free text is replaced in place (below). Names, times
// and every other column stay as copied.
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
// that is neither the owner's address nor a placeholder fails the seed: the app declares that
// column. A column of free text, where people may have written an address (a note, a chat
// message), is declared too, with the reason in words:
//   { "table": "messages", "column": "body", "freeText": "what people typed into a chat" }
// Directly before the scan, every address inside its text but the owner's is replaced by
// `redacted@preprod.invalid` and the rest of the text stays (`redactTableSql`). Then it is
// scanned like any other column: no column is excused.
//
// A third kind of column holds an `@` and no address: a label that joins a model's name to the
// URL its calls go to, `<model>@https://host/path`. Replacing it by a user's placeholder would
// be false, and redacting it would rewrite a key the app groups on. It is declared with the
// shape its values have and the reason in words:
//   { "table": "calls", "column": "endpoint", "notAddress": "a model's name, an @, the URL it is called at", "pattern": "*@https://*" }
// The copy keeps such a column as it is, and the scan holds every value of it to that shape
// (`shapeBrokenSql`, and "the shape" below): a value that does not match the pattern, or that
// reads as a mailbox, fails the seed as an address in an undeclared column does.
//
// How values are compared. The owner's address is trimmed and lower-cased; a stored value
// counts as the owner's when `lower(trim(value))` equals it, which is how the apps store
// addresses. SQLite's `lower` folds ASCII letters only and its `trim` removes spaces only, so
// any other spelling of the owner's address is replaced like anyone else's. NULL and a value
// that is empty once trimmed hold no address and stay as they are.
//
// The owner's address reaches a run as PREPROD_OWNER_EMAIL, a secret of the repo's GitHub
// environments `preprod-data` and `preprod` that `bootstrap --env preprod` sets from the config on the owner's
// machine. It is never printed and never an argument of a child process.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { databasesOf } from "./configs.mjs";
import { PREPROD, PREPROD_DATA, PRODUCTION } from "./env.mjs";
import { parseJsonc } from "./wrangler-config.mjs";

export const CONTACTS_FILE = "preprod/contact-columns.json";
export const OWNER_EMAIL_SECRET = "PREPROD_OWNER_EMAIL";
/** The config key that names the owner's address when the sign-in list holds more than one. */
export const OWNER_EMAIL_KEY = "ownerEmail";
export const PLACEHOLDER_DOMAIN = "preprod.invalid";

export const PLACEHOLDER_AT = `@${PLACEHOLDER_DOMAIN}`;
/** What replaces an address inside a column of free text. */
export const REDACTED = `redacted${PLACEHOLDER_AT}`;
/** The table the scan writes its answer to and drops again: table names and yes/no marks, never a value. */
export const SCAN_TABLE = "_portfolio_app_contact_scan";

const CONTACT_KEYS = ["table", "column", "id"];
const FREE_TEXT_KEYS = ["table", "column", "freeText"];
const NOT_ADDRESS_KEYS = ["table", "column", "notAddress", "pattern"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A name that can be printed on one line: not empty, no control character. */
const isName = (v) => typeof v === "string" && v !== "" && !/\p{Cc}/u.test(v);
/** SQLite compares the names of tables and columns without regard to ASCII case. */
export const foldName = (name) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;

/** `users.email`, for a line of output. The names are the app's own, from its repo. */
export const columnLabel = ({ table, column }) => `${table}.${column}`;

/** Whether an entry declares free text (addresses inside it redacted, then scanned) and not a contact column (replaced whole, proved). */
export const isFreeText = (entry) => Object.hasOwn(entry, "freeText");
/** Whether an entry declares a column whose values hold an `@` and are not addresses: kept as copied, each value held to the entry's pattern. */
export const isNotAddress = (entry) => Object.hasOwn(entry, "notAddress");
/** What an entry of each kind is called in a sentence. */
const kindOf = (entry) => (isNotAddress(entry) ? "not-an-address" : isFreeText(entry) ? "free-text" : "contact");
/** A reason in words: a line of text that is not empty once trimmed. */
const isReason = (v) => typeof v === "string" && v.trim() !== "" && !/\p{Cc}/u.test(v);
/** One name for a column, whatever the case of its letters: what two mentions of it are compared by. */
export const columnKey = ({ table, column }) => JSON.stringify([foldName(table), foldName(column)]);

/** An address as it is compared: trimmed, lower case. */
export const normalizeAddress = (text) => String(text).trim().toLowerCase();

/** Whether `text`, once trimmed, is one address: something@something, no space, no control character. */
const isAddress = (text) => typeof text === "string" && /^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u.test(text.trim());

// --- the pattern of a notAddress entry ---------------------------------------------------
//
// The pattern is a GLOB, as SQLite compares it: against the whole value, with the case of its
// letters. D1 has no regular expressions, and GLOB is what the scan's own patterns are; LIKE
// ignores the case of ASCII letters and takes `_`, which names are full of, for "any
// character". Of GLOB the tool takes `*` (any text, or none), `?` (one character) and
// characters that stand for themselves. What it refuses, and why:
//   - a pattern that is not a line of text, or is longer than 50 bytes: D1 refuses a longer one;
//   - one that holds `[`: a character class would let the text `@https://` stand in a
//     pattern without being required of a value (`[@https://]*` is one character of a set),
//     and the tool reads what a pattern requires from its text;
//   - one made of `*` and `?` alone: it names no character of a value, and `*` matches any text;
//   - one that does not itself require what makes its values not addresses. The one such
//     feature the tool knows is a URL scheme directly after the last `@`: the pattern's last
//     `@` must have a scheme and `://` spelt out directly after it (`@https://`). A scheme here
//     is a letter, then letters, digits, `+` or `-`: no `*`, no `?`, and no dot, so that
//     `@example.com://` is none. `*@*`, `*@*.*`, `*@*://*`, `*@http?://*` and `*@https://*@*`
//     are refused; `*@https://*` and `claude-*@https://*/v1/messages` are taken.
// An `@` before the last one admits an `@` in the name: a value holds exactly as many `@` as its
// pattern spells, so `name@20240620@https://host/path` needs `*@*@https://*`.

/** D1 refuses a LIKE or GLOB pattern of more bytes. */
export const PATTERN_BYTES = 50;
const SCHEME_AFTER_LAST_AT = /@([A-Za-z][A-Za-z0-9+-]*:\/\/)[^@]*$/;

/** `https://` for `*@https://*`: what a pattern accepted by `patternProblem` requires directly after the value's last `@`. */
export const schemeOf = (pattern) => SCHEME_AFTER_LAST_AT.exec(pattern)[1];
/** How many `@` a pattern spells: as many as each value must hold. */
const atSignsOf = (pattern) => pattern.split("@").length - 1;

/** Why `pattern` cannot be the pattern of a notAddress entry, as the end of a sentence; null when it can. */
export function patternProblem(pattern) {
  if (typeof pattern !== "string" || pattern === "" || /\p{Cc}/u.test(pattern)) return `must be a GLOB pattern, a line of text that is not empty (as "*@https://*")`;
  if (Buffer.byteLength(pattern) > PATTERN_BYTES) return `is longer than ${PATTERN_BYTES} bytes, and D1 refuses a longer GLOB pattern`;
  if (pattern.includes("[")) return `holds "[": of GLOB a pattern here takes "*", "?" and characters that stand for themselves, and no character class`;
  if (/^[*?]+$/.test(pattern)) return `names no character of a value, so it matches any text: it must spell out what the values hold, as "*@https://*" does`;
  if (!SCHEME_AFTER_LAST_AT.test(pattern)) {
    return `does not itself require what makes a value no address: its last "@" must have a URL scheme and "://" spelt out directly after it (as "*@https://*"; the scheme a letter, then letters, digits, "+" or "-", with no "*", "?" or dot in it)`;
  }
  return null;
}

/**
 * `preprod/contact-columns.json` parsed and checked: `{ value }` (null when the file is
 * absent), or `{ problem }`. `value` maps a live database name to its entries, each either
 * `{ table, column, id }` (a contact column), `{ table, column, freeText }` (free text, with
 * the reason) or `{ table, column, notAddress, pattern }` (values that hold an `@` and are not
 * addresses, with the reason and their shape).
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
      if (isObject(entry) && isNotAddress(entry)) {
        const other = ["id", "freeText"].filter((key) => Object.hasOwn(entry, key));
        if (other.length > 0) return { problem: `${where(i)} has both "notAddress" and ${other.map((k) => `"${k}"`).join(" and ")}: a column carries one declaration, and one whose values are not addresses is neither replaced nor redacted` };
        if (!isName(entry.table) || !isName(entry.column)) return { problem: `${where(i)} must name "table" and "column", each a non-empty name, beside its "notAddress"` };
        if (!isReason(entry.notAddress)) return { problem: `${where(i)} gives no reason: "notAddress" must say in words, on one line, why the values of ${columnLabel(entry)} hold an "@" and are not addresses` };
        if (!Object.hasOwn(entry, "pattern")) return { problem: `${where(i)} has no "pattern": a "notAddress" entry says what shape every value of ${columnLabel(entry)} has, as a GLOB pattern (as "*@https://*")` };
        const refused = patternProblem(entry.pattern);
        if (refused) return { problem: `${where(i)}: the "pattern" of ${columnLabel(entry)} ${refused}` };
        const extra = Object.keys(entry).filter((key) => !NOT_ADDRESS_KEYS.includes(key));
        if (extra.length > 0) return { problem: `${where(i)} has ${extra.map((k) => `"${k}"`).join(", ")}; a not-an-address entry holds "table", "column", "notAddress" and "pattern" and nothing else` };
        continue;
      }
      if (isObject(entry) && isFreeText(entry)) {
        if (Object.hasOwn(entry, "id")) return { problem: `${where(i)} has both "id" and "freeText": a column is either replaced whole by placeholders ("id") or redacted as free text ("freeText")` };
        if (!isName(entry.table) || !isName(entry.column)) return { problem: `${where(i)} must name "table" and "column", each a non-empty name, beside its "freeText"` };
        if (!isReason(entry.freeText)) return { problem: `${where(i)} gives no reason: "freeText" must say in words, on one line, why ${columnLabel(entry)} may hold addresses` };
        const extra = Object.keys(entry).filter((key) => !FREE_TEXT_KEYS.includes(key));
        if (extra.length > 0) return { problem: `${where(i)} has ${extra.map((k) => `"${k}"`).join(", ")}; a free-text entry holds "table", "column" and "freeText" and nothing else` };
        continue;
      }
      if (!isObject(entry) || !CONTACT_KEYS.every((key) => isName(entry[key]))) return { problem: `${where(i)} must name "table", "column" and "id", each a non-empty name (or, for a column of free text, "table", "column" and "freeText": the reason it may hold addresses); or, for a column whose values hold an "@" and are not addresses, "table", "column", "notAddress" (the reason) and "pattern"` };
      const extra = Object.keys(entry).filter((key) => !CONTACT_KEYS.includes(key));
      if (extra.length > 0) return { problem: `${where(i)} has ${extra.map((k) => `"${k}"`).join(", ")}; an entry holds "table", "column" and "id" and nothing else` };
    }
    for (const [i, entry] of entries.entries()) {
      if (entries.findIndex((other) => columnKey(other) === columnKey(entry)) !== i) return { problem: `${where(i)} names ${columnLabel(entry)} a second time` };
      if (isFreeText(entry) || isNotAddress(entry)) continue;
      // The placeholder is built from the id column, so an address there would be copied into it.
      const source = entries.find((other) => columnKey(other) === columnKey({ table: entry.table, column: entry.id }));
      if (source) {
        return { problem: `${where(i)} builds the placeholder from "${entry.id}", which is itself a ${kindOf(source)} column of "${entry.table}"; name the row's primary key` };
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
export const entriesFor = (listed, database) => (listed.value?.[database] ?? []).filter((entry) => !isFreeText(entry) && !isNotAddress(entry));

/** The free-text columns declared for one live database: those a seed redacts before it scans. */
export const freeTextFor = (listed, database) => (listed.value?.[database] ?? []).filter(isFreeText);

/** The columns declared for one live database as holding an `@` and no address: those a seed keeps as copied and holds to their pattern. */
export const notAddressFor = (listed, database) => (listed.value?.[database] ?? []).filter(isNotAddress);

/**
 * Whether any database of the declaration has a column to replace or to redact: either needs
 * the owner's address. A not-an-address entry does not: nothing in its column is the owner's to keep.
 */
export const declaresColumns = (listed) => Object.values(listed.value ?? {}).some((entries) => entries.some((entry) => !isNotAddress(entry)));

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
//           least two characters behind; inside it no space, tab or line end, no `/` (so
//           the address of a page, `https://example.com/@name`, is not one) and no `"` (so
//           compact JSON, `{"handle":"@ada","site":"x.com"}`, is not one). This sees an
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
    `(${whole} GLOB '?*@?*.??*' AND ${whole} NOT GLOB '*@*@*' AND ${whole} NOT GLOB ('*[/"' || ${BLANKS} || ']*'))`,
    ...(owner ? [`${s} GLOB ('*${LOCAL_PART}' || ${OWNER_MARK} || '*')`, ...after(OWNER_MARK)] : []),
    ...after(PLACEHOLDER_MARK),
  ].join(" OR ");
}

// --- the shape: a column declared as holding an `@` and no address -------------------------
//
// Such a column is not looked at by the two patterns above as a whole: every value of it has an
// `@` with a letter before it, a letter after it and, later, a dot and two letters, the dot
// being the URL's. It is held to its own rule instead, which is stricter where it matters. A
// value that is not NULL passes only when all of these hold:
//   text     SQLite stores it as text;
//   pattern  it matches the entry's pattern in full, as GLOB compares: the case of letters counts;
//   count    it holds exactly as many `@` as the pattern spells. `*` would match an `@` too, so
//            without this rule `*@https://*` would admit names that hold one, and nobody
//            reading the pattern would know;
//   mailbox  it does not read as a mailbox. The rule is the tool's, and no pattern changes it.
//            It is made on the text after the value's LAST `@`: in a mailbox a host name
//            stands there (`user@host.tld`); here the scheme the pattern spells out must stand
//            there, directly (`https://`). Anything else after the last `@` is read as a
//            mailbox's host and fails: `user@host.tld`, `USER@HOST.TLD`, `用户@例子.中国`,
//            `user@host.tld/path`, `user@host.tld and more`. So nothing after the scheme holds
//            an `@`: `model@https://someone@host.tld/path` fails at its last `@`;
//   before   the text before the last `@` holds no `@` that has a dot anywhere after it. Under
//            `*@*@https://*` the name `name@20240620` passes, and `a@b.c`, `a@b.co`,
//            `ada@example.com` and `name@1.50` fail. This is stricter than the scan's patterns,
//            and it knows no exception: the owner's address or a placeholder is no model's name.
// An empty string is a value: it matches no pattern the tool takes, and fails. NULL passes.
//
// Where the last `@` is: `rtrim(value, <the value without its @>)` takes every character but
// `@` off the end, so what is left ends at the last `@`. Plain functions only: no subquery and
// no recursion, like the scan's own statements.

/** The number of characters of `name`, an SQL expression, up to and including its last `@`; 0 when it holds none. */
const throughLastAtSql = (name) => `length(rtrim(${name}, replace(${name}, '@', '')))`;

/** Whether the row's value of the column of `entry` breaks the shape above: 1 or 0, and 0 for NULL. */
export function shapeBrokenSql({ column, pattern }) {
  const name = ident(column);
  const scheme = schemeOf(pattern);
  const lastAt = throughLastAtSql(name);
  const holds = [
    `typeof(${name}) = 'text'`,
    `${name} GLOB ${literal(pattern)}`,
    `length(${name}) - length(replace(${name}, '@', '')) = ${atSignsOf(pattern)}`,
    `substr(${name}, ${lastAt} + 1, ${scheme.length}) = ${literal(scheme)}`,
    `substr(${name}, 1, ${lastAt} - 1) NOT GLOB '*@*.*'`,
  ];
  return `CASE WHEN ${name} IS NULL THEN 0 WHEN ${holds.join(" AND ")} THEN 0 ELSE 1 END`;
}

/** D1 refuses the scan statement of a table with 75 columns (wrangler 4.152.0, local), so one statement takes this many. */
export const SCAN_COLUMNS = 32;
/** The free-text columns one UPDATE redacts: about 5,000 bytes each, of a statement's 100,000. */
export const REDACT_COLUMNS = 8;

const inGroups = (columns, size) => Array.from({ length: Math.ceil(columns.length / size) }, (_, i) => columns.slice(i * size, (i + 1) * size));

/** `[{ table, columns }]` as the scan's statements take it: `[{ table, part, columns }]`, a wide table in several parts. */
export const scanParts = (plan) => plan.flatMap(({ table, columns }) => inGroups(columns, SCAN_COLUMNS).map((group, part) => ({ table, part, columns: group })));

/**
 * The statement that scans one part of a table in one pass and writes one row of the answer:
 * the table's name, the part and, for each of `columns` in order, `1` when some row holds such
 * a value there and `0` when none does. It names no rowid, so a WITHOUT ROWID table is scanned
 * like any other. `shapeOf(table, column)` gives the not-an-address entry of a column, or
 * nothing: for such a column the mark is `1` when some row's value breaks the shape (above).
 */
export function scanTableSql({ table, part, columns }, owner, shapeOf = () => null) {
  const shapes = columns.map((column) => shapeOf(table, column) ?? null);
  const searched = columns.map((column, i) => `${shapes[i] ? shapeBrokenSql({ ...shapes[i], column }) : searchedSql(column, owner)} AS s${i}`);
  const marks = columns.map((_, i) => `coalesce(max(${shapes[i] ? `s${i}` : emailShapedSql(`s${i}`, owner)}), 0)`);
  return `INSERT INTO ${ident(SCAN_TABLE)} (name, part, flags) SELECT ${literal(table)}, ${part}, ${["''", ...marks].join(" || ")} FROM (SELECT ${searched.join(", ")} FROM ${ident(table)})`;
}

// --- the redaction: free text ----------------------------------------------------------

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const LOCAL_CHARS = literal(`${LETTERS}._%+-`);
const DOMAIN_CHARS = literal(`${LETTERS}.-`);

/** Whether what follows an address makes it a longer one: the scan's own two rules. */
const longer = (rest) => `(${rest} GLOB '[A-Za-z0-9-]*' OR ${rest} GLOB '.[A-Za-z0-9]*')`;

/**
 * A scalar subquery that gives `value` (an SQL expression, which may name the outer row) with
 * every email-shaped substring but the owner's address and placeholders replaced by REDACTED.
 * `w` walks the text one `@` at a time: `ph` 0 holds the text still to do in x; `ph` 1 holds
 * what stands before the `@` in x and what stands after it in y. What the walk leaves is
 * checked by the scan's own rule, and a value it still finds becomes REDACTED whole.
 */
function redactedSql(value, owner) {
  const head = `rtrim(x, ${LOCAL_CHARS})`;
  const run = `substr(x, length(${head}) + 1)`;
  // After a backslash the first of them belongs to an escape (\n, \u00e9), as in JSON: it stays.
  const kept = `CASE WHEN ${head} LIKE '%\\' THEN substr(${run}, 1, CASE WHEN ${run} GLOB 'u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]*' THEN 5 ELSE 1 END) ELSE '' END`;
  const domain = `rtrim(substr(y, 1, length(y) - length(ltrim(y, ${DOMAIN_CHARS}))), '.')`;
  const isToken = `(${head} <> x AND y GLOB '[A-Za-z0-9]*')`;
  const hostHere = `lower(substr(y, 1, ${PLACEHOLDER_DOMAIN.length})) = ${literal(PLACEHOLDER_DOMAIN)}`;
  const hostRest = `substr(y, ${PLACEHOLDER_DOMAIN.length + 1})`;
  const hostClean = `(${hostHere} AND NOT ${longer(hostRest)})`;
  const at = owner.indexOf("@");
  const ownerLocal = owner.slice(0, at);
  const ownerDomain = owner.slice(at + 1);
  const ownerHere = `(length(x) >= ${ownerLocal.length} AND lower(substr(x, length(x) - ${ownerLocal.length - 1})) = ${literal(ownerLocal)} AND lower(substr(y, 1, ${ownerDomain.length})) = ${literal(ownerDomain)})`;
  const ownerRest = `substr(y, ${ownerDomain.length + 1})`;
  const ownerClean = `(${ownerHere} AND substr(x, 1, length(x) - ${ownerLocal.length}) NOT GLOB '*[A-Za-z0-9._%+-]' AND NOT ${longer(ownerRest)})`;
  const replace = `(${isToken} OR ${hostHere} OR ${ownerHere})`;
  // Straight after an "@", a placeholder or the owner's address, a placeholder would make a longer address: there the found text goes and nothing is put in.
  const sofar = `lower(substr(done || ${head}, -${Math.max(PLACEHOLDER_AT.length, owner.length)}))`;
  const glued = `(${sofar} LIKE '%@' OR ${sofar} LIKE ${literal(`%${PLACEHOLDER_AT}`)} OR substr(${sofar}, -${owner.length}) = ${literal(owner)})`;
  const emit = `CASE WHEN ${ownerClean} THEN x || '@' || substr(y, 1, ${ownerDomain.length}) WHEN ${hostClean} THEN x || '@' || substr(y, 1, ${PLACEHOLDER_DOMAIN.length}) WHEN ${replace} THEN ${head} || CASE WHEN ${glued} THEN '' ELSE ${kept} || ${literal(REDACTED)} END ELSE x || '@' END`;
  const rest = `CASE WHEN ${ownerClean} THEN ${ownerRest} WHEN ${hostClean} THEN ${hostRest} WHEN ${replace} THEN substr(y, length(${domain}) + 1) ELSE y END`;
  const walk = `WITH RECURSIVE w(ph, done, x, y) AS (SELECT 0, '', ${value}, NULL UNION ALL SELECT 1 - ph, CASE ph WHEN 0 THEN done ELSE done || ${emit} END, CASE ph WHEN 0 THEN substr(x, 1, instr(x, '@') - 1) ELSE ${rest} END, CASE ph WHEN 0 THEN substr(x, instr(x, '@') + 1) END FROM w WHERE ph = 1 OR instr(x, '@') > 0)`;
  return `(${walk} SELECT CASE WHEN ${emailShapedSql("s", owner)} THEN ${literal(REDACTED)} ELSE r END FROM (SELECT r, ${searchedSql("r", owner)} AS s FROM (SELECT done || x AS r FROM w WHERE ph = 0 AND instr(x, '@') = 0)))`;
}

/** Whether the scan would find the row's value of `column`: 1 or 0. */
const foundSql = (column, owner) => `coalesce((SELECT ${emailShapedSql("s", owner)} FROM (SELECT ${searchedSql(column, owner)} AS s)), 0)`;

/** Redacts `columns` of one table in one UPDATE: its rows are read once, and only rows the scan would find are written. */
export function redactTableSql(table, columns, owner) {
  const sets = columns.map((column) => `${ident(column)} = CASE WHEN ${foundSql(column, owner)} THEN ${redactedSql(`${ident(table)}.${ident(column)}`, owner)} ELSE ${ident(column)} END`);
  return `UPDATE ${ident(table)} SET ${sets.join(", ")} WHERE ${columns.map((column) => foundSql(column, owner)).join(" OR ")}`;
}

/**
 * The file of a scan: `parts` as `scanParts` gives them, and before them the redaction of
 * `freeText`, `[{ table, columns }]`. The owner's address is in it, as in the rewrite's file
 * and nowhere else, so it is run as a file and its answer is read afterwards by
 * `SCAN_READ_SQL`, which names no address. `shapeOf` is `scanTableSql`'s.
 */
export function scanFileSql(parts, owner, freeText = [], shapeOf = () => null) {
  return `${[
    ...freeText.flatMap(({ table, columns }) => inGroups(columns, REDACT_COLUMNS).map((group) => `${redactTableSql(table, group, owner)};`)),
    `DROP TABLE IF EXISTS ${ident(SCAN_TABLE)};`,
    `CREATE TABLE ${ident(SCAN_TABLE)} (name TEXT NOT NULL, part INTEGER NOT NULL, flags TEXT NOT NULL);`,
    ...parts.map((part) => `${scanTableSql(part, owner, shapeOf)};`),
  ].join("\n")}\n`;
}

/** Reads the scan's answer and drops its table. */
export const SCAN_READ_SQL = `SELECT name, part, flags FROM ${ident(SCAN_TABLE)}; DROP TABLE ${ident(SCAN_TABLE)}`;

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
    const freeText = freeTextFor(listed, name);
    const shapes = notAddressFor(listed, name);
    const replaced = entries.length > 0
      ? `in the pre-prod copy of "${name}", other people's addresses in ${entries.map(columnLabel).join(", ")} are replaced by placeholders; a seed fails if another column holds one`
      : `"${name}" declares no contact column${freeText.length > 0 ? "" : ", so its copy in pre-prod stays as copied"}; a seed fails if a column of it holds an email address`;
    return [
      { ok: true, reason: `${CONTACTS_FILE}: ${replaced}` },
      ...freeText.map((entry) => ({ ok: true, reason: `${CONTACTS_FILE}: in the pre-prod copy of "${name}", other people's addresses inside the free text of ${columnLabel(entry)} are redacted: ${entry.freeText.trim()}` })),
      ...shapes.map((entry) => ({ ok: true, reason: `${CONTACTS_FILE}: in the pre-prod copy of "${name}", ${columnLabel(entry)} stays as copied: its values hold an "@" and are declared not to be addresses. A seed fails unless every value matches ${entry.pattern}, holds exactly as many "@" as that pattern (${atSignsOf(entry.pattern)}), has "${schemeOf(entry.pattern)}" directly after the last one and, before that one, holds no "@" with a dot anywhere after it: ${entry.notAddress.trim()}` })),
    ];
  });
  return { ok: true, lines };
}

/** Where a run that lacks the owner's address can get it. No value is ever part of this. */
export const OWNER_EMAIL_HOW = `in a job that declares "environment: ${PREPROD_DATA}", give the action the input "preprod-owner-email: \${{ secrets.${OWNER_EMAIL_SECRET} }}" (bootstrap --env ${PREPROD} --apply sets that secret); on the owner's machine it is read from the tool's config`;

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
 * where there is no config. With no column declared nothing is replaced or redacted and the run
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
  if (!owner) throw new Error(`${CONTACTS_FILE} declares columns whose addresses are replaced, and the owner's address did not reach this run (${OWNER_EMAIL_SECRET} is empty), so nothing says whose address stays: ${OWNER_EMAIL_HOW}`);
  return { listed, owner };
}
