// Puts a `wrangler d1 export` dump in an order D1 can import.
//
// The export writes each table as its CREATE TABLE followed by its rows, tables in the order
// they were created, then every index, trigger and view (wrangler 4.152.0, miniflare's
// dumpSql, read for a local database; a remote export was not observed). SQLite refuses an
// INSERT into a table whose foreign key names a table that does not exist yet ("no such
// table: main.<parent>"), and deferring foreign keys does not lift that: it is the statement
// that fails to compile, not a constraint. A database whose history created a referenced table
// after a table that references it therefore exports to a dump that cannot be imported.
//
// The order written here, every statement of the dump kept byte for byte:
//   1. what stands before the first CREATE TABLE (the export's `PRAGMA defer_foreign_keys`)
//   2. every CREATE TABLE, then every CREATE UNIQUE INDEX, each in the dump's order
//   3. each table's rows, a referenced table's before the rows of a table that references it
//   4. everything else, in the dump's order: sqlite_sequence, sqlite_stat1, the other indexes,
//      triggers, views
//
// Why each step is safe:
//   2. CREATE TABLE needs no other table to exist, so it may always come first. A foreign key
//      may point at columns that are unique only through a separate CREATE UNIQUE INDEX, and
//      an INSERT into the referencing table is refused ("foreign key mismatch") until that
//      index exists. A unique index over rows that already satisfied it accepts them one by one.
//   3. Rows of different tables do not depend on each other except through foreign keys, and
//      parents first is the order D1's import guide asks for. It is what lets the copy load
//      even where the leading PRAGMA does not hold for the whole file. Tables that reference
//      each other in a cycle keep the dump's order and need the PRAGMA, as does a row that
//      references a later row of its own table.
//   4. Triggers stay behind every row, so none fires on a copied row. sqlite_sequence is
//      rewritten after the rows, as in the dump, so it ends with the source's values and not
//      the highest id inserted. Views and the remaining indexes need only their tables.
//
// A wrong reading of a REFERENCES clause can only pick a different order for step 3. It cannot
// drop, repeat or change a statement.

/** Where the string, quoted name or comment that opens at `i` ends; `i` when none opens there. */
function skipOpaque(sql, i) {
  const c = sql[i];
  if (c === "'" || c === '"' || c === "`") {
    for (let j = i + 1; j < sql.length; j++) {
      if (sql[j] !== c) continue;
      if (sql[j + 1] !== c) return j + 1;
      j++; // a doubled quote is the quote itself
    }
    return sql.length;
  }
  const closed = (end, width) => (end === -1 ? sql.length : end + width);
  if (c === "[") return closed(sql.indexOf("]", i), 1);
  if (c === "-" && sql[i + 1] === "-") return closed(sql.indexOf("\n", i), 1);
  if (c === "/" && sql[i + 1] === "*") return closed(sql.indexOf("*/", i + 2), 2);
  return i;
}

/**
 * Cuts SQL after every `;` that is not inside a string, a quoted name or a comment. The pieces
 * joined are the input. A trigger is cut at the `;` inside its body too: callers keep
 * neighbouring pieces together unless a piece opens with a statement no trigger body can hold.
 */
export function splitSql(sql) {
  const pieces = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const end = skipOpaque(sql, i);
    if (end !== i) {
      i = end;
      continue;
    }
    i++;
    if (sql[i - 1] === ";") {
      pieces.push(sql.slice(start, i));
      start = i;
    }
  }
  if (start < sql.length) pieces.push(sql.slice(start));
  return pieces;
}

/** The piece from its first word on: without the white space and comments before it. */
function body(piece) {
  let i = 0;
  while (i < piece.length) {
    const opaque = piece[i] === "-" || piece[i] === "/" ? skipOpaque(piece, i) : i;
    if (opaque !== i) i = opaque;
    else if (/\s/.test(piece[i])) i++;
    else break;
  }
  return piece.slice(i);
}

/** A table name as SQLite compares it: without regard to the case of A to Z only. */
export const fold = (name) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * `items` ordered so that each comes after every other item it `waitsOn(item, other)`, and
 * otherwise as given. When every item left waits, the first one in a cycle that waits on nothing
 * outside that cycle goes next, so an item that only waits on a cycle still comes after it.
 */
export function dependenciesFirst(items, waitsOn) {
  const pending = [...items];
  const ordered = [];
  const reachedFrom = (item) => {
    const reached = new Set([item]);
    for (const at of reached) for (const other of pending) if (waitsOn(at, other)) reached.add(other);
    return reached;
  };
  while (pending.length > 0) {
    const next = pending.find((item) => !pending.some((other) => other !== item && waitsOn(item, other)))
      ?? pending.find((item) => [...reachedFrom(item)].every((other) => reachedFrom(other).has(item)));
    pending.splice(pending.indexOf(next), 1);
    ordered.push(next);
  }
  return ordered;
}

const BARE_NAME = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;

/** The tables a CREATE TABLE statement names after REFERENCES, folded. */
export function referencedTables(createTable) {
  const names = new Set();
  let afterReferences = false;
  let i = 0;
  while (i < createTable.length) {
    const c = createTable[i];
    const end = skipOpaque(createTable, i);
    if (end !== i) {
      const comment = c === "-" || c === "/";
      if (afterReferences && !comment) names.add(fold(c === "[" ? createTable.slice(i + 1, end - 1) : createTable.slice(i + 1, end - 1).split(c + c).join(c)));
      if (!comment) afterReferences = false;
      i = end;
      continue;
    }
    BARE_NAME.lastIndex = i;
    const word = BARE_NAME.exec(createTable)?.[0];
    if (word) {
      if (afterReferences) names.add(fold(word));
      afterReferences = !afterReferences && word.toUpperCase() === "REFERENCES";
      i += word.length;
      continue;
    }
    if (!/\s/.test(c)) afterReferences = false;
    i++;
  }
  return names;
}

// SQLite stores every schema statement from a canonical "CREATE TABLE ", "CREATE UNIQUE INDEX "
// and so on, whatever the case and spacing it was written in, and the export writes that text.
const CREATE_TABLE = /^CREATE TABLE\s/;
const CREATE_UNIQUE_INDEX = /^CREATE UNIQUE INDEX\s/;
/**
 * A row. The export writes `INSERT INTO "<table>" ("<column>",…) VALUES(…);`; a bare table name
 * and a missing column list are read too, in case a remote export differs in that.
 */
const ROW = /^INSERT INTO\s+(?:"((?:[^"]|"")*)"|([A-Za-z_][A-Za-z0-9_$]*))\s*(?:\(|VALUES\b)/;

/**
 * Reorders a dump as the head of this file says. Returns the SQL to import, the number of
 * CREATE TABLE statements, and `rows`, `{ table: rows }` for every table the dump has rows for.
 */
export function orderDump(sql) {
  const lead = [];
  const createTables = [];
  const uniqueIndexes = [];
  const blocks = [];
  const rest = [];
  let block = null;
  for (const piece of splitSql(sql)) {
    // What follows the last `;` is no statement; it stays where it is, at the end.
    const text = piece.endsWith(";") ? body(piece) : "";
    if (CREATE_TABLE.test(text)) {
      createTables.push(piece);
      block = { name: null, parents: referencedTables(text), rows: [] };
      blocks.push(block);
      continue;
    }
    const [, quoted, bare] = (block && ROW.exec(text)) || [];
    const row = quoted?.replace(/""/g, '"') ?? bare;
    if (row !== undefined && (block.name ?? row) === row) {
      block.name = row;
      block.rows.push(piece);
      continue;
    }
    // Anything else ends the table's rows, so a row-shaped statement of a trigger body, or a
    // row of sqlite_sequence, is never taken for a row of the table before it.
    block = null;
    if (CREATE_UNIQUE_INDEX.test(text)) uniqueIndexes.push(piece);
    else (createTables.length === 0 ? lead : rest).push(piece);
  }

  // Parents first, otherwise in the dump's order; no such order exists for a cycle.
  const ordered = dependenciesFirst(blocks.filter((b) => b.rows.length > 0), (b, other) => b.parents.has(fold(other.name)));

  return {
    sql: [...lead, ...createTables, ...uniqueIndexes, ...ordered.flatMap((b) => b.rows), ...rest].join(""),
    tables: createTables.length,
    rows: Object.fromEntries(ordered.map((b) => [b.name, b.rows.length])),
  };
}
