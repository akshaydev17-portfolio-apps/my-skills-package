// Contact columns: after a seed, nobody's stored address but the owner's is in the copy.
//
// The rewrite and its proof run here for real, in SQLite (sqlite-wrangler.mjs), on a dump that
// wrangler 4.152.0 really wrote for a local database (fixtures/wrangler-d1-contacts.json): a
// UNIQUE address column, a nullable one that is not unique, a trigger on the rewritten table.
// The same flow was run once, during development, with the real wrangler on local databases
// (the README's research notes say what that showed).
//
// What these do not show: that a remote D1 runs the rewrite file as SQLite does here, or that
// GitHub hands the secret to the step. Only a real pre-prod seed shows those; the README lists
// them. Every address here is made up, on example.com.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONTACTS_FILE, ownerAddress, placeholderFormSql, proofSql, provesPlaceholders, readContactColumns, rewriteSql } from "../skills/portfolio-app/scripts/lib/contacts.mjs";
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
  assert.match(r.out, /seeded "demo-preprod" from a copy of prod: 5 table\(s\), 15 row\(s\)/);
  assertSaysNoValue(r.out);
});

test("the owner's address is in no argument and no output, and in one file that is gone when the step ends", async () => {
  const sc = scene();
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  for (const call of r.proc.calls) assert.doesNotMatch(call.args.join(" "), /owner@example\.com/i, `an argument of ${call.cmd} names the owner's address`);
  assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql", "contacts.sql"]);
  const [, rewrite] = sc.files;
  assert.match(rewrite.sql, /lower\(trim\("email"\)\) <> 'owner@example\.com'/, "the rewrite names it, in a file");
  assert.ok(!rewrite.stillThere() && !sc.files[0].stillThere(), "neither file outlives the step");
  assert.ok(!rewrite.path.startsWith(sc.cloneDir), "and it was never inside the checkout, where a later step could upload or cache it");
  assert.notEqual(dirname(rewrite.path), dirname(sc.files[0].path), "it has a directory of its own");
  const proof = r.proc.calls.map((c) => c.args.join(" ")).find((text) => text.includes("SELECT DISTINCT"));
  assert.ok(proof && !/example\.com/.test(proof), "the proof's query names no address: the values are compared in memory");
});

test("the rewrite comes before after-seed.sql, so the app's own statements never see another person's address", async () => {
  const sc = scene({ extraFiles: { "preprod/after-seed.sql": "INSERT INTO audit (what) SELECT 'saw ' || email FROM users ORDER BY id;\n" } });
  const r = await seed(sc);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sc.files.map((f) => f.name), ["dump.sql", "contacts.sql", "after-seed.sql"]);
  assert.deepEqual(rows(sc.twin, "SELECT what FROM audit ORDER BY id").map((x) => x.what), ["saw owner@example.com", "saw user-2@preprod.invalid", "saw user-3@preprod.invalid", "saw user-7@preprod.invalid"]);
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
  const empty = scene({ declared: noContactColumns("demo") });
  const r = await seed(empty, { owner: null });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^  contact columns: none declared for "demo" in preprod\/contact-columns\.json$/m, "and the log says the copy was left as copied because the app said so");
  assert.deepEqual(emails(empty.twin)[2], "ada@example.com");
  assert.deepEqual(empty.files.map((f) => f.name), ["dump.sql"], "nothing is rewritten, and the owner's address is not needed");
});

test("with a column declared, seed and migrate refuse without the owner's address, and never print what they were given", async () => {
  for (const command of [seed, migrate]) {
    const sc = scene();
    const r = await command(sc, { owner: null });
    assert.equal(r.code, 1);
    assert.match(r.out, /declares contact columns, and the owner's address did not reach this run \(PREPROD_OWNER_EMAIL is empty\)/);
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
const renamed = () => scene({ declared: declare({ table: "users", column: "contact", id: "id" }), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\n" } });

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
  assert.match(r.out, /1 foreign-key violation\(s\) after the migration \(in trackers\); fix the migration and run migrate again, which seeds afresh; "demo-preprod" was emptied again/);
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

/** The lab's dump with a second address column on users, which no declaration here names. */
const withLegacyEmail = lab.dump
  .replace("  updated_at TEXT\n);", "  updated_at TEXT,\n  legacy_email TEXT\n);")
  .replaceAll(/^INSERT INTO "users" \((.*)\) VALUES\((\d+),(.*)\);$/gm, `INSERT INTO "users" ($1,"legacy_email") VALUES($2,$3,'old$2@example.com');`);

test("a migration that copies addresses into a column the seed proved fails the run and empties the twin, before any later check", async () => {
  const fill = { "migrations/0003_fill.sql": "UPDATE users SET email = legacy_email;\n" };
  const sc = scene({ dump: withLegacyEmail, extraFiles: fill });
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

  const halfway = scene({ dump: withLegacyEmail, extraFiles: { ...fill, "migrations/0004_bad.sql": "INSERT INTO no_such_table VALUES (1);\n" } });
  const both = await migrate(halfway);
  assert.equal(both.code, 1);
  assert.match(both.out, /no such table: no_such_table[^]*users\.email: placeholders verified: no; "demo-preprod" was emptied again/, "a later migration failed: both reasons are shown");
  assert.deepEqual(rows(halfway.twin, APP_TABLES), []);

  const unchecked = scene({ dump: withLegacyEmail, extraFiles: fill });
  answerQuery(unchecked, /^PRAGMA foreign_key_check$/, 2);
  assert.equal((await migrate(unchecked)).code, 1);
  assert.deepEqual(rows(unchecked.twin, APP_TABLES), [], "a foreign-key check that cannot run does not hide it");
});

test("when a migration that was to bring a declared column fails, the copy it left unreplaced is not kept", async () => {
  // The rename is rolled back with the statement after it, so the twin still has users.email, which this declaration does not name.
  const sc = scene({ declared: declare({ table: "users", column: "contact", id: "id" }), extraFiles: { "migrations/0003_rename.sql": "ALTER TABLE users RENAME COLUMN email TO contact;\nINSERT INTO no_such_table VALUES (1);\n" } });
  const r = await migrate(sc);
  assert.equal(r.code, 1);
  assert.match(r.out, /wrangler d1 migrations apply on "demo-preprod" failed \(exit 1\):\n.*no such table: no_such_table.*; "demo-preprod" was emptied again, so it holds no uncleared copy of prod/s);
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
    { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: {}, randomBytes: (n) => Buffer.alloc(n, 7) });
  return { code, out: out.join("\n"), world, http, proc };
}

test("bootstrap --env preprod sets PREPROD_OWNER_EMAIL from the config for an app that declares a column, and prints where from, never the value", async () => {
  const plan = await bootstrap(declare(USERS));
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /\+ set secret PREPROD_OWNER_EMAIL from the config's "allowedEmails" \(its one address\): the one address a seed leaves as it is/);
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
  assert.match(named.out, /set secret PREPROD_OWNER_EMAIL from the config's "ownerEmail"/);
  assert.equal(named.world.local.github.environments.preprod.values.PREPROD_OWNER_EMAIL, "ada@example.com", "trimmed and in lower case, as it is compared");
});

test("bootstrap does not guess the owner among several addresses, and plans no secret for an app that declares no column", async () => {
  const several = await bootstrap(declare(USERS), { apply: true, configOver: { allowedEmails: ["owner@example.com", "ada@example.com"] } });
  assert.equal(several.code, 2);
  assert.match(several.out, /✗ PREPROD_OWNER_EMAIL cannot be set \(preprod\/contact-columns\.json declares contact columns, so a seed needs the owner's address\): the config's "allowedEmails" holds more than one address and nothing says which is the owner's: add "ownerEmail": "<the owner's address>" to the config file/);
  assert.doesNotMatch(several.out, /@example\.com/);
  assert.deepEqual(several.proc.calls.filter(isWrite.process), [], "and nothing at all is applied while that stands");

  const none = await bootstrap(noContactColumns("demo"), { apply: true });
  assert.equal(none.code, 0, none.out);
  assert.doesNotMatch(none.out, /PREPROD_OWNER_EMAIL/);
  assert.ok(!("PREPROD_OWNER_EMAIL" in none.world.local.github.environments.preprod.values));

  const undeclared = await bootstrap({});
  assert.equal(undeclared.code, 0, undeclared.out);
  assert.match(undeclared.out, /! preprod\/contact-columns\.json does not exist, .*check-env, seed and migrate --env preprod refuse until it is there/);

  const already = await bootstrap(declare(USERS), { apply: true, secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PREPROD_OWNER_EMAIL"] });
  assert.equal(already.code, 0, already.out);
  assert.match(already.out, /✓ secret PREPROD_OWNER_EMAIL is set/);
  assert.ok(!already.proc.calls.some((c) => c.cmd === "gh" && c.args[1] === "set" && c.args[2] === "PREPROD_OWNER_EMAIL"), "a secret that is set is left alone");
});

test("migrate --env production reads neither the declaration nor the owner's address", async () => {
  // No SQL engine is needed to show it: the command gets as far as wrangler, which this scene refuses for the live database.
  const sc = scene({ declared: {} });
  rmSync(join(sc.cloneDir, "preprod"), { recursive: true, force: true });
  const r = await cli(sc, ["migrate", "--env", "production"], { owner: null });
  assert.doesNotMatch(r.out, /contact-columns|PREPROD_OWNER_EMAIL/);
  assert.ok(sc.ran.length > 0, "it went on to the database");
});
