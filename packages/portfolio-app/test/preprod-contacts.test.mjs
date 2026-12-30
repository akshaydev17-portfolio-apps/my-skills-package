// Contact columns: after a seed, nobody's stored address but the owner's is in the copy.
//
// The rewrite and its proof run here for real, in SQLite (sqlite-wrangler.mjs), on a dump that
// wrangler 4.152.0 really wrote for a local database (fixtures/wrangler-d1-contacts.json): a
// UNIQUE address column, a nullable one that is not unique, a trigger on the rewritten table.
// The same flow was run once, during development, with the real wrangler on local databases
// (the README's research notes say what that showed).
//
// The scan of every other column runs here for real too: its file, the table it leaves its
// answer in, the query that reads it. Its tables are not recorded dumps: they are written by
// hand in the export's form and put into the recorded one, and each test says so.
//
// What these do not show: that a remote D1 runs the rewrite file or the scan's file as SQLite
// does here, what D1 counts as a row read, or that GitHub hands the secret to the step. Only a real pre-prod seed shows those; the README lists
// them. Every address here is made up, on example.com.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONTACTS_FILE, PATTERN_BYTES, SCAN_COLUMNS, SCAN_READ_SQL, SCAN_TABLE, emailShapedSql, entriesFor, freeTextFor, notAddressFor, ownerAddress, placeholderFormSql, proofSql, provesPlaceholders, readContactColumns, redactTableSql, rewriteSql, scanFileSql, scanParts, scanTableSql, searchedSql } from "../skills/portfolio-app/scripts/lib/contacts.mjs";
import { masked } from "../skills/portfolio-app/scripts/lib/data.mjs";
import { parseConfig } from "../skills/portfolio-app/scripts/lib/local.mjs";
import { parseJsonc } from "../skills/portfolio-app/scripts/lib/wrangler-config.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, config } from "./helpers.mjs";
import { cloneWith, fixtureText, isWrite, noContactColumns, preprodFetch, preprodRun, preprodWorld } from "./preprod-helpers.mjs";
import { rows, sqliteWrangler } from "./sqlite-wrangler.mjs";

const lab = JSON.parse(fixtureText("wrangler-d1-contacts.json")).contactsLab;
const T2 = fixtureText("t2.wrangler.jsonc");
const LIVE_ID = "11111111-1111-1111-1111-111111111111";
const TWIN_ID = "22222222-2222-2222-2222-222222222222";
const OWNER = "owner@example.com";
const USERS = { table: "users", column: "email", id: "id" };
const INVITES = { table: "invites", column: "sent_to", id: "code" };
const declare = (...entries) => ({ [CONTACTS_FILE]: JSON.stringify({ demo: entries }) });
/** A config path where there is no config: a run that lacks the secret must not find the real one on this machine. */
const NO_CONFIG = join(tmpdir(), "portfolio-app-no-such-config", "config.json");
const APP_TABLES = "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name";
/** Not the recorded dump: the same rows with every address spelt out in words, as a database that stores none would have them. */
const NO_ADDRESS = lab.dump.replaceAll(/@(example\.com)/gi, " at $1");

/** A repo with T2's config, the lab's migration files and a declaration; the twin starts empty. */
function scene({ declared = declare(USERS, INVITES), dump = lab.dump, stub = {}, extraFiles = {} } = {}) {
  const world = preprodWorld();
  world.site.d1 = [{ uuid: LIVE_ID, name: "demo" }, { uuid: TWIN_ID, name: "demo-preprod" }];
  const s = sqliteWrangler({ dump, ...stub });
  world.local.wrangler = s.wrangler;
  const cloneDir = cloneWith({ "wrangler.jsonc": T2, ...Object.fromEntries(Object.entries(lab.migrations).map(([f, sql]) => [`migrations/${f}`, sql])), ...declared, ...extraFiles });
  return { world, cloneDir, ...s };
}

/** Runs a command the way a deploy job does: credentials and, unless `owner` is null, the owner's address in the environment. */
async function cli(sc, argv, { owner = OWNER, configPath = NO_CONFIG } = {}) {
  const out = [];
  const http = preprodFetch(sc.world.site);
  const proc = preprodRun(sc.world.local);
  const code = await main([...argv, "--clone", sc.cloneDir, "--wrangler", "wrangler.jsonc", "--config", configPath], {
    fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l),
    env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, ...(owner === null ? {} : { PREPROD_OWNER_EMAIL: owner }) },
  });
  return { code, out: out.join("\n"), proc, http };
}
const seed = (sc, opts) => cli(sc, ["seed", "--env", "preprod"], opts);
const migrate = (sc, opts) => cli(sc, ["migrate", "--env", "preprod"], opts);

const emails = (twin) => Object.fromEntries(rows(twin, "SELECT id, email FROM users ORDER BY id").map((r) => [r.id, r.email]));
const sentTo = (twin) => Object.fromEntries(rows(twin, "SELECT code, sent_to FROM invites ORDER BY code").map((r) => [r.code, r.sent_to]));
/** Nothing a log line may hold: an address, a placeholder, or the SQL of the rewrite. */
const assertSaysNoValue = (out) => {
  assert.doesNotMatch(out, /@/, "no address and no placeholder is printed");
  assert.doesNotMatch(out, /UPDATE|SELECT|lower\(/, "no SQL text is printed");
};

test("seed replaces every stored address but the owner's with that row's placeholder, and leaves everything else as copied", async () => {
  const sc = scene();
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(emails(sc.twin), { 1: "owner@example.com", 2: "user-2@preprod.invalid", 3: "user-3@preprod.invalid", 7: "user-7@preprod.invalid" });
  assert.deepEqual(sentTo(sc.twin), {
    a1: "user-a1@preprod.invalid", b2: "user-b2@preprod.invalid", f6: "user-f6@preprod.invalid",
    c3: null, d4: "", e5: "Owner@Example.com",
  }, "the same address twice gets two placeholders; NULL and the empty string hold no address and stay; the owner's stays as it was typed");
  assert.deepEqual(rows(sc.twin, "SELECT id, name, created_at, updated_at FROM users ORDER BY id"), [
    { id: 1, name: "Owner", created_at: "2026-01-01 09:00:00", updated_at: null }, { id: 2, name: "Ada", created_at: "2026-02-02 10:00:00", updated_at: null },
    { id: 3, name: "Bob", created_at: "2026-03-03 11:00:00", updated_at: null }, { id: 7, name: "Carol", created_at: "2026-04-04 12:00:00", updated_at: null },
  ], "names and times are the copy's; the trigger on users did not stamp a row");
  assert.deepEqual(rows(sc.twin, "SELECT count(*) AS n FROM audit"), [{ n: 0 }], "nor did it write the old addresses into another table");
  assert.deepEqual(rows(sc.twin, "SELECT note FROM invites ORDER BY code").map((x) => x.note), ["first", "again, to the same address", "never sent", "address cleared", "to the owner, as typed", "someone with no account"]);
  assert.deepEqual(rows(sc.twin, "SELECT user_id, name FROM trackers ORDER BY id"), [{ user_id: 1, name: "reading" }, { user_id: 2, name: "running" }, { user_id: 7, name: "writing" }]);
  const [trigger] = rows(sc.twin, "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'users_touch'");
  assert.ok(lab.dump.includes(`${trigger.sql};`), "the trigger is back, word for word");
  sc.twin.exec("UPDATE users SET name = 'Ada L.' WHERE id = 2");
  assert.deepEqual(rows(sc.twin, "SELECT updated_at FROM users WHERE id = 2"), [{ updated_at: "touched" }], "and it fires again afterwards");

  assert.match(r.out, /^  contact columns: users\.email: placeholders verified: yes$/m);
  assert.match(r.out, /^  contact columns: invites\.sent_to: placeholders verified: yes$/m);
  assert.match(r.out, /^  contact columns: every other column scanned: no email address found but the owner's and placeholders$/m);
  assert.match(r.out, /^  counts match: yes\nseeded "demo-preprod" from a copy of prod: no foreign-key violation$/m);
  assert.deepEqual(rows(sc.twin, `SELECT name FROM sqlite_master WHERE name = '${SCAN_TABLE}'`), [], "the scan's own table is gone again");
  assertSaysNoValue(r.out);
});

test("the owner's address is in no argument and no output, and in one file that is gone when the step ends", async () => {
  const sc = scene();
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  for (const call of r.proc.calls) assert.doesNotMatch(call.args.join(" "), /owner@example\.com/i, `an argument of ${call.cmd} names the owner's address`);
  assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql", "contacts.sql", "scan.sql"]);
  const [, rewrite, scan] = sc.files;
  assert.match(rewrite.sql, /lower\(trim\("email"\)\) <> 'owner@example\.com'/, "the rewrite names it, in a file");
  assert.match(scan.sql, /replace\(lower\("name"\), 'owner@example\.com', char\(1\)\)/, "and so does the scan, in a file of its own");
  assert.doesNotMatch(scan.sql, /lower\("email"\)|lower\("sent_to"\)/, "which leaves out the declared columns: their proof is the strict one");
  assert.ok(sc.files.every((f) => !f.stillThere()), "no file outlives the step");
  for (const file of [rewrite, scan]) assert.ok(!file.path.startsWith(sc.cloneDir), "and neither was ever inside the checkout, where a later step could upload or cache it");
  assert.equal(new Set(sc.files.map((f) => dirname(f.path))).size, 3, "each has a directory of its own");
  assert.doesNotMatch(SCAN_READ_SQL, /@/, "the query that reads the scan's answer names no address");
  const proof = r.proc.calls.map((c) => c.args.join(" ")).find((text) => text.includes("SELECT DISTINCT"));
  assert.ok(proof && !/example\.com/.test(proof), "the proof's query names no address: the values are compared in memory");
});

test("the rewrite comes before after-seed.sql, so the app's own statements never see another person's address", async () => {
  const sc = scene({ extraFiles: { "preprod/after-seed.sql": "INSERT INTO audit (what) SELECT 'saw ' || email FROM users ORDER BY id;\n" } });
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql", "contacts.sql", "after-seed.sql", "scan.sql"], "and the scan comes after it, on the copy as the seed leaves it");
  assert.deepEqual(rows(sc.twin, "SELECT what FROM audit ORDER BY id").map((x) => x.what), ["saw owner@example.com", "saw user-2@preprod.invalid", "saw user-3@preprod.invalid", "saw user-7@preprod.invalid"]);
  assert.match(r.out, /^  contact columns: every other column scanned: no email address found but the owner's and placeholders$/m, "the owner's address and placeholders inside longer text, in a column nobody declared, are no finding");
});

test("an address is compared trimmed and in lower case: the secret may be typed in any case, and so may the stored value", async () => {
  const typed = scene();
  assert.equal((await seed(typed, { owner: "  Owner@Example.COM \n" })).code, 0);
  assert.equal(emails(typed.twin)[1], "owner@example.com", "kept");
  assert.equal(sentTo(typed.twin).e5, "Owner@Example.com", "kept, and not rewritten into lower case");

  const stored = scene();
  const r = await seed(stored, { owner: "bob@example.com" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(emails(stored.twin), { 1: "user-1@preprod.invalid", 2: "user-2@preprod.invalid", 3: "Bob@Example.com", 7: "user-7@preprod.invalid" }, "the owner's row, stored in mixed case, is the one that stays");
  assert.equal(sentTo(stored.twin).e5, "user-e5@preprod.invalid");
});

test("when the owner is not in the data, every address becomes a placeholder and the proof still holds", async () => {
  const sc = scene();
  const r = await seed(sc, { owner: "nobody@example.com" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(emails(sc.twin), { 1: "user-1@preprod.invalid", 2: "user-2@preprod.invalid", 3: "user-3@preprod.invalid", 7: "user-7@preprod.invalid" });
  assert.deepEqual(rows(sc.twin, "SELECT count(*) AS n FROM invites WHERE sent_to LIKE '%example.com'"), [{ n: 0 }]);
  assert.match(r.out, /users\.email: placeholders verified: yes/);
  assertSaysNoValue(r.out);
});

test("the UNIQUE constraint on the column keeps holding, and an id column that is not unique fails the seed instead of breaking it", async () => {
  const sc = scene();
  assert.equal((await seed(sc)).code, 0);
  assert.deepEqual(rows(sc.twin, "SELECT count(*) AS n, count(DISTINCT email) AS distinct_ FROM users"), [{ n: 4, distinct_: 4 }]);
  assert.throws(() => sc.twin.exec("INSERT INTO users (id, email, name, created_at) VALUES (9, 'user-2@preprod.invalid', 'x', 'now')"), /UNIQUE constraint failed: users\.email/, "the constraint is still there");

  // Not the recorded dump: one name changed, so two rows share the value the placeholder is built from.
  const twoAdas = scene({ dump: lab.dump.replace("'Carol'", "'Ada'"), declared: declare({ table: "users", column: "email", id: "name" }) });
  const r = await seed(twoAdas);
  assert.equal(r.code, 1);
  assert.match(r.out, /replacing other people's addresses in the contact columns of "demo-preprod" failed \(exit 1\); "demo-preprod" was emptied again, so it holds no uncleared copy of prod/);
  assert.match(r.out, /^  wrangler's reason:\n    \[ERROR\] UNIQUE constraint failed: users\.email: SQLITE_ERROR$/m, "the reason names the column and no value");
  assert.deepEqual(rows(twoAdas.twin, APP_TABLES), [], "the copy is not kept");
  assertSaysNoValue(r.out);
});

test("a rewrite that reports success and left an address behind fails the proof, and the twin is emptied", async () => {
  const leftBehind = { "another person's address": "UPDATE users SET email = 'ada@example.com' WHERE id = 2", "another row's placeholder": "UPDATE invites SET sent_to = 'user-zz@preprod.invalid' WHERE code = 'a1'" };
  for (const [what, sql] of Object.entries(leftBehind)) {
    const sc = scene({ stub: { afterFile: (name, twin) => name === "contacts.sql" && twin.exec(sql) } });
    const r = await seed(sc);
    assert.equal(r.code, 1, what);
    assert.match(r.out, /contact columns: (users\.email|invites\.sent_to): placeholders verified: no; "demo-preprod" was emptied again, so it holds no uncleared copy of prod/, what);
    assert.doesNotMatch(r.out, /seeded "demo-preprod"/, what);
    assert.deepEqual(rows(sc.twin, APP_TABLES), [], what);
    assertSaysNoValue(r.out);
  }
  // The same check inside migrate: the seed it runs first is the same seed.
  const sc = scene({ extraFiles: { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY);\n" }, stub: { afterFile: (name, twin) => name === "contacts.sql" && twin.exec(leftBehind["another person's address"]) } });
  const r = await migrate(sc);
  assert.equal(r.code, 1);
  assert.match(r.out, /users\.email: placeholders verified: no/);
  assert.deepEqual(rows(sc.twin, APP_TABLES), [], "no migration ran on a copy that was not cleared");
});

test("a repo with a database and no declaration for it is refused before anything is copied; an empty list is an answer", async () => {
  for (const command of [seed, migrate]) {
    const none = scene({ declared: {} });
    const missing = await command(none);
    assert.equal(missing.code, 1);
    assert.match(missing.out, /preprod\/contact-columns\.json does not exist, and this repo has a database that a seed copies from live \("demo"\)/);
    assert.deepEqual(none.ran, [], "wrangler did not run");

    const other = scene({ declared: noContactColumns("another-database") });
    const unlisted = await command(other);
    assert.equal(unlisted.code, 1);
    assert.match(unlisted.out, /has no entry for the database "demo": declare its contact columns, or "demo": \[\] if it stores no email address/);
    assert.deepEqual(other.ran, []);

    const unreadable = scene({ declared: { [CONTACTS_FILE]: '{ "demo": [{ "table": "users", "colum": "email", "id": "id" }] }' } });
    const bad = await command(unreadable);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /entry 1 of "demo" must name "table", "column" and "id"/);
    assert.deepEqual(unreadable.ran, []);
  }
  // An empty list is the app saying it stores no address. It is taken at its word and then checked.
  const empty = scene({ declared: noContactColumns("demo"), dump: NO_ADDRESS });
  const r = await seed(empty, { owner: null });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^  contact columns: none declared for "demo" in preprod\/contact-columns\.json\n  contact columns: every other column scanned: no email address found but the owner's and placeholders$/m, "the log says the copy was left as copied because the app said so, and that it was looked at");
  assert.deepEqual(emails(empty.twin)[2], "ada at example.com");
  assert.deepEqual(empty.files.map((f) => f.name), ["dump.sql", "scan.sql"], "nothing is rewritten, and the owner's address is not needed");
  assert.doesNotMatch(empty.files[1].sql, /example\.com/, "nor named, when it did not reach the run");
});

test("an empty list is checked: a database that stores an address after all fails the seed, which names its columns and nothing else", async () => {
  for (const command of [seed, migrate]) {
    const sc = scene({ declared: noContactColumns("demo"), extraFiles: { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY);\n" } });
    const r = await command(sc);
    assert.equal(r.code, 1);
    assert.match(r.out, /preprod\/contact-columns\.json does not name invites\.sent_to, users\.email, and in "demo-preprod" a value there is shaped like an email address that is neither the owner's nor a placeholder: declare each in preprod\/contact-columns\.json, as a contact column \(\{ "table", "column", "id" \}\) so that the whole value is replaced, or, when it is free text in which people may have written an address, as \{ "table", "column", "freeText": "<the reason>" \} so that the addresses inside it are, or, when its values hold an at sign and are not addresses \(a model's name joined to a URL\), as \{ "table", "column", "notAddress": "<the reason>", "pattern": "<their shape>" \} so that the copy keeps them and each is held to that shape; "demo-preprod" was emptied again, so it holds no uncleared copy of prod$/);
    assert.doesNotMatch(r.out, /seeded "demo-preprod"|applying/, "nothing is reported as copied, and no migration ran on it");
    assert.deepEqual(rows(sc.twin, APP_TABLES), [], "the copy is not kept");
    assertSaysNoValue(r.out);
    assert.doesNotMatch(r.out, /\d/, "and no figure: not how many values, not how many rows");
  }
});

test("with a column declared, seed and migrate refuse without the owner's address, and never print what they were given", async () => {
  for (const command of [seed, migrate]) {
    const sc = scene();
    const r = await command(sc, { owner: null });
    assert.equal(r.code, 1);
    assert.match(r.out, /declares columns whose addresses are replaced, and the owner's address did not reach this run \(PREPROD_OWNER_EMAIL is empty\)/);
    assert.match(r.out, /preprod-owner-email: \$\{\{ secrets\.PREPROD_OWNER_EMAIL \}\}/, "it says how a job gets it");
    assert.deepEqual(sc.ran, [], "wrangler did not run");
    assert.ok(!r.proc.calls.some((c) => c.cmd === "security"), "and no credential was read first");

    for (const notOne of ["   ", "not-an-address", "first@example.com second@example.com", "first@example.com,second@example.com@x"]) {
      const bad = scene();
      const refused = await command(bad, { owner: notOne });
      assert.equal(refused.code, 1, notOne);
      assert.deepEqual(bad.ran, [], notOne);
      if (notOne.trim() !== "") {
        assert.match(refused.out, /PREPROD_OWNER_EMAIL does not hold one email address/);
        assert.ok(!refused.out.includes(notOne.trim()) && !/first@|second@/.test(refused.out), "the value is not shown");
      }
    }
  }
});

test("on the owner's machine the address comes from the tool's config: the explicit key, else a sign-in list of one, never a guess", async () => {
  const configAt = (extra) => {
    const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
    writeFileSync(path, JSON.stringify({ ...config, ...extra }));
    return path;
  };
  const one = scene();
  assert.equal((await seed(one, { owner: null, configPath: configAt({}) })).code, 0);
  assert.equal(emails(one.twin)[1], "owner@example.com");

  const several = scene();
  const refused = await seed(several, { owner: null, configPath: configAt({ allowedEmails: ["owner@example.com", "ada@example.com"] }) });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /PREPROD_OWNER_EMAIL is not set, and the config's "allowedEmails" holds more than one address and nothing says which is the owner's: add "ownerEmail"/);
  assert.deepEqual(several.ran, []);
  assertSaysNoValue(refused.out);

  const named = scene();
  assert.equal((await seed(named, { owner: null, configPath: configAt({ allowedEmails: ["owner@example.com", "ada@example.com"], ownerEmail: "Ada@Example.com" }) })).code, 0);
  assert.deepEqual(emails(named.twin), { 1: "user-1@preprod.invalid", 2: "ada@example.com", 3: "user-3@preprod.invalid", 7: "user-7@preprod.invalid" });

  assert.deepEqual(ownerAddress({ allowedEmails: ["One@Example.com"], ownerEmail: null }), { value: "one@example.com", source: `the config's "allowedEmails" (its one address)` });
  assert.throws(() => parseConfig(JSON.stringify({ ...config, ownerEmail: "someone-else@example.com" }), "c.json"), /"ownerEmail" must be one of the "allowedEmails"/);
  assert.equal(parseConfig(JSON.stringify({ ...config, ownerEmail: "Owner@Example.com" }), "c.json").ownerEmail, "Owner@Example.com");
});

/** The advice for a declared column that was not found: it never says to drop an entry whose column live still has. */
const FIX_ENTRY = "correct the entry if its name is misspelt or the column was renamed; take an entry out only when live no longer has its column, after the release that drops it";

/** `seed` alone on a copy that lacks the declared column `label` (a pattern): it fails, keeps nothing and names the way on. */
async function refusedAlone(sc, label) {
  const r = await seed(sc);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`names ${label}, which the copy in "demo-preprod" does not have, so it could not be replaced: if a pending migration brings it, run migrate --env preprod, .*; otherwise ${FIX_ENTRY}; "demo-preprod" was emptied again`));
  assert.doesNotMatch(r.out, /seeded "demo-preprod"|placeholders verified: yes/);
  assert.deepEqual(rows(sc.twin, APP_TABLES), [], "the copy is not kept");
  assertSaysNoValue(r.out);
}

test("after-seed.sql cannot put an address into a declared column behind the proof: the seed fails and the twin is emptied", async () => {
  const bad = {
    "a user of its own": "INSERT INTO users (id, email, name, created_at) VALUES (9, 'tester@example.com', 'Tester', 'now');\n",
    "a column refilled": "UPDATE invites SET sent_to = 'ada@example.com' WHERE code = 'a1';\n",
  };
  for (const [what, sql] of Object.entries(bad)) {
    const sc = scene({ extraFiles: { "preprod/after-seed.sql": sql } });
    const r = await seed(sc);
    assert.equal(r.code, 1, what);
    assert.match(r.out, /contact columns: (users\.email|invites\.sent_to): placeholders verified: no; "demo-preprod" was emptied again/, what);
    assert.doesNotMatch(r.out, /placeholders verified: yes/, what);
    assert.deepEqual(rows(sc.twin, APP_TABLES), [], what);
    assertSaysNoValue(r.out);
  }
  const good = scene({ extraFiles: { "preprod/after-seed.sql": "INSERT INTO users (id, email, name, created_at) VALUES (9, 'user-9@preprod.invalid', 'Tester', 'now');\n" } });
  const r = await seed(good);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out.match(/users\.email: placeholders verified: yes/g).length, 1, "one line per column, from the last proof");
});

test("a declared column that prod does not have yet waits for the migration that adds it, and is replaced and proved after it", async () => {
  const SHARED = { table: "trackers", column: "shared_with", id: "id" };
  // The new column is filled from users, whose addresses the seed has replaced by then: tracker 3 gets user 7's placeholder.
  const adds = { "migrations/0003_shared.sql": "ALTER TABLE trackers ADD COLUMN shared_with TEXT;\nUPDATE trackers SET shared_with = (SELECT email FROM users WHERE users.id = trackers.user_id);\n" };
  const sc = scene({ declared: declare(USERS, INVITES, SHARED), extraFiles: adds });
  const r = await migrate(sc);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^  contact columns: trackers\.shared_with: prod does not have it yet; migrate replaces and proves it once the pending migration has added it$/m);
  assert.match(r.out, /^  after the migration, contact columns: trackers\.shared_with: placeholders verified: yes$/m);
  assert.deepEqual(rows(sc.twin, "SELECT id, shared_with FROM trackers ORDER BY id"), [{ id: 1, shared_with: "owner@example.com" }, { id: 2, shared_with: "user-2@preprod.invalid" }, { id: 3, shared_with: "user-3@preprod.invalid" }]);
  assertSaysNoValue(r.out);

  // seed alone cannot tell this column from a renamed or a misspelt one, so it does not pass.
  const alone = scene({ declared: declare(USERS, INVITES, SHARED), extraFiles: adds });
  await refusedAlone(alone, "trackers\\.shared_with");
});

test("a migration that renames a contact column: what it moved is replaced after it, under the new name", async () => {
  const sc = scene({ declared: declare({ table: "users", column: "contact", id: "id" }, INVITES), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } });
  const r = await migrate(sc);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^  after the migration, contact columns: users\.contact: placeholders verified: yes$/m);
  assert.deepEqual(rows(sc.twin, "SELECT id, contact, updated_at FROM users ORDER BY id"), [
    { id: 1, contact: "owner@example.com", updated_at: null }, { id: 2, contact: "user-2@preprod.invalid", updated_at: null },
    { id: 3, contact: "user-3@preprod.invalid", updated_at: null }, { id: 7, contact: "user-7@preprod.invalid", updated_at: null },
  ]);
  assert.deepEqual(rows(sc.twin, "SELECT name FROM d1_migrations ORDER BY id").map((x) => x.name), ["0001_init.sql", "0002_touch.sql", "0003_rename.sql"]);

  await refusedAlone(scene({ declared: declare({ table: "users", column: "contact", id: "id" }, INVITES), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } }), "users\\.contact");
});

/** A repo whose pending migration renames the address column to the declared name. */
const renamed = () => scene({ declared: declare({ table: "users", column: "contact", id: "id" }, INVITES), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } });

/** Gives `answer` to the `nth` query whose text matches; by default the failure of a wrangler that could not reach D1. */
function answerQuery(sc, pattern, nth, answer = { code: 1, stdout: "", stderr: "fetch failed" }) {
  const real = sc.world.local.wrangler;
  let seen = 0;
  sc.world.local.wrangler = (args, opts) => (pattern.test(args.at(args.indexOf("--command") + 1)) && ++seen === nth ? answer : real(args, opts));
}

test("while a declared column is still to come, a failure of any step between the seed and the migration empties the twin", async () => {
  const steps = {
    "which migrations are pending": (sc) => answerQuery(sc, /^SELECT name FROM "d1_migrations"$/, 1),
    "the row counts before": (sc) => answerQuery(sc, /count\(\*\)/, 2),
  };
  for (const [what, arrange] of Object.entries(steps)) {
    const sc = renamed();
    arrange(sc);
    const r = await migrate(sc);
    assert.equal(r.code, 1, what);
    assert.match(r.out, /seeded "demo-preprod"/, `${what}: it failed after the seed`);
    assert.match(r.out, /"demo-preprod" was emptied again, so it holds no uncleared copy of prod/, what);
    assert.ok(!sc.ran.some(({ args }) => args[1] === "migrations"), `${what}: and before the migration`);
    assert.deepEqual(rows(sc.twin, APP_TABLES), [], what);
    assertSaysNoValue(r.out.replaceAll("wrangler@", ""));
  }
});

test("a copy whose addresses are not replaced yet is never offered as a restore point, and a violation after its migration says to seed afresh", async () => {
  const askedBookmark = (r) => r.http.calls.some((c) => JSON.stringify(c).includes("time_travel"));
  const violation = { code: 0, stdout: JSON.stringify([{ results: [{ table: "trackers", rowid: 1, parent: "users", fkid: 0 }], success: true }]), stderr: "" };
  const sc = renamed();
  answerQuery(sc, /^PRAGMA foreign_key_check$/, 2, violation);
  const r = await migrate(sc);
  assert.equal(r.code, 1);
  assert.match(r.out, /"demo-preprod" fails the foreign-key check after the migration \(in trackers\); fix the migration and run migrate again, which seeds afresh; "demo-preprod" was emptied again/);
  assert.doesNotMatch(r.out, /restore|NOT rolled back/);
  assert.equal(askedBookmark(r), false);
  assert.deepEqual(rows(sc.twin, APP_TABLES), []);

  const again = await migrate(sc);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /users\.contact: placeholders verified: yes/, "the advice holds: the next run seeds afresh");

  const replaced = scene({ extraFiles: { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY);\n" } });
  answerQuery(replaced, /^PRAGMA foreign_key_check$/, 2, violation);
  const kept = await migrate(replaced);
  assert.equal(kept.code, 1);
  assert.match(kept.out, /Time Travel bookmark before the migration \(restore point\)/);
  assert.match(kept.out, /it was applied and is NOT rolled back — restore to the bookmark above, or fix forward/);
  assert.equal(askedBookmark(kept), true);
  assert.equal(emails(replaced.twin)[2], "user-2@preprod.invalid", "a copy whose addresses were replaced is kept, and may be restored");
});

test("a migration may drop a contact column or its table, or rename its id column, with the entry kept, and no real address was in the copy it ran on", async () => {
  const changes = {
    "the column dropped": ["ALTER TABLE invites DROP COLUMN sent_to;\n", false],
    "the table dropped": ["DROP TABLE invites;\n", false],
    "the id column renamed": ["ALTER TABLE invites RENAME COLUMN code TO invite_code;\n", true],
  };
  for (const [what, [sql, stays]] of Object.entries(changes)) {
    // The migration first records what it saw, so the twin shows what the column held.
    const sc = scene({ extraFiles: { "migrations/0003_change.sql": `INSERT INTO audit (what) SELECT sent_to FROM invites WHERE sent_to <> '' ORDER BY code;\n${sql}` } });
    const r = await migrate(sc);
    assert.equal(r.code, 0, `${what}: ${r.out}`);
    const seen = ["user-a1@preprod.invalid", "user-b2@preprod.invalid", "Owner@Example.com", "user-f6@preprod.invalid"];
    assert.deepEqual(rows(sc.twin, "SELECT what FROM audit ORDER BY id").map((x) => x.what), seen, what);
    assert.equal(rows(sc.twin, "SELECT name FROM pragma_table_info('invites') WHERE name = 'sent_to'").length, stays ? 1 : 0, what);
    if (stays) assert.deepEqual(rows(sc.twin, "SELECT sent_to FROM invites WHERE sent_to <> '' ORDER BY invite_code").map((x) => x.sent_to), seen, what);
    assert.equal(/^  after the migration, contact columns: invites\.sent_to: placeholders verified: yes$/m.test(r.out), stays, what);
    assert.match(r.out, /^  after the migration, contact columns: users\.email: placeholders verified: yes$/m, what);
    assertSaysNoValue(r.out);
  }

  const both = scene({ declared: declare(USERS, { ...USERS, column: "contact" }, INVITES), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } });
  const renamedToo = await migrate(both);
  assert.equal(renamedToo.code, 0, renamedToo.out);
  assert.match(renamedToo.out, /after the migration, contact columns: users\.contact: placeholders verified: yes/, "old and new name may both be declared until the release");

  const typoToo = scene({ declared: declare(INVITES, { ...USERS, column: "emial" }), extraFiles: { "migrations/0003_drop.sql": "DROP TABLE invites;\n" } });
  const refused = await migrate(typoToo);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /names users\.emial, which "demo-preprod" had neither before nor after the migrations/, "only the column that was never found is named");
  assert.deepEqual(rows(typoToo.twin, APP_TABLES), []);
});

test("a migration that writes addresses into a column the seed proved fails the run and empties the twin, before any later check", async () => {
  const fill = { "migrations/0003_fill.sql": "UPDATE users SET email = 'old' || id || '@example.com';\n" };
  const sc = scene({ extraFiles: fill });
  const r = await migrate(sc);
  assert.equal(r.code, 1);
  assert.match(r.out, /^  contact columns: users\.email: placeholders verified: yes$/m, "the seed's own proof held");
  assert.match(r.out, /contact columns: users\.email: placeholders verified: no; "demo-preprod" was emptied again/);
  assert.doesNotMatch(r.out, /after the migration, contact columns/);
  assert.deepEqual(rows(sc.twin, APP_TABLES), []);
  assertSaysNoValue(r.out);

  const near = scene({ extraFiles: { "migrations/0003_near.sql": "UPDATE users SET email = 'user-@preprod.invalid' WHERE id = 2;\nUPDATE users SET email = 'ada@preprod.invalid' WHERE id = 3;\n" } });
  assert.equal((await migrate(near)).code, 1, "the form is exact");
  assert.deepEqual(rows(near.twin, APP_TABLES), []);

  const halfway = scene({ extraFiles: { ...fill, "migrations/0004_bad.sql": "INSERT INTO no_such_table VALUES (1);\n" } });
  const both = await migrate(halfway);
  assert.equal(both.code, 1);
  assert.match(both.out, /no such table: no_such_table[^]*users\.email: placeholders verified: no; "demo-preprod" was emptied again/, "a later migration failed: both reasons are shown");
  assert.deepEqual(rows(halfway.twin, APP_TABLES), []);

  const unchecked = scene({ extraFiles: fill });
  answerQuery(unchecked, /^PRAGMA foreign_key_check$/, 2);
  assert.equal((await migrate(unchecked)).code, 1);
  assert.deepEqual(rows(unchecked.twin, APP_TABLES), [], "a foreign-key check that cannot run does not hide it");
});

test("when a migration that was to bring a declared column fails, the copy it left unreplaced is not kept", async () => {
  // The rename is rolled back with the statement after it, so the twin still has users.email, which this declaration does not name.
  const sc = scene({ declared: declare({ table: "users", column: "contact", id: "id" }), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\nINSERT INTO no_such_table VALUES (1);\n" } });
  const r = await migrate(sc);
  assert.equal(r.code, 1);
  assert.match(r.out, /wrangler d1 migrations apply on "demo-preprod" failed \(exit 1\); "demo-preprod" was emptied again, so it holds no uncleared copy of prod\n  wrangler's reason:\n    \[ERROR\] no such table: no_such_table: SQLITE_ERROR$/);
  assert.deepEqual(rows(sc.twin, APP_TABLES), []);

  // With every declared column already replaced by the seed, a failed migration leaves the twin to be looked at, as before.
  const replaced = scene({ extraFiles: { "migrations/0003_bad.sql": "INSERT INTO no_such_table VALUES (1);\n" } });
  const failed = await migrate(replaced);
  assert.equal(failed.code, 1);
  assert.doesNotMatch(failed.out, /was emptied again/);
  assert.equal(emails(replaced.twin)[2], "user-2@preprod.invalid");
});

test("a declared name the database does not have is refused and the twin emptied, by seed whatever is pending and by migrate once no migration is left", async () => {
  const typo = declare({ table: "users", column: "emial", id: "id" });
  const more = { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY);\n" };
  await refusedAlone(scene({ declared: typo }), "users\\.emial");
  await refusedAlone(scene({ declared: typo, extraFiles: more }), "users\\.emial");

  const prodHasAll = scene({ declared: typo });
  const r = await migrate(prodHasAll);
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`names users\\.emial, which "demo-preprod" does not have, and no migration is pending that could add it: ${FIX_ENTRY}; "demo-preprod" was emptied again`));
  assert.deepEqual(rows(prodHasAll.twin, APP_TABLES), []);

  const pending = scene({ declared: typo, extraFiles: more });
  const later = await migrate(pending);
  assert.equal(later.code, 1);
  assert.match(later.out, new RegExp(`names users\\.emial, which "demo-preprod" had neither before nor after the migrations: ${FIX_ENTRY}; "demo-preprod" was emptied again`));
  assert.deepEqual(rows(pending.twin, APP_TABLES), []);

  const noId = scene({ declared: declare({ table: "users", column: "email", id: "uid" }) });
  const refused = await seed(noId);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /builds the placeholder of users\.email from an "id" column the table does not have \("uid"\)/);
  assert.deepEqual(rows(noId.twin, APP_TABLES), []);
});

// --- the scan of every other column ----------------------------------------------------

const SCANNED = /^  contact columns: every other column scanned: no email address found but the owner's and placeholders$/m;
const quoted = (value) => (value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`);
/** Not the recorded dump: `sql`, tables with their rows in the export's form, put into it before what follows the rows. */
const withTables = (sql, dump = lab.dump) => dump.replace("DELETE FROM sqlite_sequence;", `${sql}\nDELETE FROM sqlite_sequence;`);
/** A table of notes: free text in `body`, and `meta`, which the app fills itself. */
const notes = (...bodies) => ["CREATE TABLE notes (\n  id INTEGER PRIMARY KEY,\n  body TEXT,\n  meta TEXT\n);",
  ...bodies.map((body, i) => `INSERT INTO "notes" ("id","body","meta") VALUES(${i + 1},${quoted(body)},NULL);`)].join("\n");
const NOTES_BODY = { table: "notes", column: "body", freeText: "what people typed into a note, which may quote an address" };
const stray = (label) => new RegExp(`preprod/contact-columns\\.json does not name ${label}, and in "demo-preprod" a value there is shaped like an email address that is neither the owner's nor a placeholder: declare each in .*; "demo-preprod" was emptied again, so it holds no uncleared copy of prod$`);

/** The seed failed for the columns `label` (a pattern), kept nothing, and printed no value, no SQL and no figure. */
function assertStray(sc, r, label, what) {
  assert.equal(r.code, 1, `${what}: ${r.out}`);
  assert.match(r.out, stray(label), what);
  assert.deepEqual(rows(sc.twin, APP_TABLES), [], `${what}: the copy is not kept`);
  assertSaysNoValue(r.out);
  assert.doesNotMatch(r.out, /\d/, `${what}: no figure`);
}

test("an address in a column the declaration does not name fails the seed, whether it is the whole value or stands inside longer text", async () => {
  const forgotten = scene({ declared: declare(USERS) });
  assertStray(forgotten, await seed(forgotten), "invites\\.sent_to", "a second address column, not declared");

  const others = {
    "inside a sentence": "write to ada@example.com, please",
    "in a JSON value": '{"name":"Ada","email":"Ada@Example.com"}',
    "in an address of a page": "https://ada@files.example.com/report.pdf",
    "more before the owner's": "xowner@example.com",
    "more after the owner's": "owner@example.com.au",
    "more after the placeholder's domain": "user-3@preprod.invalid.example.com",
    "in another script, as the whole value": "用户@例子.中国",
    "with spaces and a line end around it": "  carol@example.com\n",
  };
  for (const [what, body] of Object.entries(others)) {
    const sc = scene({ dump: withTables(notes("nothing here", body)) });
    assertStray(sc, await seed(sc), "notes\\.body", what);
  }
});

test("the owner's address, a placeholder and text that only looks a little like an address are no finding, wherever they stand", async () => {
  const fine = [
    "owner@example.com", "  Owner@Example.COM\n", "mine is owner@example.com.", '{"email":"owner@example.com","cc":["user-3@preprod.invalid","<Owner@Example.com>"]}',
    "mailto:owner@example.com?subject=hello", "user-zz@preprod.invalid", "moved to user-7@preprod.invalid, see above.",
    "thanks @ada, see you at 5", "https://example.com/@ada/a-post.html", "RAM KUMAR @ PAPPU", "DEVAPPA@DEVAGOWDA.Y", "TIRAVITAMANKAI@LOURDHUMARY", "admin@localhost", "", null,
  ];
  const sc = scene({ dump: withTables(notes(...fine)) });
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, SCANNED);
  assert.deepEqual(rows(sc.twin, "SELECT body FROM notes ORDER BY id").map((x) => x.body), fine, "and nothing of it was changed");
  assertSaysNoValue(r.out);
});

const REDACTED = "redacted@preprod.invalid";
const FREE = declare(USERS, INVITES, NOTES_BODY);
const bodies = (twin) => rows(twin, "SELECT body FROM notes ORDER BY id").map((x) => x.body);

test("in a column declared free text every address but the owner's is replaced in place, the rest of the text stays, and the scan passes", async () => {
  const E_ACUTE = "\\u00e9";
  const cases = [
    ["nothing here, 5 @ 6", "nothing here, 5 @ 6"],
    [null, null],
    ["ask ada@example.com or <Dan@Example.com>, not me", `ask ${REDACTED} or <${REDACTED}>, not me`],
    ["mine is Owner@Example.COM, theirs carol@example.com.", `mine is Owner@Example.COM, theirs ${REDACTED}.`],
    ["xowner@example.com and owner@example.com.au", `${REDACTED} and ${REDACTED}`],
    ["see user-7@preprod.invalid and bob@example.com", `see user-7@preprod.invalid and ${REDACTED}`],
    ["https://ada@files.example.com/a", "https://redacted@preprod.invalid/a"],
    ["https://example.com/@ada/post", "https://example.com/@ada/post"],
    ["用户@例子.中国", REDACTED],
    ["the logo is logo@2x.png", `the logo is ${REDACTED}`],
    ['{"email":"ada@example.com","cc":["owner@example.com","dan@example.com"],"n":1}', `{"email":"${REDACTED}","cc":["owner@example.com","${REDACTED}"],"n":1}`],
    ['{"text":"hello\\nada@example.com\\nbye"}', `{"text":"hello\\n${REDACTED}\\nbye"}`],
    [`{"text":"caf${E_ACUTE}ada@example.com"}`, `{"text":"caf${E_ACUTE}${REDACTED}"}`],
    ['{"handle":"@ada","site":"x.com"}', '{"handle":"@ada","site":"x.com"}'],
  ];
  const sc = scene({ dump: withTables(notes(...cases.map(([body]) => body))), declared: FREE });
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, SCANNED);
  assert.deepEqual(bodies(sc.twin), cases.map(([, after]) => after));
  for (const [i, [body]] of cases.entries()) {
    if (body?.startsWith("{")) assert.doesNotThrow(() => JSON.parse(bodies(sc.twin)[i]), body);
  }
  assert.doesNotMatch(r.out, /notes\.body/, "the log says nothing of what was found there");
  assertSaysNoValue(r.out);
  assert.doesNotMatch(r.out.replace(/^seeded [^\n]*\n|^  [a-z0-9_]+: \d+$/gm, ""), /\d/, "nothing says how many: the log may be public");
  assert.ok(sc.files.every((f) => !f.stillThere() && !f.path.startsWith(sc.cloneDir)), "the file that names the owner's address is outside the checkout and gone");
  for (const call of r.proc.calls) assert.doesNotMatch(call.args.join(" "), /owner@example\.com/i);
});

test("an entry of free text cleans its own column and no other, and one whose column the copy lacks says so", async () => {
  const beside = scene({ dump: withTables(notes("ask ada@example.com")).replace("VALUES(1,'ask ada@example.com',NULL)", "VALUES(1,'ask ada@example.com','from carol@example.com')"), declared: FREE });
  assertStray(beside, await seed(beside), "notes\\.meta", "the column beside it");

  const gone = scene({ declared: FREE });
  const absent = await seed(gone);
  assert.equal(absent.code, 0, absent.out);
  assert.match(absent.out, /^  contact columns: notes\.body: declared free text, and no table of the copy stores such a column: nothing to redact$/m);
});

test("the redaction leaves a BLOB and a number as they are, writes only the rows the scan would find, and changes nothing when it runs again", () => {
  const { twin } = sqliteWrangler({ dump: "" });
  const columns = Array.from({ length: 8 }, (_, i) => `c ${i}`);
  twin.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, ${columns.map((c) => `"${c}"`).join(", ")}); CREATE TABLE written (id); CREATE TRIGGER t_written AFTER UPDATE ON t BEGIN INSERT INTO written VALUES (NEW.id); END`);
  const address = Buffer.from("ada@example.com");
  const insert = twin.prepare('INSERT INTO t ("c 0", "c 1", "c 7") VALUES (?, ?, ?)');
  for (const values of [[address, 42, 4.5], ["to ada@example.com", "plain", "to owner@example.com"], ["plain", null, "carol@example.com"], ["plain", "owner@example.com", null]]) insert.run(...values);
  const read = () => rows(twin, 'SELECT "c 0" AS a, "c 1" AS b, "c 7" AS c FROM t ORDER BY id');
  twin.exec(redactTableSql("t", columns, OWNER));
  const once = read();
  assert.deepEqual(once.map(({ a, b, c }) => [typeof a === "string" ? a : Buffer.from(a), b, c]), [[address, 42, 4.5], [`to ${REDACTED}`, "plain", "to owner@example.com"], ["plain", null, REDACTED], ["plain", "owner@example.com", null]]);
  assert.deepEqual(rows(twin, "SELECT id FROM written ORDER BY id").map((x) => x.id), [2, 3]);
  twin.exec(redactTableSql("t", columns, OWNER));
  assert.deepEqual(read(), once);
  assert.equal(rows(twin, "SELECT id FROM written").length, 2, "the second run wrote no row");
});

test("a table with more free-text columns than one statement takes is redacted in every one of them", async () => {
  const columns = Array.from({ length: 19 }, (_, i) => `t${i}`);
  const wide = `CREATE TABLE wide (\n  ${columns.map((c) => `${c} TEXT`).join(",\n  ")}\n);\nINSERT INTO "wide" (${columns.map((c) => `"${c}"`).join(",")}) VALUES(${columns.map((c) => `'to ${c}@example.com'`).join(",")});`;
  const sc = scene({ dump: withTables(wide), declared: declare(USERS, INVITES, ...columns.map((column) => ({ table: "wide", column, freeText: "what people typed" }))) });
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(rows(sc.twin, "SELECT * FROM wide"), [Object.fromEntries(columns.map((c) => [c, `to ${REDACTED}`]))]);
});

test("a trigger that the redaction fires cannot leave an address behind: not in the text, not in a contact column, not in a third table", async () => {
  const trigger = (body) => ({ dump: withTables(notes("ask ada@example.com")).replace("CREATE TRIGGER users_touch", `CREATE TRIGGER notes_touch AFTER UPDATE ON notes BEGIN ${body} END;\nCREATE TRIGGER users_touch`), declared: FREE });
  const cases = [
    ["UPDATE notes SET body = OLD.body WHERE id = OLD.id;", /portfolio-app: notes\.body: declared free text and redacted, and in "demo-preprod" a value there is still shaped like an email address/],
    ["UPDATE invites SET sent_to = OLD.body WHERE code = 'a1';", /contact columns: invites\.sent_to: placeholders verified: no/],
    ["INSERT INTO audit (what) VALUES (OLD.body);", /does not name audit\.what, and in "demo-preprod"/],
  ];
  for (const [body, message] of cases) {
    const sc = scene(trigger(body));
    const r = await seed(sc);
    assert.equal(r.code, 1, body);
    assert.match(r.out, message);
    assert.match(r.out, /"demo-preprod" was emptied again/);
    assert.deepEqual(rows(sc.twin, APP_TABLES), [], body);
    assertSaysNoValue(r.out);
  }
});

test("a free-text column that a pending migration adds or fills is redacted after the migration", async () => {
  const added = { table: "trackers", column: "remark", freeText: "what people typed about a tracker" };
  const sc = scene({ declared: declare(USERS, INVITES, added), extraFiles: { "migrations/0003_remark.sql": "ALTER TABLE trackers ADD COLUMN remark TEXT;\nUPDATE trackers SET remark = 'ask friend' || id || '@example.com';\n" } });
  const r = await migrate(sc);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^  contact columns: trackers\.remark: declared free text, and no table of the copy stores such a column: nothing to redact$/m, "the seed's own copy did not have it");
  assert.match(r.out, /^  after the migration, contact columns: every other column scanned: no email address found but the owner's and placeholders$/m);
  assert.doesNotMatch(r.out, /after the migration, contact columns: trackers\.remark/);
  assert.deepEqual([...new Set(rows(sc.twin, "SELECT remark FROM trackers").map((x) => x.remark))], [`ask ${REDACTED}`]);
  assertSaysNoValue(r.out);
});

test("a free-text entry alone needs the owner's address, as a contact column does", async () => {
  for (const command of [seed, migrate]) {
    const sc = scene({ dump: withTables(notes("ask ada@example.com"), NO_ADDRESS), declared: declare(NOTES_BODY) });
    const r = await command(sc, { owner: null });
    assert.equal(r.code, 1);
    assert.match(r.out, /declares columns whose addresses are replaced, and the owner's address did not reach this run/);
    assert.deepEqual(sc.ran, [], "wrangler did not run");
  }
  const given = scene({ dump: withTables(notes("ask ada@example.com"), NO_ADDRESS), declared: declare(NOTES_BODY) });
  const r = await seed(given);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(bodies(given.twin), [`ask ${REDACTED}`]);
});

test("the scan looks at the copy as the seed leaves it: rows after-seed.sql deletes are not held against the app, rows it adds are", async () => {
  const cleared = scene({ dump: withTables(notes("write to ada@example.com")), extraFiles: { "preprod/after-seed.sql": "DELETE FROM notes;\n" } });
  const r = await seed(cleared);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, SCANNED);

  const added = scene({ extraFiles: { "preprod/after-seed.sql": "INSERT INTO audit (what) VALUES ('a tester, tester@example.com');\n" } });
  assertStray(added, await seed(added), "audit\\.what", "a row of its own");
});

test("after the migrations every other column is scanned again: an address a migration writes into a column nobody declared fails the run", async () => {
  const adds = { "migrations/0003_shared.sql": "ALTER TABLE trackers ADD COLUMN shared_with TEXT;\nUPDATE trackers SET shared_with = 'friend' || id || '@example.com';\n" };
  const sc = scene({ extraFiles: adds });
  const r = await migrate(sc);
  assert.equal(r.code, 1);
  assert.equal(r.out.match(/contact columns: every other column scanned: no email address found but the owner's and placeholders/g).length, 1, "the seed's own scan passed: the copy was clean before the migration");
  assert.match(r.out, stray("trackers\\.shared_with"));
  assert.doesNotMatch(r.out, /after the migration, contact columns: every other column/);
  assert.deepEqual(rows(sc.twin, APP_TABLES), []);
  assertSaysNoValue(r.out);

  const declared = scene({ declared: declare(USERS, INVITES, { table: "trackers", column: "shared_with", id: "id" }), extraFiles: adds });
  const fixed = await migrate(declared);
  assert.equal(fixed.code, 0, fixed.out);
  assert.match(fixed.out, /^  contact columns: the other columns are scanned after the migration, once every declared column is there$/m, "with a declared column still to come, the one scan is the one after the migration");
  assert.match(fixed.out, /^  after the migration, contact columns: every other column scanned: no email address found but the owner's and placeholders$/m);
  assert.deepEqual(rows(declared.twin, "SELECT shared_with FROM trackers ORDER BY id").map((x) => x.shared_with), ["user-1@preprod.invalid", "user-2@preprod.invalid", "user-3@preprod.invalid"]);

  const harmless = scene({ extraFiles: { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY, label TEXT);\nINSERT INTO more (label) SELECT email FROM users;\n" } });
  const copied = await migrate(harmless);
  assert.equal(copied.code, 0, copied.out);
  assert.match(copied.out, /^  after the migration, contact columns: every other column scanned: no email address found but the owner's and placeholders$/m, "what a migration copies out of a replaced column is the owner's address and placeholders");

  // A migration that fails after one before it was applied: the scan still runs on what is there.
  const halfway = scene({ extraFiles: { ...adds, "migrations/0004_bad.sql": "INSERT INTO no_such_table VALUES (1);\n" } });
  const both = await migrate(halfway);
  assert.equal(both.code, 1);
  assert.match(both.out, /no such table: no_such_table[^]*does not name trackers\.shared_with[^]*"demo-preprod" was emptied again/);
  assert.deepEqual(rows(halfway.twin, APP_TABLES), []);
});

test("a rename of a contact column is scanned once, after the migration, and the old name is not held against it", async () => {
  const sc = scene({ declared: declare({ table: "users", column: "contact", id: "id" }, INVITES), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } });
  const r = await migrate(sc);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql", "contacts.sql", "contacts.sql", "scan.sql"], "the seed's own scan waited: users.email held real addresses under a name the declaration does not have");
  assert.match(r.out, /^  after the migration, contact columns: every other column scanned: no email address found but the owner's and placeholders$/m);
});

/** Not a recorded dump: one table for each of SQLite's typing rules the scan leans on, with the rows `values` gives. */
const TYPES = [
  "CREATE TABLE loose (\n  id INTEGER PRIMARY KEY,\n  n INTEGER,\n  r REAL,\n  b BLOB\n);",
  "CREATE TABLE strict_one (\n  id INTEGER PRIMARY KEY,\n  k INT,\n  a ANY\n) STRICT;",
  "CREATE TABLE no_rowid (\n  code TEXT PRIMARY KEY,\n  who TEXT\n) WITHOUT ROWID;",
  "CREATE TABLE halves (\n  local TEXT,\n  host TEXT,\n  joined TEXT GENERATED ALWAYS AS (local || '@' || host) VIRTUAL\n);",
];
const typed = ({ n, b, a, who, host }) => withTables([
  TYPES[0], `INSERT INTO "loose" ("id","n","r","b") VALUES(1,${n},2.5,${b});`,
  TYPES[1], `INSERT INTO "strict_one" ("id","k","a") VALUES(1,7,${a});`,
  TYPES[2], `INSERT INTO "no_rowid" ("code","who") VALUES('k1',${who});`,
  TYPES[3], `INSERT INTO "halves" ("local","host") VALUES('ada',${host});`,
].join("\n")).replace("CREATE TRIGGER users_touch", "CREATE VIEW people AS SELECT name, 'someone@example.com' AS shown FROM users;\nCREATE TRIGGER users_touch");

test("which columns are scanned follows what SQLite stores, not what a column declares", async () => {
  const nothing = { n: "41", b: "X'00FF'", a: "'plain'", who: "'nobody'", host: "'nowhere'" };
  const clean = scene({ dump: typed(nothing) });
  const r = await seed(clean);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, SCANNED, "a view is not a table: what it shows is not stored");
  assert.deepEqual(rows(clean.twin, "SELECT typeof(n) AS n, typeof(b) AS b FROM loose"), [{ n: "integer", b: "blob" }]);

  const cases = {
    "text in a column declared INTEGER": [{ n: "'ada@example.com'" }, "loose\\.n"],
    "text in a column declared BLOB": [{ b: "'ada@example.com'" }, "loose\\.b"],
    "a column of a STRICT table that takes any value": [{ a: "'ada@example.com'" }, "strict_one\\.a"],
    "a table WITHOUT ROWID": [{ who: "'ada@example.com'" }, "no_rowid\\.who"],
    "several at once, each named": [{ n: "'ada@example.com'", who: "'ada@example.com'" }, "loose\\.n, no_rowid\\.who"],
  };
  for (const [what, [values, label]] of Object.entries(cases)) {
    const sc = scene({ dump: typed({ ...nothing, ...values }) });
    assertStray(sc, await seed(sc), label, what);
  }

  // The bytes of an address stored as a BLOB are not text; SQLite says so, and the scan looks at text.
  const blob = scene({ dump: typed({ ...nothing, b: `X'${Buffer.from("ada@example.com").toString("hex")}'` }) });
  const passed = await seed(blob);
  assert.equal(passed.code, 0, passed.out);
  assert.deepEqual(rows(blob.twin, "SELECT CAST(b AS TEXT) AS b, typeof(b) AS stored FROM loose"), [{ b: "ada@example.com", stored: "blob" }]);
});

test("a generated column that holds an address fails the seed, and nothing tells the app to declare it: the columns it is computed from are cleaned", async () => {
  const CLEAN = 'a generated column cannot be changed: change the columns it is computed from in preprod/after-seed\\.sql, which runs before the scan \\(declaring those columns helps only when one of them holds the whole address by itself, not half of it\\)';
  const values = { n: "41", b: "X'00FF'", a: "'plain'", who: "'nobody'", host: "'example.com'" };
  const refused = async (sc, command, message) => {
    const r = await command(sc);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, new RegExp(`${message}; "demo-preprod" was emptied again, so it holds no uncleared copy of prod$`));
    assert.deepEqual(rows(sc.twin, APP_TABLES), [], "the copy is not kept");
    assertSaysNoValue(r.out);
    return r;
  };
  const finding = `in "demo-preprod" a value of halves\\.joined is shaped like an email address that is neither the owner's nor a placeholder, and ${CLEAN}`;
  const undeclared = await refused(scene({ dump: typed(values) }), seed, finding);
  assert.doesNotMatch(undeclared.out, /declare each|freeText/);
  const beside = await refused(scene({ dump: typed({ ...values, who: "'ada@example.com'" }) }), seed, finding);
  assert.match(beside.out, /does not name no_rowid\.who, and in "demo-preprod"/, "a column that can be declared is named beside it, with its own advice");

  const JOINED = { table: "halves", column: "Joined" };
  const entries = [{ ...JOINED, id: "local" }, { ...JOINED, freeText: "two halves of an address" }];
  const names = `preprod/contact-columns\\.json names halves\\.Joined, and ${CLEAN}, and take the entry out`;
  for (const entry of entries) {
    for (const dump of [typed(values), typed(values).replace("host) VIRTUAL", "host) STORED")]) {
      const sc = scene({ dump, declared: declare(USERS, INVITES, entry) });
      await refused(sc, seed, names);
      assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql"], "refused before any UPDATE is sent");
    }
    const added = scene({ declared: declare(USERS, INVITES, entry), extraFiles: { "migrations/0003_halves.sql": `${TYPES[3]}\nINSERT INTO halves (local, host) VALUES ('ada', 'example.com');\n` } });
    await refused(added, migrate, names);
  }

  const cleaned = scene({ dump: typed(values), extraFiles: { "preprod/after-seed.sql": "UPDATE halves SET host = 'nowhere';\n" } });
  const viaFile = await seed(cleaned);
  assert.equal(viaFile.code, 0, viaFile.out);
  assert.match(viaFile.out, SCANNED, "the advice holds");
});

test("a virtual table is scanned where its text is stored, in the tables it keeps beside it", async (t) => {
  const fts = { "migrations/0003_search.sql": "CREATE VIRTUAL TABLE notes_fts USING fts5(body);\nINSERT INTO notes_fts (body) VALUES ('write to ada@example.com');\n" };
  const sc = scene({ extraFiles: fts });
  const r = await migrate(sc);
  if (/no such module: fts5/.test(r.out)) return t.skip("this Node's SQLite has no FTS5");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, stray("notes_fts_content\\.c0"));
  assert.deepEqual(rows(sc.twin, APP_TABLES), []);

  const fromText = scene({ dump: withTables(notes("write to ada@example.com")), declared: FREE, extraFiles: { "migrations/0003_search.sql": "CREATE VIRTUAL TABLE notes_fts USING fts5(body);\nINSERT INTO notes_fts (body) SELECT body FROM notes;\n" } });
  const clean = await migrate(fromText);
  assert.equal(clean.code, 0, clean.out);
  assert.deepEqual(rows(fromText.twin, "SELECT body FROM notes_fts"), [{ body: `write to ${REDACTED}` }], "an index made from redacted text holds what the text holds");
});

/** Not the recorded dump: the owner's address as it was, everyone else's spelt out in words. */
const OWNER_ONLY = lab.dump.replaceAll(/'(ada|Bob|carol|dan)@example\.com'/gi, "'$1 at example.com'");

test("with no contact column declared the owner's address is not needed, and is used when it reaches the run", async () => {
  const given = scene({ declared: noContactColumns("demo"), dump: OWNER_ONLY });
  const r = await seed(given);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, SCANNED);
  assert.equal(emails(given.twin)[1], "owner@example.com", "as copied");

  const without = scene({ declared: noContactColumns("demo"), dump: OWNER_ONLY });
  const refused = await seed(without, { owner: null });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /does not name invites\.sent_to, users\.email, and in "demo-preprod" a value there is shaped like an email address that is not a placeholder \(the owner's address did not reach this run, so the owner's own counts as anyone's: in a job that declares "environment: preprod-data", give the action the input "preprod-owner-email: \$\{\{ secrets\.PREPROD_OWNER_EMAIL \}\}"/);
  assert.deepEqual(rows(without.twin, APP_TABLES), []);
  assertSaysNoValue(refused.out);

  const configAt = (extra) => {
    const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
    writeFileSync(path, JSON.stringify({ ...config, ...extra }));
    return path;
  };
  const machine = scene({ declared: noContactColumns("demo"), dump: OWNER_ONLY });
  assert.equal((await seed(machine, { owner: null, configPath: configAt({}) })).code, 0, "on the owner's machine it comes from the config");

  // A config that cannot say whose address is the owner's is a refusal only where the address is needed.
  const several = scene({ declared: noContactColumns("demo"), dump: NO_ADDRESS });
  const unsure = await seed(several, { owner: null, configPath: configAt({ allowedEmails: ["owner@example.com", "ada@example.com"] }) });
  assert.equal(unsure.code, 0, unsure.out);

  const garbled = scene({ declared: noContactColumns("demo"), dump: NO_ADDRESS });
  const bad = await seed(garbled, { owner: "not-an-address" });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /PREPROD_OWNER_EMAIL does not hold one email address/);
  assert.deepEqual(garbled.ran, [], "a value that was given and is not an address is refused before anything is copied");
});

test("what is shaped like an email address, value by value, in SQLite", () => {
  const OTHERS = 1;
  const NONE = 0;
  const cases = [
    ["ada@example.com", OTHERS], ["  Ada@Example.COM ", OTHERS], ["Frank@Example.com", OTHERS, "it ends in the owner's address and is another person's"],
    ["owner@example.com", NONE], [" Owner@Example.com\n", NONE], ["owner@example.com;owner@example.com", NONE], ["<owner@example.com>", NONE], ["mailto:owner@example.com", NONE],
    ["owner@example.com, ada@example.com", OTHERS], ["my.owner@example.com", OTHERS], ["xowner@example.com", OTHERS], ["owner@example.com.au", OTHERS], ["owner@example.comx", OTHERS], ["owner@example.com-x", OTHERS],
    ["user-7@preprod.invalid", NONE], ["ada@preprod.invalid", NONE, "any address at the reserved domain: nobody's"], ["x@preprod.invalid.example.com", OTHERS], ["x@preprod.invalidx", OTHERS],
    ['{"email":"owner@example.com"}', NONE], ['{"email":"ada@example.com","n":1}', OTHERS], ['{"to":["owner@example.com","user-3@preprod.invalid"]}', NONE],
    ["write to ada@example.com please", OTHERS], ["https://user@host.example.com/path", OTHERS], ["see x@y, then a.bc", OTHERS, "the dot need not belong to the @: a finding all the same"], ["see x@y, then a.b", NONE],
    ["用户@例子.中国", OTHERS], ["note: 用户@例子.中国 wrote", NONE, "inside longer text only Latin letters are seen"], ["a@b@c.de", OTHERS], ["a@b@c", NONE],
    ['{"handle":"@ada","site":"x.com"}', NONE, "compact JSON is not one address"],
    ["logo@2x.png", OTHERS, "a file name of this form is a finding"], ["react@18.2.0", OTHERS], ["uses react@18.2.0 and so on", NONE],
    ["hello @bob, see you", NONE], ["https://medium.com/@someone/a-post.html", NONE], ["meet me @ 5pm.", NONE], ["admin@localhost", NONE], ["DEVAPPA@DEVAGOWDA.Y", NONE], ["ABUL FARAHA @ MD. ABUL FARAH", NONE],
    ["no at sign here.com", NONE], ["", NONE], [null, NONE], [42, NONE], [4.5, NONE], [Buffer.from("ada@example.com"), NONE, "a BLOB is not text"],
  ];
  const db = sqliteWrangler({ dump: "" }).twin;
  db.exec("CREATE TABLE t (v)");
  const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
  const shaped = (value, owner) => {
    db.exec("DELETE FROM t");
    insert.run(value);
    return rows(db, `SELECT coalesce(max(${emailShapedSql("s", owner)}), 0) AS hit FROM (SELECT ${searchedSql("v", owner)} AS s FROM t)`)[0].hit;
  };
  for (const [value, expected, why = ""] of cases) {
    assert.equal(shaped(value, OWNER), expected, `${JSON.stringify(String(value))} ${why}`);
    // Without the owner's address the owner's own counts as anyone's; nothing else changes.
    const holdsOwners = typeof value === "string" && /owner@example\.com/i.test(value);
    assert.equal(shaped(value, null), holdsOwners ? OTHERS : expected, `with no owner known: ${JSON.stringify(String(value))}`);
  }
});

test("the scan reads a table once in one statement, keeps D1's limits on patterns, and quotes names as SQLite does", () => {
  const plan = [{ table: "users", columns: ["name", "created_at"] }, { table: 'odd "people"', columns: ["e mail", "it's"] }];
  const file = scanFileSql(scanParts(plan), "o'neil@example.com");
  const statements = file.trim().split(";\n");
  assert.equal(statements.length, 2 + plan.length, "the answer's table is dropped if a run left it, made, and then one statement for each table");
  assert.equal(statements[0], `DROP TABLE IF EXISTS "${SCAN_TABLE}"`);
  for (const [i, { table }] of plan.entries()) {
    const from = ` FROM "${table.replaceAll('"', '""')}"`;
    assert.equal(statements[2 + i].split(from).length - 1, 1, `${table} is read in one pass, for all its columns`);
  }
  assert.match(file, /replace\(lower\("it's"\), 'o''neil@example\.com', char\(1\)\)/);
  assert.doesNotMatch(scanFileSql(scanParts(plan), null), /example\.com|char\(1\)/, "with no owner known none is named");

  // D1 refuses a LIKE or GLOB pattern of more than 50 bytes,.
  for (const [, pattern] of file.matchAll(/GLOB \(?'([^']*)'/g)) assert.ok(Buffer.byteLength(pattern) <= 50, pattern);
  // Real SQL: the awkward names, an empty table, and the answer read back as the tool reads it.
  const sc = sqliteWrangler({ dump: "" });
  sc.twin.exec(`CREATE TABLE users (name, created_at); CREATE TABLE "odd ""people""" ("e mail", "it's"); INSERT INTO "odd ""people""" VALUES ('x', 'carol@example.com'), ('o''neil@example.com', NULL)`);
  sc.twin.exec(file);
  const [read, drop] = SCAN_READ_SQL.split("; ");
  assert.deepEqual(rows(sc.twin, read), [{ name: "users", part: 0, flags: "00" }, { name: 'odd "people"', part: 0, flags: "01" }]);
  sc.twin.exec(drop);
  sc.twin.exec(file);
  sc.twin.exec(file);
  assert.equal(rows(sc.twin, read).length, 2, "a run that died before its answer was read leaves nothing the next one trips on");
});

test("a wide table is scanned in several statements, each within D1's limits, and an address in its last column is found", async () => {
  const columns = Array.from({ length: 100 }, (_, i) => `a_rather_long_column_name_${i}`);
  const wide = (last) => withTables(`CREATE TABLE wide (\n  ${columns.map((c) => `${c} TEXT`).join(",\n  ")}\n);\nINSERT INTO "wide" ("${columns[0]}","${columns[99]}") VALUES('plain',${quoted(last)});`);
  const parts = scanParts([{ table: "wide", columns }]);
  assert.deepEqual(parts.flatMap((part) => part.columns), columns, "every column is in one part");
  // The real wrangler 4.152.0's local D1 refused the statement at 75 columns and ran it at 74.
  assert.ok(SCAN_COLUMNS < 75 && parts.every((part) => part.columns.length <= SCAN_COLUMNS));
  for (const part of parts) assert.ok(Buffer.byteLength(scanTableSql(part, "a-long-address-of-the-owner@mail.example.com")) < 100_000);

  const sc = scene({ dump: wide("ada@example.com") });
  const r = await seed(sc);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, stray("wide\\.a_rather_long_column_name_99"));
  assert.deepEqual(rows(sc.twin, APP_TABLES), []);

  const clean = scene({ dump: wide("nobody") });
  assert.equal((await seed(clean)).code, 0);

  const unanswered = scene({ dump: wide("nobody"), stub: { afterFile: (name, twin) => name === "scan.sql" && twin.exec(`DELETE FROM "${SCAN_TABLE}" WHERE name = 'wide' AND part = 2`) } });
  const short = await seed(unanswered);
  assert.equal(short.code, 1);
  assert.match(short.out, /did not answer for every table and column; "demo-preprod" was emptied again/, "a part with no answer is not read as no address");
});

test("names are quoted as SQLite quotes them, and a row with no id loses its address all the same", () => {
  const odd = { table: 'odd "people"', column: "e mail", id: "the id" };
  assert.equal(rewriteSql(odd, "o'neil@example.com"),
    `UPDATE "odd ""people""" SET "e mail" = ('user-' || "the id" || '@preprod.invalid') WHERE "e mail" IS NOT NULL AND trim("e mail") <> '' AND lower(trim("e mail")) <> 'o''neil@example.com' AND "e mail" IS NOT ('user-' || "the id" || '@preprod.invalid')`);
  assert.doesNotMatch(proofSql(odd), /example\.com/);
  assert.doesNotMatch(placeholderFormSql(odd), /example\.com|the id/);
  assert.equal(provesPlaceholders([], OWNER), true, "no value left but placeholders");
  assert.equal(provesPlaceholders([{ v: OWNER }], OWNER), true);
  assert.equal(provesPlaceholders([{ v: OWNER }, { v: "ada@example.com" }], OWNER), false);
  assert.equal(provesPlaceholders([{ v: 7 }], OWNER), false);

  // Real SQL again: a text id, a NULL id, and the two statements run twice.
  const sc = sqliteWrangler({ dump: "" });
  sc.twin.exec(`CREATE TABLE "odd ""people""" ("the id" TEXT, "e mail" TEXT); INSERT INTO "odd ""people""" VALUES ('k1', 'ada@example.com'), (NULL, 'carol@example.com'), ('k3', 'o''neil@example.com'), ('k4', '   ')`);
  for (let i = 0; i < 2; i++) sc.twin.exec(rewriteSql(odd, "o'neil@example.com"));
  assert.deepEqual(rows(sc.twin, `SELECT "the id" AS id, "e mail" AS v FROM "odd ""people"""`), [{ id: "k1", v: "user-k1@preprod.invalid" }, { id: null, v: null }, { id: "k3", v: "o'neil@example.com" }, { id: "k4", v: "   " }]);
  assert.equal(provesPlaceholders(rows(sc.twin, proofSql(odd)), "o'neil@example.com"), true);
  assert.equal(provesPlaceholders(rows(sc.twin, placeholderFormSql(odd)), "o'neil@example.com"), true);
});

test("the declaration is read strictly: a misspelt key, a second mention or a placeholder built from an address is a problem, not a guess", () => {
  const read = (value) => readContactColumns(cloneWith({ [CONTACTS_FILE]: typeof value === "string" ? value : JSON.stringify(value) }));
  assert.deepEqual(readContactColumns(cloneWith({})), { value: null });
  assert.deepEqual(read('// an app with no address\n{ "demo": [] }'), { value: { demo: [] } });
  assert.deepEqual(read({ demo: [USERS] }).value.demo, [USERS]);
  assert.match(read("{").problem, /^preprod\/contact-columns\.json: /);
  assert.match(read([USERS]).problem, /must map each live database name to a list/);
  assert.match(read({ demo: USERS }).problem, /must map each live database name to a list/);
  assert.match(read({ demo: [{ table: "users", column: "email" }] }).problem, /entry 1 of "demo" must name "table", "column" and "id"/);
  assert.match(read({ demo: [{ ...USERS, table: "users\nx" }] }).problem, /must name "table", "column" and "id"/);
  assert.match(read({ demo: [{ ...USERS, where: "id > 1" }] }).problem, /has "where"; an entry holds "table", "column" and "id" and nothing else/);
  assert.match(read({ demo: [USERS, { ...USERS, table: "USERS" }] }).problem, /entry 2 of "demo" names USERS\.email a second time/);
  assert.match(read({ demo: [{ table: "users", column: "email", id: "EMAIL" }] }).problem, /builds the placeholder from "EMAIL", which is itself a contact column of "users"/);
  assert.match(read({ demo: [USERS, { table: "users", column: "backup_email", id: "email" }] }).problem, /builds the placeholder from "email", which is itself a contact column/);
});

test("a free-text entry names its column and says why, or the file is refused", () => {
  const read = (...entries) => readContactColumns(cloneWith({ [CONTACTS_FILE]: JSON.stringify({ demo: entries }) }));
  const body = { table: "notes", column: "body" };
  const listed = read(USERS, { ...body, freeText: "what people typed" });
  assert.equal(listed.problem, undefined);
  assert.deepEqual(entriesFor(listed, "demo"), [USERS], "a free-text column is not replaced whole");
  assert.deepEqual(freeTextFor(listed, "demo"), [{ ...body, freeText: "what people typed" }]);
  for (const reason of ["", "   ", true, null, 7, ["why"], "two\nlines"]) {
    assert.match(read({ ...body, freeText: reason }).problem, /entry 1 of "demo" gives no reason: "freeText" must say in words, on one line, why notes\.body may hold addresses$/, JSON.stringify(reason));
  }
  assert.match(read({ column: "body", freeText: "why" }).problem, /entry 1 of "demo" must name "table" and "column", each a non-empty name, beside its "freeText"/);
  assert.match(read({ ...body, id: "id", freeText: "why" }).problem, /has both "id" and "freeText": a column is either replaced whole by placeholders \("id"\) or redacted as free text \("freeText"\)/);
  assert.match(read({ ...body, freeText: "why", skip: true }).problem, /has "skip"; a free-text entry holds "table", "column" and "freeText" and nothing else/);
  assert.match(read({ ...body, freetext: "why" }).problem, /must name "table", "column" and "id", each a non-empty name \(or, for a column of free text, "table", "column" and "freeText": the reason it may hold addresses\)/, "a misspelt key is not read as either kind");
  assert.match(read(USERS, { table: "USERS", column: "Email", freeText: "why" }).problem, /entry 2 of "demo" names USERS\.Email a second time/, "one column cannot be both");
  assert.match(read({ table: "users", column: "nickname", freeText: "why" }, { table: "users", column: "email", id: "nickname" }).problem, /builds the placeholder from "nickname", which is itself a free-text column of "users"/, "a placeholder built from free text would carry what it holds");
});

// --- a column that holds an at sign and no address -----------------------------------------
//
// The case is quiz-app's, by its shape: a ledger of calls whose `endpoint` labels the model
// endpoint a call went to, `<model>@https://host/path`, NULL for rows older than the column,
// and a table keyed by the same label. Hosts and model names are made up.

const ENDPOINT_WHY = "a model's name joined by an at sign to the URL its calls go to";
const SHAPE = "*@https://*/v1/messages";
const CALLS = { table: "evaluation_calls", column: "endpoint", notAddress: ENDPOINT_WHY, pattern: SHAPE };
const ENDPOINTS = { table: "evaluation_endpoints", column: "endpoint", notAddress: ENDPOINT_WHY, pattern: SHAPE };
const SHAPED = declare(USERS, INVITES, CALLS, ENDPOINTS);
const AT_API = "@https://api.example.com/v1/messages";
const AT_REGION = "@https://models.eu-west-x.api.example/provider/v1/messages";
/** What the app writes, with one at sign each: a plain model name, another host, a name with dots, slashes and a colon. */
const LABELS = [`opus-large${AT_API}`, `sonnet-small${AT_REGION}`, `vendor.family/opus-v.one:zero${AT_REGION}`];
const sqlValue = (value) => (Buffer.isBuffer(value) ? `X'${value.toString("hex")}'` : typeof value === "number" ? String(value) : quoted(value));
/** Not a recorded dump: the two tables in the export's form, with `calls` and `endpoints` as their endpoint values. */
const ledger = (calls, endpoints = []) => [
  "CREATE TABLE evaluation_calls (\n  id INTEGER PRIMARY KEY,\n  endpoint TEXT,\n  outcome TEXT\n);",
  ...calls.map((endpoint, i) => `INSERT INTO "evaluation_calls" ("id","endpoint","outcome") VALUES(${i + 1},${sqlValue(endpoint)},'settled');`),
  "CREATE TABLE evaluation_endpoints (\n  endpoint TEXT PRIMARY KEY,\n  failures INTEGER\n);",
  ...endpoints.map((endpoint) => `INSERT INTO "evaluation_endpoints" ("endpoint","failures") VALUES(${sqlValue(endpoint)},NULL);`),
].join("\n");
const callEndpoints = (twin) => rows(twin, "SELECT endpoint FROM evaluation_calls ORDER BY id").map((x) => x.endpoint);
const VERIFIED = (label) => new RegExp(`^  (after the migration, )?contact columns: ${label}: declared shape verified: yes$`, "m");
const UNSTORED = (label) => new RegExp(`^  (after the migration, )?contact columns: ${label}: declared as not an address, and no table of the copy stores such a column: nothing to verify$`, "m");
const shapeNo = (label) => new RegExp(`contact columns: ${label}: declared shape verified: no: preprod/contact-columns\\.json declares (it|each) as "notAddress", and in "demo-preprod" a value there breaks the declared shape: text that matches the pattern in full, with exactly as many at signs as the pattern spells, the pattern's scheme directly after the last one, and before that one no at sign with a dot anywhere after it\\. If the column holds addresses, declare it as a contact column or as free text instead; if its values have another shape, correct the pattern; "demo-preprod" was emptied again, so it holds no uncleared copy of prod$`);

/** The run failed for the declared columns `label` (a pattern), kept nothing, and printed no value, no SQL and no figure. */
function assertShapeBroken(sc, r, label, what) {
  assert.equal(r.code, 1, `${what}: ${r.out}`);
  assert.match(r.out, shapeNo(label), what);
  assert.doesNotMatch(r.out, /declared shape verified: yes|seeded "demo-preprod"/, what);
  assert.deepEqual(rows(sc.twin, APP_TABLES), [], `${what}: the copy is not kept`);
  assertSaysNoValue(r.out);
  assert.doesNotMatch(r.out, /\d/, `${what}: no figure`);
}

test("a column of model endpoints stops the copy until it is declared, and declared as not an address it is kept exactly as copied", async () => {
  const calls = [LABELS[0], null, LABELS[1], LABELS[0], null, LABELS[2]];
  const dump = withTables(ledger(calls, LABELS));

  // What happened to quiz-app: neither existing declaration is true of these columns, and without one the scan stops the copy.
  const undeclared = scene({ dump });
  assertStray(undeclared, await seed(undeclared), "evaluation_calls\\.endpoint, evaluation_endpoints\\.endpoint", "no entry for either column");

  const sc = scene({ dump, declared: SHAPED });
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(callEndpoints(sc.twin), calls, "the ledger's labels and its NULLs are the copy's");
  assert.deepEqual(rows(sc.twin, "SELECT endpoint FROM evaluation_endpoints ORDER BY endpoint").map((x) => x.endpoint), [...LABELS].sort(), "and so is the primary key the app groups on");
  assert.match(r.out, SCANNED);
  assert.match(r.out, VERIFIED("evaluation_calls\\.endpoint"));
  assert.match(r.out, VERIFIED("evaluation_endpoints\\.endpoint"));
  assert.deepEqual(emails(sc.twin)[2], "user-2@preprod.invalid", "the contact columns are replaced as ever");
  assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql", "contacts.sql", "scan.sql"], "nothing is written to the declared columns: the one new work is in the scan");
  assertSaysNoValue(r.out);
  assert.doesNotMatch(r.out.replace(/^seeded [^\n]*\n/m, ""), /\d/, "the proof line holds no figure");

  // Both tables empty, as the second was at quiz-app's first copy: there is nothing to contradict the shape.
  const empty = scene({ dump: withTables(ledger([])), declared: SHAPED });
  const none = await seed(empty);
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, VERIFIED("evaluation_endpoints\\.endpoint"));
});

test("a real address in a column declared as not an address stops the copy, wherever in the value it stands", async () => {
  const addresses = {
    "an address as the whole value": "ada@example.com",
    "in upper case": "ADA@EXAMPLE.COM",
    "with spaces around it": " ada@example.com ",
    "in another script": "用户@例子.中国",
    "the owner's own, which is no model endpoint either": OWNER,
    "a placeholder": "user-b@preprod.invalid",
    "with a path behind the host": "ada@example.com/v/messages",
    "with text behind it": "ada@example.com wrote /v1/messages",
    "where the model's name stands": `ada@example.com${AT_API}`,
    "in a sentence before the label": `ask ada@example.com, not opus${AT_API}`,
    "inside the URL, as its user": "opus@https://ada@example.com/v1/messages",
    "behind the URL": `opus${AT_API}?for=ada@example.com/v1/messages`,
    "on a line of its own behind the URL": `opus${AT_API}\nada@example.com /v1/messages`,
  };
  for (const [what, value] of Object.entries(addresses)) {
    const inLedger = scene({ dump: withTables(ledger([LABELS[0], null, value], LABELS)), declared: SHAPED });
    assertShapeBroken(inLedger, await seed(inLedger), "evaluation_calls\\.endpoint", what);
    const inKey = scene({ dump: withTables(ledger([LABELS[0]], [LABELS[0], value])), declared: SHAPED });
    assertShapeBroken(inKey, await seed(inKey), "evaluation_endpoints\\.endpoint", `${what}, in the primary key`);
  }
  const both = scene({ dump: withTables(ledger(["ada@example.com"], ["carol@example.com"])), declared: SHAPED });
  assertShapeBroken(both, await seed(both), "evaluation_calls\\.endpoint, evaluation_endpoints\\.endpoint", "both columns are named at once");
});

test("a model's name may hold an at sign only where the pattern spells it, and never what may be a mailbox", async () => {
  const NAMED = { ...CALLS, pattern: "*@*@https://*" };
  const run = async (value, entry) => {
    const sc = scene({ dump: withTables(ledger([value, null])), declared: declare(USERS, INVITES, entry) });
    return { sc, r: await seed(sc) };
  };
  const named = `name@20240620${AT_API}`;
  const kept = await run(named, NAMED);
  assert.equal(kept.r.code, 0, kept.r.out);
  assert.deepEqual(callEndpoints(kept.sc.twin), [named, null], "kept exactly as copied");
  assert.match(kept.r.out, VERIFIED("evaluation_calls\\.endpoint"));
  assertSaysNoValue(kept.r.out);

  const unspelt = await run(named, CALLS);
  assertShapeBroken(unspelt.sc, unspelt.r, "evaluation_calls\\.endpoint", "a name's at sign the pattern does not spell");
  const single = await run(LABELS[0], NAMED);
  assertShapeBroken(single.sc, single.r, "evaluation_calls\\.endpoint", "one at sign where the pattern spells two");
  for (const value of ["a@b.c@https://x", "a@b.co@https://x", `ada@example.com${AT_API}`, `${OWNER}${AT_API}`]) {
    for (const entry of [{ ...CALLS, pattern: "*@https://*" }, NAMED]) {
      const { sc, r } = await run(value, entry);
      assertShapeBroken(sc, r, "evaluation_calls\\.endpoint", `${value} under ${entry.pattern}`);
    }
  }
});

test("a value that does not match the declared pattern stops the copy, address or not", async () => {
  const others = {
    "a label with no at sign": "fake:opus-large",
    "an empty string, which is a value": "",
    "another scheme": "opus@http://api.example.com/v1/messages",
    "the scheme in upper case": "opus@HTTPS://api.example.com/v1/messages",
    "another end than the pattern's": "opus@https://api.example.com/v1/complete",
    "text behind the pattern's end": `opus${AT_API} (retired)`,
    "the URL alone": "https://api.example.com/v1/messages",
    "a number": 42,
    "the right bytes stored as a BLOB": Buffer.from(LABELS[0]),
  };
  for (const [what, value] of Object.entries(others)) {
    const sc = scene({ dump: withTables(ledger([LABELS[0], value, null])), declared: SHAPED });
    assertShapeBroken(sc, await seed(sc), "evaluation_calls\\.endpoint", what);
  }
});

test("a declaration as not an address covers its own column and no other: the rest are scanned as before", async () => {
  const beside = scene({ dump: withTables(ledger([LABELS[0]])).replace(`,'${LABELS[0]}','settled')`, `,'${LABELS[0]}','told ada@example.com')`), declared: SHAPED });
  assertStray(beside, await seed(beside), "evaluation_calls\\.outcome", "an address in the column beside it");

  // The same label in a column nobody declared is a finding, as it was.
  const elsewhere = scene({ dump: withTables(`${ledger([LABELS[0]])}\n${notes(LABELS[0])}`), declared: SHAPED });
  assertStray(elsewhere, await seed(elsewhere), "notes\\.body", "the label in another table");

  const forgotten = scene({ dump: withTables(ledger([LABELS[0]], [LABELS[0]])), declared: declare(USERS, CALLS) });
  const r = await seed(forgotten);
  assert.equal(r.code, 1);
  assert.match(r.out, stray("evaluation_endpoints\\.endpoint, invites\\.sent_to"), "one of two declared, and a contact column forgotten: both are named");

  // A generated column can be declared: nothing is written to it, and its values are held to the shape like any other's.
  const joined = (host) => typed({ n: "41", b: "X'00FF'", a: "'plain'", who: "'nobody'", host: `'${host}'` });
  const JOINED = { table: "halves", column: "joined", notAddress: "two columns joined around an at sign", pattern: "*@https://*" };
  const computed = scene({ dump: joined("https://api.example.com/v1/messages"), declared: declare(USERS, INVITES, JOINED) });
  const kept = await seed(computed);
  assert.equal(kept.code, 0, kept.out);
  assert.match(kept.out, VERIFIED("halves\\.joined"));
  const computedAddress = scene({ dump: joined("example.com"), declared: declare(USERS, INVITES, JOINED) });
  assertShapeBroken(computedAddress, await seed(computedAddress), "halves\\.joined", "a generated column that joins an address");

  // A view stores nothing, so an entry that names a view's column names no column of the copy.
  const view = scene({ dump: joined("nowhere"), declared: declare(USERS, INVITES, { ...JOINED, table: "people", column: "shown" }) });
  const unseen = await seed(view);
  assert.equal(unseen.code, 0, unseen.out);
  assert.match(unseen.out, UNSTORED("people\\.shown"));

  // For a table with no such column the scan's statement is the one it always was.
  const users = scanParts([{ table: "users", columns: ["name", "created_at"] }]);
  assert.equal(scanFileSql(users, OWNER, [], (table) => (table === "evaluation_calls" ? CALLS : null)), scanFileSql(users, OWNER));
});

test("a migration cannot write an address into a column declared as not an address, and may add such a column or drop one", async () => {
  const dump = withTables(ledger([LABELS[0], null], LABELS));
  const writes = scene({ dump, declared: SHAPED, extraFiles: { "migrations/0003_fill.sql": "UPDATE evaluation_calls SET endpoint = 'friend' || id || '@example.com' WHERE endpoint IS NULL;\n" } });
  const r = await migrate(writes);
  assert.equal(r.code, 1);
  assert.match(r.out, VERIFIED("evaluation_calls\\.endpoint"), "the seed's own check held: the copy was as declared before the migration");
  assert.match(r.out, /contact columns: evaluation_calls\.endpoint: declared shape verified: no: .*; "demo-preprod" was emptied again/);
  assert.doesNotMatch(r.out, /after the migration, contact columns: evaluation_calls/);
  assert.deepEqual(rows(writes.twin, APP_TABLES), []);
  assertSaysNoValue(r.out);

  const fine = scene({ dump, declared: SHAPED, extraFiles: { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY);\n" } });
  const passed = await migrate(fine);
  assert.equal(passed.code, 0, passed.out);
  assert.equal(passed.out.match(/evaluation_calls\.endpoint: declared shape verified: yes/g).length, 2, "once for the seed and once after the migration");
  assert.match(passed.out, /^  after the migration, contact columns: evaluation_endpoints\.endpoint: declared shape verified: yes$/m);

  // A pull request adds the column and declares it in the same change: prod does not have it yet.
  const ROUTE = { table: "trackers", column: "route", notAddress: ENDPOINT_WHY, pattern: "*@https://*" };
  const adds = { "migrations/0003_route.sql": `ALTER TABLE trackers ADD COLUMN route TEXT;\nUPDATE trackers SET route = 'opus${AT_API}' WHERE id > 1;\n` };
  const added = scene({ declared: declare(USERS, INVITES, ROUTE), extraFiles: adds });
  const later = await migrate(added);
  assert.equal(later.code, 0, later.out);
  assert.match(later.out, /^  contact columns: trackers\.route: declared as not an address, and no table of the copy stores such a column: nothing to verify$/m);
  assert.match(later.out, /^  after the migration, contact columns: trackers\.route: declared shape verified: yes$/m);
  assert.deepEqual(rows(added.twin, "SELECT route FROM trackers ORDER BY id").map((x) => x.route), [null, `opus${AT_API}`, `opus${AT_API}`]);

  // When the migration that was to add it fails, that is the failure reported, and the copy, which was clean, is kept to be looked at.
  const fails = scene({ declared: declare(USERS, INVITES, ROUTE), extraFiles: { "migrations/0003_route.sql": "ALTER TABLE trackers ADD COLUMN route TEXT;\nINSERT INTO no_such_table VALUES (1);\n" } });
  const failed = await migrate(fails);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /wrangler d1 migrations apply on "demo-preprod" failed/);
  assert.doesNotMatch(failed.out, /was emptied again/);
  assert.equal(emails(fails.twin)[2], "user-2@preprod.invalid");

  const badly = scene({ declared: declare(USERS, INVITES, ROUTE), extraFiles: { "migrations/0003_route.sql": "ALTER TABLE trackers ADD COLUMN route TEXT;\nUPDATE trackers SET route = (SELECT email FROM users WHERE users.id = trackers.user_id);\n" } });
  const refused = await migrate(badly);
  assert.equal(refused.code, 1, "placeholders and the owner's address are not model endpoints");
  assert.match(refused.out, /contact columns: trackers\.route: declared shape verified: no/);
  assert.deepEqual(rows(badly.twin, APP_TABLES), []);

  // The entry stays while live has the column: the pull request that drops it passes.
  const drops = scene({ dump, declared: SHAPED, extraFiles: { "migrations/0003_drop.sql": "DROP TABLE evaluation_endpoints;\n" } });
  const dropped = await migrate(drops);
  assert.equal(dropped.code, 0, dropped.out);
  assert.match(dropped.out, /^  after the migration, contact columns: evaluation_endpoints\.endpoint: declared as not an address, and no table of the copy stores such a column: nothing to verify$/m);
  assert.match(dropped.out, /^  after the migration, contact columns: evaluation_calls\.endpoint: declared shape verified: yes$/m);
});

test("a column declared as not an address that no table stores fails nothing, and a misspelt entry leaves the real column to the scan", async () => {
  const more = { "migrations/0003_more.sql": "CREATE TABLE more (id INTEGER PRIMARY KEY);\n" };
  const nowhere = declare(USERS, INVITES, { ...CALLS, table: "no_such_table" });
  for (const [command, extraFiles, lines] of [[seed, {}, 1], [seed, more, 1], [migrate, more, 2]]) {
    const sc = scene({ declared: nowhere, extraFiles });
    const r = await command(sc);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, UNSTORED("no_such_table\\.endpoint"));
    assert.equal(r.out.match(/no_such_table/g).length, lines, "one line for each scan");
    assert.match(r.out, SCANNED);
    assert.doesNotMatch(r.out, /declared shape verified/);
    assert.equal(emails(sc.twin)[2], "user-2@preprod.invalid", "the copy is kept");
    assertSaysNoValue(r.out);
  }

  const typo = declare(USERS, INVITES, { ...CALLS, column: "endpiont" });
  for (const command of [seed, migrate]) {
    const sc = scene({ dump: withTables(ledger([LABELS[0]])), declared: typo, extraFiles: more });
    assertStray(sc, await command(sc), "evaluation_calls\\.endpoint", "the real column, which no entry names");
  }
});

test("a declaration as not an address needs no owner's address, and with a contact column lagging its check waits for the migration too", async () => {
  const dump = withTables(ledger([LABELS[0], null]), NO_ADDRESS);
  const sc = scene({ dump, declared: declare(CALLS, ENDPOINTS) });
  const r = await seed(sc, { owner: null });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, VERIFIED("evaluation_calls\\.endpoint"));
  assert.doesNotMatch(sc.files.at(-1).sql, /example\.com'/, "no address is named in the scan's file: none reached the run");

  const renamed = scene({ dump: withTables(ledger([LABELS[0]])), declared: declare({ table: "users", column: "contact", id: "id" }, INVITES, CALLS, ENDPOINTS), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } });
  const waited = await migrate(renamed);
  assert.equal(waited.code, 0, waited.out);
  assert.equal(waited.out.match(/evaluation_calls\.endpoint: declared shape verified: yes/g).length, 1, "the one check is the one after the migration");
  assert.match(waited.out, /^  after the migration, contact columns: evaluation_calls\.endpoint: declared shape verified: yes$/m);
});

test("what passes in a column declared as not an address, value by value, in SQLite", () => {
  const OK = "0";
  const BROKEN = "1";
  const cases = [
    ["model@https://host.example/path", OK], ["@https://host.example/path", OK], [null, OK],
    ["模型@https://例子.中国/路径", OK, "an international host in the URL"],
    ["MODEL@https://HOST.EXAMPLE/PATH", OK, "the case of letters counts only where the pattern spells them"],
    ["model@https://host.example/path and more", OK, "text behind the URL holds no at sign: the pattern decides, and this one ends in *"],
    ["user@host.tld", BROKEN], ["USER@HOST.TLD", BROKEN], ["  user@host.tld\n", BROKEN], ["user@localhost", BROKEN, "no dot, and no scheme either"],
    ["用户@例子.中国", BROKEN], ["user@host.tld/path", BROKEN], ["user@host.tld and more", BROKEN], ["user@host.tld, see https://host.example/", BROKEN],
    ["owner@example.com", BROKEN, "the owner's address is not a model endpoint"], ["user-7@preprod.invalid", BROKEN],
    ["ask ada@example.com, then model@https://host.example/path", BROKEN],
    ["model@https://someone@host.tld/path", BROKEN, "nothing behind the scheme may hold an at sign: the last one is not followed by the scheme"],
    ["model@https://host.example/path?to=ada@example.com", BROKEN], ["model@https://host.example/@handle", BROKEN], ["model@https://host.example/path\nada@example.com", BROKEN],
    ["MODEL@HTTPS://HOST.EXAMPLE/PATH", BROKEN, "the scheme is compared as the pattern spells it"], ["model@http://host.example/path", BROKEN], ["model@https:/host.example/path", BROKEN],
    ["model@ https://host.example/path", BROKEN], ["model@https://host.example/a@https://x", BROKEN, "the scheme twice"],
    ["provider:model", BROKEN, "no at sign"], ["https://host.example/path", BROKEN], ["", BROKEN, "an empty string is a value"], ["@", BROKEN], ["@@@", BROKEN],
    [42, BROKEN], [4.5, BROKEN], [Buffer.from("model@https://host.example/path"), BROKEN, "a BLOB is not text"],
  ];
  const db = sqliteWrangler({ dump: "" }).twin;
  db.exec("CREATE TABLE t (v)");
  const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
  const [read] = SCAN_READ_SQL.split("; ");
  const answer = (value, pattern, owner) => {
    db.exec("DELETE FROM t");
    insert.run(value);
    db.exec(scanFileSql(scanParts([{ table: "t", columns: ["v"] }]), owner, [], () => ({ table: "t", column: "v", notAddress: ENDPOINT_WHY, pattern })));
    return rows(db, read)[0].flags;
  };
  for (const [value, expected, why = ""] of cases) assert.equal(answer(value, "*@https://*", OWNER), expected, `${JSON.stringify(String(value))} ${why}`);

  // Values with an at sign before the last one: [value, under a pattern that spells one at sign, under one that spells two].
  const twoSigns = [
    ["model@https://host.example/path", OK, BROKEN, "a value holds as many at signs as its pattern spells, no fewer"],
    ["name@20240620@https://host.example/path", BROKEN, OK, "and no more"], ["name-3.5@v2@https://host.example/path", BROKEN, OK, "a dot before the name's at sign is no host's"],
    ["a@b.c@https://x", BROKEN, BROKEN], ["a@b.co@https://x", BROKEN, BROKEN], ["ada@example.com@https://host.example/path", BROKEN, BROKEN],
    ["name@1.50@https://host.example/path", BROKEN, BROKEN], ["name@v2, or so.@https://x", BROKEN, BROKEN, "a dot anywhere after the at sign"], ["logo@2x.png@https://x", BROKEN, BROKEN],
    ["用户@例子.中国@https://x", BROKEN, BROKEN], ["owner@example.com@https://x", BROKEN, BROKEN, "the owner's address is no exception"], ["user-7@preprod.invalid@https://x", BROKEN, BROKEN, "nor is a placeholder"],
    ["model@https://host.example/a@https://x", BROKEN, BROKEN], ["model@https://host.example/a@b", BROKEN, BROKEN, "the scheme must follow the last at sign"],
    ["a@b@c@https://x", BROKEN, BROKEN, "three at signs"], ["用户@二@https://例子.中国", BROKEN, OK, "characters are counted, not bytes"],
  ];
  for (const [value, one, two, why = ""] of twoSigns) {
    for (const owner of [OWNER, null]) {
      assert.equal(answer(value, "*@https://*", owner), one, `${value} under one at sign ${why}`);
      assert.equal(answer(value, "*@*@https://*", owner), two, `${value} under two at signs ${why}`);
    }
  }
  assert.equal(answer("a@b@c@https://x", "*@*@*@https://*", OWNER), OK, "a pattern may spell more");

  // The pattern is compared with the whole value.
  const exact = "opus-*@https://api.example.com/v1/messages";
  assert.equal(answer("opus-large@https://api.example.com/v1/messages", exact, OWNER), OK);
  assert.equal(answer("sonnet@https://api.example.com/v1/messages", exact, OWNER), BROKEN);
  assert.equal(answer("opus-large@https://api.example.com/v1/messages/extra", exact, OWNER), BROKEN);
  assert.equal(answer("see opus-large@https://api.example.com/v1/messages", exact, OWNER), BROKEN);
  assert.equal(answer("opus-l@https://api.example.com/v1/messages", "opus-?@https://*", OWNER), OK, "? is one character");
  assert.equal(answer("opus-large@https://api.example.com/v1/messages", "opus-?@https://*", OWNER), BROKEN);
  // In a pattern, a character that GLOB would not take for itself is refused before it gets here; the rest are literal.
  assert.equal(answer("a_b%c@wss://x", "a_b%c@wss://*", OWNER), OK, "_ and % stand for themselves, and any scheme the pattern spells is the one required");
  assert.equal(answer("axb%c@wss://x", "a_b%c@wss://*", OWNER), BROKEN);

  // An empty table and one of NULLs alone are as declared.
  db.exec("DELETE FROM t");
  db.exec(scanFileSql(scanParts([{ table: "t", columns: ["v"] }]), OWNER, [], () => CALLS));
  assert.equal(rows(db, read)[0].flags, OK);
});

test("the pattern of a not-an-address entry must itself require the scheme after the at sign, and a loose one is refused by every command", async () => {
  const read = (...entries) => readContactColumns(cloneWith({ [CONTACTS_FILE]: JSON.stringify({ demo: entries }) }));
  const withPattern = (pattern) => read({ ...CALLS, pattern }).problem;
  const listed = read(USERS, CALLS, { table: "notes", column: "body", freeText: "what people typed" });
  assert.equal(listed.problem, undefined);
  assert.deepEqual(notAddressFor(listed, "demo"), [CALLS]);
  assert.deepEqual(entriesFor(listed, "demo"), [USERS], "it is not replaced");
  assert.deepEqual(freeTextFor(listed, "demo").map((e) => e.column), ["body"], "and not redacted");
  for (const taken of ["*@https://*", "@https://*", "*@https://", "opus-?@https://*/v1/messages", "*@wss://*", "*@Git+SSH://*", "*]@https://*", "*@*@https://*", "name@*@https://*/v1/messages", "*@http?://*@https://*"]) assert.equal(withPattern(taken), undefined, taken);

  const NO_FEATURE = /^preprod\/contact-columns\.json: entry 1 of "demo": the "pattern" of evaluation_calls\.endpoint does not itself require what makes a value no address: its last "@" must have a URL scheme and ":\/\/" spelt out directly after it/;
  const refused = {
    "*": /the "pattern" of evaluation_calls\.endpoint names no character of a value, so it matches any text/,
    "**": /names no character of a value, so it matches any text/,
    "?*": /names no character of a value, so it matches any text/,
    "*@*": NO_FEATURE,
    "*@*.*": NO_FEATURE,
    "*@*://*": NO_FEATURE,
    "*@http?://*": NO_FEATURE,
    "*@https:/*": NO_FEATURE,
    "*@ https://*": NO_FEATURE,
    "*@example.com://*": NO_FEATURE,
    "*@9p://*": NO_FEATURE,
    "*https://*": NO_FEATURE,
    "*@*@*": NO_FEATURE,
    "*@https://*@*": NO_FEATURE,
    "opus": NO_FEATURE,
    "[@https://]*": /holds "\[": of GLOB a pattern here takes "\*", "\?" and characters that stand for themselves, and no character class/,
    "*[a-z]@https://*": /holds "\["/,
    [`*@https://${"x".repeat(PATTERN_BYTES)}`]: /is longer than 50 bytes, and D1 refuses a longer GLOB pattern/,
    "*@https://\n*": /must be a GLOB pattern, a line of text that is not empty/,
    "": /must be a GLOB pattern, a line of text that is not empty/,
  };
  for (const [pattern, message] of Object.entries(refused)) assert.match(withPattern(pattern), message, JSON.stringify(pattern));
  for (const notText of [null, 7, true, ["*@https://*"], { glob: "*@https://*" }]) assert.match(withPattern(notText), /must be a GLOB pattern, a line of text that is not empty/, JSON.stringify(notText));
  assert.equal(withPattern(`*@https://${"x".repeat(PATTERN_BYTES - 10)}`), undefined, "fifty bytes are taken");

  const { pattern: _p, ...noPattern } = CALLS;
  assert.match(read(noPattern).problem, /entry 1 of "demo" has no "pattern": a "notAddress" entry says what shape every value of evaluation_calls\.endpoint has/);
  for (const reason of ["", "   ", true, null, 7, ["why"], "two\nlines"]) {
    assert.match(read({ ...CALLS, notAddress: reason }).problem, /entry 1 of "demo" gives no reason: "notAddress" must say in words, on one line, why the values of evaluation_calls\.endpoint hold an "@" and are not addresses$/, JSON.stringify(reason));
  }
  assert.match(read({ column: "endpoint", notAddress: "why", pattern: SHAPE }).problem, /must name "table" and "column", each a non-empty name, beside its "notAddress"/);
  assert.match(read({ ...CALLS, skip: true }).problem, /has "skip"; a not-an-address entry holds "table", "column", "notAddress" and "pattern" and nothing else/);
  assert.match(read({ table: "evaluation_calls", column: "endpoint", pattern: SHAPE }).problem, /must name "table", "column" and "id".*or, for a column whose values hold an "@" and are not addresses, "table", "column", "notAddress" \(the reason\) and "pattern"/, "a pattern alone declares nothing");
  assert.match(read({ ...USERS, pattern: SHAPE }).problem, /has "pattern"; an entry holds "table", "column" and "id" and nothing else/);

  // A column cannot carry two declarations: not in one entry, not in two.
  assert.match(read({ ...CALLS, id: "id" }).problem, /has both "notAddress" and "id": a column carries one declaration/);
  assert.match(read({ ...CALLS, freeText: "why" }).problem, /has both "notAddress" and "freeText": a column carries one declaration/);
  assert.match(read(CALLS, { table: "Evaluation_Calls", column: "ENDPOINT", id: "id" }).problem, /entry 2 of "demo" names Evaluation_Calls\.ENDPOINT a second time/);
  assert.match(read({ table: "evaluation_calls", column: "endpoint", freeText: "why" }, CALLS).problem, /entry 2 of "demo" names evaluation_calls\.endpoint a second time/);
  assert.match(read(CALLS, CALLS).problem, /names evaluation_calls\.endpoint a second time/);
  assert.match(read(ENDPOINTS, { table: "evaluation_endpoints", column: "owner", id: "endpoint" }).problem, /builds the placeholder from "endpoint", which is itself a not-an-address column of "evaluation_endpoints"; name the row's primary key/);

  // Through the commands: a loose pattern stops check-env, and seed and migrate before anything is copied.
  for (const pattern of ["*", "*@*", "[@https://]*"]) {
    const loose = declare(USERS, INVITES, { ...CALLS, pattern });
    const checked = await checkEnv(loose);
    assert.equal(checked.code, 1, pattern);
    assert.match(checked.out, /✗ preprod\/contact-columns\.json: entry 3 of "demo": the "pattern" of evaluation_calls\.endpoint /);
    for (const command of [seed, migrate]) {
      const sc = scene({ dump: withTables(ledger([LABELS[0]])), declared: loose });
      const r = await command(sc);
      assert.equal(r.code, 1, pattern);
      assert.match(r.out, /entry 3 of "demo": the "pattern" of evaluation_calls\.endpoint /);
      assert.deepEqual(sc.ran, [], "wrangler did not run");
    }
  }
});

test("wrangler's words are shown with the owner's address masked, in any case", () => {
  const ctx = { env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN }, contacts: { owner: "o.w+ner@example.com" } };
  assert.equal(masked(ctx, `near O.W+NER@Example.com and o.w+ner@example.com with ${DEPLOY_TOKEN}`), "near *** and *** with ***");
  assert.equal(masked({ env: {} }, "owner@example.com"), "owner@example.com", "a run with no declared column has nothing to mask");
});

// --- check-env -------------------------------------------------------------------------

async function checkEnv(files, { argv = [] } = {}) {
  const proc = preprodRun(preprodWorld().local);
  const out = [];
  const code = await main(["check-env", "--domain", "example.com", "--clone", cloneWith({ "wrangler.jsonc": T2, ...files }), "--wrangler", "wrangler.jsonc", ...argv], {
    fetch: async () => { throw new Error("check-env makes no request"); }, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {} });
  return { code, out: out.join("\n"), proc };
}

test("check-env refuses a repo with a database and no declaration for it, from the files alone", async () => {
  const none = await checkEnv({});
  assert.equal(none.code, 1);
  assert.match(none.out, /✓ wrangler\.jsonc: demo-frontend-preprod shares nothing with demo-frontend/);
  assert.match(none.out, /✗ preprod\/contact-columns\.json does not exist, and this repo has a database that a seed copies from live \("demo"\)/);
  assert.match(none.out, /the configs pass, but the contact columns are NOT declared — refusing/);
  assert.equal((await checkEnv({}, { argv: ["--files-only"] })).code, 1, "with --files-only too: it is a file");
  assert.equal((await checkEnv(noContactColumns("another-database"))).code, 1);
  assert.equal((await checkEnv({ [CONTACTS_FILE]: '{ "demo": [{ "table": "users" }] }' })).code, 1);

  const empty = await checkEnv(noContactColumns("demo"));
  assert.equal(empty.code, 0, empty.out);
  assert.match(empty.out, /✓ preprod\/contact-columns\.json: "demo" declares no contact column, so its copy in pre-prod stays as copied/);

  const declared = await checkEnv(declare(USERS, INVITES));
  assert.equal(declared.code, 0, declared.out);
  assert.match(declared.out, /✓ preprod\/contact-columns\.json: in the pre-prod copy of "demo", other people's addresses in users\.email, invites\.sent_to are replaced by placeholders/);
  assert.deepEqual(declared.proc.calls.filter((c) => c.cmd === "gh"), [], "without --repo no GitHub setting is read");

  const freeText = await checkEnv(declare(USERS, NOTES_BODY));
  assert.equal(freeText.code, 0, freeText.out);
  assert.match(freeText.out, /✓ preprod\/contact-columns\.json: in the pre-prod copy of "demo", other people's addresses in users\.email are replaced by placeholders; a seed fails if another column holds one/);
  assert.match(freeText.out, /✓ preprod\/contact-columns\.json: in the pre-prod copy of "demo", other people's addresses inside the free text of notes\.body are redacted: what people typed into a note, which may quote an address/, "a reviewer reads the reason beside the column it is for");
  const shaped = await checkEnv(declare(USERS, CALLS));
  assert.equal(shaped.code, 0, shaped.out);
  assert.match(shaped.out, /✓ preprod\/contact-columns\.json: in the pre-prod copy of "demo", other people's addresses in users\.email are replaced by placeholders; a seed fails if another column holds one/, "the lines of the other kinds are as they were");
  assert.match(shaped.out, /✓ preprod\/contact-columns\.json: in the pre-prod copy of "demo", evaluation_calls\.endpoint stays as copied: its values hold an "@" and are declared not to be addresses\. A seed fails unless every value matches \*@https:\/\/\*\/v1\/messages, holds exactly as many "@" as that pattern \(1\), has "https:\/\/" directly after the last one and, before that one, holds no "@" with a dot anywhere after it: a model's name joined by an at sign to the URL its calls go to$/m, "a reviewer reads the shape and the reason beside the column");
  const onlyShape = await checkEnv(declare(CALLS));
  assert.equal(onlyShape.code, 0, onlyShape.out);
  assert.match(onlyShape.out, /✓ preprod\/contact-columns\.json: "demo" declares no contact column, so its copy in pre-prod stays as copied; a seed fails if a column of it holds an email address/);
  const unreasoned = await checkEnv(declare(USERS, { table: "notes", column: "body", freeText: " " }));
  assert.equal(unreasoned.code, 1);
  assert.match(unreasoned.out, /✗ preprod\/contact-columns\.json: entry 2 of "demo" gives no reason/);

  // A repo that binds no database has nothing a seed copies, and needs no file.
  const bare = parseJsonc(T2);
  delete bare.d1_databases;
  delete bare.env.preprod.d1_databases;
  const noDatabase = await checkEnv({ "wrangler.jsonc": JSON.stringify(bare) });
  assert.equal(noDatabase.code, 0, noDatabase.out);
  assert.doesNotMatch(noDatabase.out, /contact-columns/);
});

// --- bootstrap --env preprod -----------------------------------------------------------

async function bootstrap(files, { configOver = {}, apply = false, secrets = null } = {}) {
  const world = preprodWorld();
  world.local.tracked = ["wrangler.jsonc"];
  world.site.d1 = [{ uuid: LIVE_ID, name: "demo" }, { uuid: TWIN_ID, name: "demo-preprod" }];
  world.site.r2 = [{ name: "demo-docs" }, { name: "demo-docs-preprod" }];
  if (secrets) world.local.github.environments.preprod = { secrets: [...secrets], variables: {}, values: {} };
  const configPath = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
  writeFileSync(configPath, JSON.stringify({ ...config, ...configOver }));
  const http = preprodFetch(world.site);
  const proc = preprodRun(world.local);
  const out = [];
  const code = await main(["bootstrap", "--env", "preprod", "--repo", "owner/demo", "--clone", cloneWith({ "wrangler.jsonc": T2, ...files }), "--config", configPath, ...(apply ? ["--apply"] : [])],
    { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {}, randomBytes: (n) => Buffer.alloc(n, 7), sleep: async () => {} });
  return { code, out: out.join("\n"), world, http, proc };
}

test("bootstrap --env preprod sets PREPROD_OWNER_EMAIL from the config for an app that declares a column, and prints where from, never the value", async () => {
  const plan = await bootstrap(declare(USERS));
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /\+ set secret PREPROD_OWNER_EMAIL in preprod from the config's "allowedEmails" \(its one address\): the one address a seed leaves as it is/);
  assert.doesNotMatch(plan.out, /@example\.com/);
  assert.deepEqual(plan.proc.calls.filter(isWrite.process), [], "a plan writes nothing");

  const applied = await bootstrap(declare(USERS), { apply: true });
  assert.equal(applied.code, 0, applied.out);
  assert.equal(applied.world.local.github.environments.preprod.values.PREPROD_OWNER_EMAIL, "owner@example.com");
  assert.match(applied.out, /\+ set secret PREPROD_OWNER_EMAIL on owner\/demo\/preprod/);
  assert.doesNotMatch(applied.out, /@example\.com/);
  for (const call of applied.proc.calls) assert.doesNotMatch(call.args.join(" "), /@example\.com/, "the value travels on stdin, never as an argument");

  const named = await bootstrap(declare(USERS), { apply: true, configOver: { allowedEmails: ["owner@example.com", "ada@example.com"], ownerEmail: " Ada@Example.com" } });
  assert.equal(named.code, 0, named.out);
  assert.match(named.out, /set secret PREPROD_OWNER_EMAIL in preprod from the config's "ownerEmail"/);
  assert.equal(named.world.local.github.environments.preprod.values.PREPROD_OWNER_EMAIL, "ada@example.com", "trimmed and in lower case, as it is compared");
});

test("bootstrap does not guess the owner among several addresses, and plans no secret for an app that declares no column", async () => {
  const several = await bootstrap(declare(USERS), { apply: true, configOver: { allowedEmails: ["owner@example.com", "ada@example.com"] } });
  assert.equal(several.code, 2);
  assert.match(several.out, /✗ PREPROD_OWNER_EMAIL cannot be set \(preprod\/contact-columns\.json declares columns whose addresses are replaced, so a seed needs the owner's address\): the config's "allowedEmails" holds more than one address and nothing says which is the owner's: add "ownerEmail": "<the owner's address>" to the config file/);
  assert.doesNotMatch(several.out, /@example\.com/);
  assert.deepEqual(several.proc.calls.filter(isWrite.process), [], "and nothing at all is applied while that stands");

  const none = await bootstrap(noContactColumns("demo"), { apply: true });
  assert.equal(none.code, 0, none.out);
  assert.doesNotMatch(none.out, /PREPROD_OWNER_EMAIL/);
  assert.ok(!("PREPROD_OWNER_EMAIL" in none.world.local.github.environments.preprod.values));

  const onlyFreeText = await bootstrap(declare(NOTES_BODY), { apply: true });
  assert.equal(onlyFreeText.code, 0, onlyFreeText.out);
  assert.equal(onlyFreeText.world.local.github.environments.preprod.values.PREPROD_OWNER_EMAIL, "owner@example.com", "a redaction keeps the owner's address, so it needs it too");

  const onlyShape = await bootstrap(declare(CALLS), { apply: true });
  assert.equal(onlyShape.code, 0, onlyShape.out);
  assert.doesNotMatch(onlyShape.out, /PREPROD_OWNER_EMAIL/, "a column kept as copied has no address of the owner's to keep");

  const undeclared = await bootstrap({});
  assert.equal(undeclared.code, 0, undeclared.out);
  assert.match(undeclared.out, /! preprod\/contact-columns\.json does not exist, .*check-env, seed and migrate --env preprod refuse until it is there/);

  const already = await bootstrap(declare(USERS), { apply: true, secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PREPROD_OWNER_EMAIL"] });
  assert.equal(already.code, 0, already.out);
  assert.match(already.out, /✓ secret PREPROD_OWNER_EMAIL is set/);
  assert.ok(!already.proc.calls.some((c) => c.cmd === "gh" && c.args[1] === "set" && c.args[2] === "PREPROD_OWNER_EMAIL" && c.args.at(-1) === "preprod"), "a secret that is set is left alone");
});

test("migrate --env production reads neither the declaration nor the owner's address", async () => {
  // No SQL engine is needed to show it: the command gets as far as wrangler, which this scene refuses for the live database.
  const sc = scene({ declared: {} });
  rmSync(join(sc.cloneDir, "preprod"), { recursive: true, force: true });
  const r = await cli(sc, ["migrate", "--env", "production"], { owner: null });
  assert.doesNotMatch(r.out, /contact-columns|PREPROD_OWNER_EMAIL/);
  assert.ok(sc.ran.length > 0, "it went on to the database");
});
