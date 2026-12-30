// The key watch: what it mails and when, what it reads, and what its deploy uploads. Every
// Cloudflare, GitHub and R2 answer here is a stand-in; nothing is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAILY_HOUR, addressRanges, backupMails, leakFindings, leakMails, renewalMails } from "../skills/portfolio-app/scripts/watch/checks.mjs";
import { bucketNames, environmentJobs, signedGet } from "../skills/portfolio-app/scripts/watch/sources.mjs";
import { BUCKET, run } from "../skills/portfolio-app/scripts/watch/run.mjs";
import { withinRule as allowed } from "../skills/portfolio-app/scripts/lib/audit-read.mjs";
import { deliver } from "../skills/portfolio-app/scripts/watch/mail.mjs";
import { parseKeys } from "../skills/portfolio-app/scripts/lib/keys-renew.mjs";
import { BACKUP_BUCKET } from "../skills/portfolio-app/scripts/lib/backup.mjs";
import { snapshotName } from "../skills/portfolio-app/scripts/worker/settings-backup.mjs";
import {
  WATCH_CRON, WATCH_SECRETS, buildWatch, deployWatch, parseSettings, templatesModule,
} from "../skills/portfolio-app/scripts/lib/key-watch.mjs";

const at = (text) => Date.parse(text);
const DATA_ID = "d".repeat(32);
const APP_ID = "a".repeat(32);
const RUNNER = "203.0.113.10";
const OTHER = "198.51.100.7";
const fromGitHub = addressRanges(["203.0.113.0/24", "2001:db8::/32"]);

const keys = () => new Map([
  [DATA_ID, { name: "preprod-data", repos: ["one", "two"], environment: "preprod-data", expires: at("2028-01-31T00:00:00Z") }],
  [APP_ID, { name: "preprod-one", repos: ["one"], environment: "preprod", expires: at("2028-01-31T00:00:00Z") }],
]);

/** An audit record in the shape real ones have: the key is `actor.token`, and its name may be absent. */
const record = (id, time, { ip = RUNNER, method = "POST", path = "/accounts/acct/d1/database/db/export", status = 200 } = {}) => ({
  actor: { context: "api_token", ip_address: ip, token: { id } },
  action: { time },
  raw: { method, uri: `/client/v4${path}`, status_code: status },
});
const verify = (id, time, extra) => record(id, time, { method: "GET", path: "/accounts/acct/tokens/verify", ...extra });
const roll = (id, time, ip) => record("m".repeat(32), time, { ip, method: "PUT", path: `/accounts/acct/tokens/${id}/value` });
const dataJob = { repo: "one", environment: "preprod-data", start: at("2026-12-30T02:00:00Z"), end: at("2026-12-30T02:05:00Z") };

const judge = (records, jobs = [dataJob]) => leakFindings({ records, keys: keys(), jobs, fromGitHub, allowed });
const whys = (records, jobs) => judge(records, jobs).map((f) => f.why);

test("leak check: a call inside its environment's job, from a runner, within the rule, is not reported", () => {
  assert.deepEqual(whys([record(DATA_ID, "2026-12-30T02:01:00Z"), verify(DATA_ID, "2026-12-30T02:00:30Z")]), []);
});

test("leak check: each of the four conditions is reported on its own", () => {
  assert.deepEqual(whys([record(DATA_ID, "2026-12-30T03:00:00Z")]), ["no preprod-data job was running at that time."]);
  assert.deepEqual(whys([record(DATA_ID, "2026-12-30T02:01:00Z", { ip: OTHER })]), ["the address is not one of GitHub's runners'."]);
  assert.deepEqual(whys([record(DATA_ID, "2026-12-30T02:01:00Z", { path: "/accounts/acct/workers/scripts/live" })]), ["no deploy job makes this call."]);
  assert.deepEqual(whys([
    record(DATA_ID, "2026-12-30T02:01:00Z"), record(DATA_ID, "2026-12-30T02:02:00Z"),
    record(DATA_ID, "2026-12-30T02:03:00Z", { ip: "203.0.113.99" }),
  ]), ["a second address used the key during one run."]);
});

test("leak check: two repos' data jobs at once may use two addresses; another app's job does not excuse a call", () => {
  const two = { ...dataJob, repo: "two" };
  const both = [record(DATA_ID, "2026-12-30T02:01:00Z"), record(DATA_ID, "2026-12-30T02:02:00Z", { ip: "203.0.113.99" })];
  assert.deepEqual(whys(both, [dataJob, two]), []);
  const elsewhere = { repo: "two", environment: "preprod", start: dataJob.start, end: dataJob.end };
  assert.deepEqual(whys([record(APP_ID, "2026-12-30T02:01:00Z", { path: "/accounts/acct/workers/scripts/one-preprod" })], [elsewhere]),
    ["no preprod job was running at that time."]);
});

test("leak check: overlapping jobs are shared out so every address fits, whatever order they come in", () => {
  const wide = { ...dataJob, repo: "two", start: at("2026-12-30T02:01:00Z"), end: at("2026-12-30T02:10:00Z") };
  const records = [
    record(DATA_ID, "2026-12-30T02:02:00Z"), record(DATA_ID, "2026-12-30T02:03:00Z"),
    record(DATA_ID, "2026-12-30T02:08:00Z", { ip: "203.0.113.99" }),
  ];
  assert.deepEqual(whys(records, [wide, dataJob]), []);
  assert.deepEqual(whys([...records, record(DATA_ID, "2026-12-30T02:04:00Z", { ip: "203.0.113.50" })], [wide, dataJob]),
    ["a second address used the key during one run."]);
});

test("leak check: a record that names a watched key is judged whatever its actor context says", () => {
  const other = record(DATA_ID, "2026-12-30T03:00:00Z");
  other.actor.context = "account_token";
  assert.deepEqual(whys([other]), ["no preprod-data job was running at that time."]);
});

test("leak check: a lone verify is reported, and is excused only after a roll of that key from the same address", () => {
  const check = verify(DATA_ID, "2026-12-30T12:05:00Z", { ip: OTHER });
  assert.deepEqual(whys([check]), ["a check of the key, with no run and no renewal to explain it."]);
  assert.deepEqual(whys([roll(DATA_ID, "2026-12-30T12:00:00Z", OTHER), check]), []);
  assert.equal(whys([roll(DATA_ID, "2026-12-30T12:00:00Z", "192.0.2.1"), check]).length, 1, "another address");
  assert.equal(whys([roll(APP_ID, "2026-12-30T12:00:00Z", OTHER), check]).length, 1, "another key's roll");
  assert.equal(whys([roll(DATA_ID, "2026-12-30T11:00:00Z", OTHER), check]).length, 1, "a roll long before");
  assert.equal(whys([roll(DATA_ID, "2026-12-30T12:10:00Z", OTHER), check]).length, 1, "a roll after the check");
  const use = record(DATA_ID, "2026-12-30T12:05:00Z", { ip: OTHER });
  assert.equal(whys([roll(DATA_ID, "2026-12-30T12:00:00Z", OTHER), use]).length, 1, "a roll excuses a verify and nothing else");
});

test("leak mails: one alert for each key, without ids, and nothing for a roll", () => {
  const seen = judge([
    record(DATA_ID, "2026-12-30T03:00:00Z", { ip: OTHER, path: `/accounts/${"f".repeat(32)}/d1/database/0f1e2d3c-1111-2222-3333-444455556666/export` }),
    record(DATA_ID, "2026-12-30T03:01:00Z", { ip: OTHER }),
    roll(APP_ID, "2026-12-30T04:00:00Z", OTHER),
  ]);
  const [alert, ...more] = leakMails({ findings: seen, keys: keys(), owner: "owner" });
  assert.equal(alert.subject, "ALERT: preprod-data used outside a real run");
  assert.equal(alert.data.key.data, true);
  assert.deepEqual(alert.data.findings, [{
    time: "Wed 30 Dec 2026, 03:00 UTC", ip: OTHER, why: "no preprod-data job was running at that time.",
    call: "POST /d1/database/…/export", count: 2,
  }]);
  assert.deepEqual(more, []);
});

test("addresses: IPv4 and IPv6 ranges, and nothing for what is not an address", () => {
  assert.ok(fromGitHub("203.0.113.255") && fromGitHub("2001:db8:ffff::1"));
  assert.ok(!fromGitHub("203.0.114.1") && !fromGitHub("2001:db9::1") && !fromGitHub(null) && !fromGitHub("nonsense"));
});

test("renewal: mails at 5 and 2 days, on the day, every 3 days after, and at no other time", () => {
  const sent = [];
  for (let day = 9; day >= -7; day--) {
    const now = at("2028-01-31T05:30:00Z") - day * 86_400_000;
    if (renewalMails({ keys: keys(), now, owner: "owner" }).length > 0) sent.push(day);
  }
  assert.deepEqual(sent, [5, 2, 0, -3, -6]);
  const [mail] = renewalMails({ keys: keys(), now: at("2028-01-26T05:30:00Z"), owner: "owner" });
  assert.equal(mail.data.ends, "Mon 31 Jan 2028");
  assert.equal(mail.data.new_end, "Wed 31 Jan 2029");
  assert.equal(mail.data.command, "portfolio-app keys renew");
  const subject = (now) => renewalMails({ keys: keys(), now: at(now), owner: "owner" })[0].subject;
  assert.equal(subject("2028-01-31T05:30:00Z"), "Yearly key renewal is due today");
  assert.equal(subject("2028-02-03T05:30:00Z"), "Yearly key renewal is overdue");
});

test("renewal mail: lists every pre-prod key, and quotes a settings file that `keys renew` accepts", () => {
  const all = keys();
  all.get(APP_ID).expires = at("2028-06-30T00:00:00Z");
  const settingsKeys = { "preprod-one": { repos: ["one"], environment: "preprod", d1: true }, "preprod-data": { repos: ["one", "two"], environment: "preprod-data" } };
  const [mail] = renewalMails({ keys: all, now: at("2028-01-26T05:30:00Z"), owner: "o", settingsKeys });
  assert.deepEqual(mail.data.keys.map((k) => k.name), ["preprod-data", "preprod-one"]);
  assert.deepEqual(mail.data.unlisted, []);
  const read = parseKeys(mail.data.settings_file, "f");
  assert.deepEqual(read.get("preprod-data").repos, ["o/one", "o/two"]);
  assert.deepEqual(renewalMails({ keys: all, now: at("2028-01-26T05:30:00Z"), owner: "o" })[0].data.unlisted, ["preprod-data", "preprod-one"]);
  const late = renewalMails({ keys: keys(), now: at("2028-04-30T05:30:00Z"), owner: "o" })[0];
  assert.equal(late.data.new_end, "Mon 30 Apr 2029", "long overdue: a year from today, as `keys renew` sets it");
});

test("settings: what `keys renew` would refuse is refused at deploy", () => {
  const two = { ...JSON.parse(SETTINGS), keys: { "preprod-one": { repos: ["one"], environment: "preprod" }, "preprod-two": { repos: ["one"], environment: "preprod" } } };
  assert.throws(() => parseSettings(JSON.stringify(two), "f"), /both list "one"/);
});

test("backup: silent while each store has a complete snapshot under 26 hours old; the backup Worker's own names are read", () => {
  assert.equal(BUCKET, BACKUP_BUCKET);
  const now = at("2026-12-30T05:30:00Z");
  const names = [snapshotName("s-flags", "2026-12-30T03:23:00Z", true)];
  assert.deepEqual(backupMails({ names, stores: ["s-flags"], now }), []);

  const late = backupMails({ names: [snapshotName("s-flags", "2026-12-29T03:23:00Z", true), snapshotName("s-flags", "2026-12-30T03:23:00Z", false)], stores: ["s-flags"], now });
  assert.deepEqual(late[0].data.stores, [{ name: "s-flags", stale: true, newest: "Tue 29 Dec 2026, 03:23 UTC", partial: "Wed 30 Dec 2026, 03:23 UTC" }]);
  assert.equal(backupMails({ names, stores: ["s-flags", "t-flags"], now })[0].data.stores[1].newest, "none");
  assert.equal(backupMails({ names: [], stores: [], now }).length, 1, "nothing to show is not a pass");

  const removed = [...names, snapshotName("old-flags", "2026-10-01T03:23:00Z", true)];
  assert.deepEqual(backupMails({ names: removed, stores: ["s-flags"], now })[0].data.stores.map((s) => s.name), ["old-flags", "s-flags"]);
  assert.deepEqual(backupMails({ names: removed, stores: ["s-flags"], retired: ["old-flags"], now }), []);
});

test("S3 signing matches the signature AWS publishes for its ListObjects example", async () => {
  // Amazon's documented example credentials and request ("Signature Calculations … Examples").
  const { headers } = await signedGet({
    host: "examplebucket.s3.amazonaws.com", path: "/", query: { "max-keys": "2", prefix: "J" }, region: "us-east-1",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", now: at("2013-05-24T00:00:00Z"),
  });
  assert.match(headers.Authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
});

const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 403, json: async () => body, text: async () => body });
const page = (names, next) => `<R>${names.map((n) => `<Contents><Key>${n}</Key></Contents>`).join("")}<IsTruncated>${Boolean(next)}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</R>`;

test("the bucket is listed to its end with GETs only, and a refusal is an error", async () => {
  const asked = [];
  const fetch = async (url, init) => {
    asked.push([url, init.method ?? "GET"]);
    return answer(url.includes("continuation-token") ? page(["b"]) : page(["a"], "n1"));
  };
  const args = { accountId: "acct", bucket: "bucket", tokenId: "id", token: "value", now: at("2026-12-30T00:00:00Z") };
  assert.deepEqual(await bucketNames(fetch, args), ["a", "b"]);
  assert.ok(asked.every(([url, method]) => method === "GET" && url.startsWith("https://acct.r2.cloudflarestorage.com/bucket?")));
  await assert.rejects(bucketNames(async () => answer("", false), args), /HTTP 403/);
});

/** GitHub as far as the watch asks it: one deployment whose two statuses name a first and a second attempt. */
function githubFetch() {
  const job = (start) => ({ started_at: start, completed_at: start.replace(":00Z", ":30Z") });
  return async (url) => {
    const path = url.replace("https://api.github.com", "").split("?")[0];
    if (path === "/meta") return answer({ actions: ["203.0.113.0/24"] });
    if (path.endsWith("/deployments")) return answer([{ id: 1, updated_at: "2026-12-30T02:10:00Z" }, { id: 2, updated_at: "2026-10-01T00:00:00Z" }]);
    if (path.endsWith("/deployments/1/statuses")) return answer([{ log_url: "https://x/runs/9/job/11" }, { log_url: "https://x/runs/9/job/12" }]);
    if (path.endsWith("/jobs/11")) return answer(job("2026-12-30T02:00:00Z"));
    if (path.endsWith("/jobs/12")) return answer(job("2026-12-30T02:04:00Z"));
    throw new Error(`unexpected ${path}`);
  };
}

test("GitHub: the jobs of an environment, both attempts of a re-run, old deployments skipped", async () => {
  const jobs = await environmentJobs(githubFetch(), "t", { owner: "o", repo: "one", environment: "preprod", times: [at("2026-12-30T02:00:10Z")], now: at("2026-12-30T05:00:00Z") });
  assert.deepEqual(jobs.map((j) => new Date(j.start).toISOString()), ["2026-12-30T02:00:00.000Z", "2026-12-30T02:04:00.000Z"]);
});

/** One whole run against stand-ins, at `hour` UTC. */
async function oneRun(hour, { records = [], fail, refuse, github = githubFetch(), tokens = [
  { id: APP_ID, name: "preprod-one", expires_on: "2027-01-04T00:00:00Z" },
  { id: "b".repeat(32), name: "backup-watch" },
] } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push(init.method ?? "GET");
    if (url.startsWith("https://api.github.com")) return github(url);
    if (url.includes(".r2.cloudflarestorage.com")) return answer(page([snapshotName("s-flags", "2026-12-30T03:23:00Z", true)]));
    return answer({ success: true, result: tokens, result_info: { total_pages: 1 } });
  };
  const sent = [];
  let window;
  const settings = { githubOwner: "o", keys: { "preprod-one": { repos: ["one"], environment: "preprod" } }, stores: ["s-flags"] };
  const done = run(settings, {
    cf: { fetch, token: "t", accountId: "acct" }, fetch, now: at(`2026-12-30T${String(hour).padStart(2, "0")}:30:00Z`),
    githubToken: "g", backupToken: "b", allowed, deliver: async (mail) => {
      if (mail.subject === refuse) throw new Error("refused");
      sent.push(mail);
    },
    listAuditLogs: async (_cf, asked) => { window = asked; if (fail) throw new Error(fail); return records; },
  });
  return { done, sent, calls, window: () => window };
}

test("a run reads back 8 hours up to 30 minutes ago, checks renewal and backups once a day, and only reads", async () => {
  const night = await oneRun(9);
  await night.done;
  assert.deepEqual(night.window(), { since: "2026-12-30T00:45:00Z", before: "2026-12-30T09:00:00Z" });
  assert.deepEqual(night.sent, []);
  assert.ok(night.calls.every((m) => m === "GET"));

  const daily = await oneRun(DAILY_HOUR);
  await daily.done;
  assert.deepEqual(daily.sent.map((m) => m.template), ["renew"]);
});

test("a check that cannot be made is mailed, the others still run, and the run fails", async () => {
  const broken = await oneRun(DAILY_HOUR, { fail: `Cloudflare GET /accounts/${"f".repeat(32)}/logs/audit failed` });
  await assert.rejects(broken.done, /the leak check/);
  assert.deepEqual(broken.sent.map((m) => m.subject), ["Yearly key renewal is due in 5 days", "The key watch is broken"]);
  assert.ok(!JSON.stringify(broken.sent).includes("f".repeat(32)), "no account id in a mail");
});

test("a roll just before the window excuses its verify, and no call before the window is judged", async () => {
  const { done, sent } = await oneRun(9, { records: [
    roll(APP_ID, "2026-12-30T00:59:58Z", OTHER),
    verify(APP_ID, "2026-12-30T01:00:03Z", { ip: OTHER }),
    record(APP_ID, "2026-12-30T00:50:00Z", { ip: OTHER }),
  ] });
  await done;
  assert.deepEqual(sent, []);
});

test("a mail that cannot be sent does not stop the others, and the run fails", async () => {
  const stray = record(APP_ID, "2026-12-30T04:00:00Z", { ip: OTHER });
  const { done, sent } = await oneRun(DAILY_HOUR, { records: [stray], refuse: "ALERT: preprod-one used outside a real run" });
  await assert.rejects(done, /sending "ALERT: preprod-one used outside a real run": refused/);
  assert.deepEqual(sent.map((m) => m.template), ["renew"]);
});

test("a busy window keeps within 1,000 calls: what needs no run is alerted, the rest is mailed as unchecked", async () => {
  const asked = [];
  const github = async (url) => {
    const path = url.replace("https://api.github.com", "").split("?")[0];
    asked.push(path);
    if (path === "/meta") return answer({ actions: ["203.0.113.0/24"] });
    if (path.endsWith("/deployments")) return answer(Array.from({ length: 100 }, (_, id) => ({ id, created_at: "2026-12-30T02:00:00Z", updated_at: "2026-12-30T02:10:00Z" })));
    const status = /deployments\/(\d+)\/statuses$/.exec(path);
    if (status) return answer(Array.from({ length: 10 }, (_, attempt) => ({ log_url: `https://x/runs/9/job/${Number(status[1]) * 10 + attempt}` })));
    return answer({ started_at: "2026-12-30T02:00:00Z", completed_at: "2026-12-30T02:10:00Z" });
  };
  const busy = await oneRun(DAILY_HOUR, { github, records: [
    record(APP_ID, "2026-12-30T02:01:00Z", { path: "/accounts/acct/workers/scripts/one-preprod" }),
    record(APP_ID, "2026-12-30T02:02:00Z", { ip: OTHER }),
  ] });
  await assert.rejects(busy.done, /1 call\(s\) by preprod-one, .* could not be checked against GitHub's runs: the run reached its limit of 1000 calls/);
  assert.deepEqual(busy.sent.map((m) => m.subject), ["Yearly key renewal is due in 5 days", "ALERT: preprod-one used outside a real run", "The key watch is broken"]);
  assert.deepEqual(busy.sent[1].data.findings.map((f) => [f.ip, f.why]), [[OTHER, "the address is not one of GitHub's runners'."]]);
  assert.ok(busy.calls.length + 2 * busy.sent.length <= 1_000, `${busy.calls.length} reads`);
  assert.ok(busy.calls.length > 900, `${busy.calls.length} reads`);

  asked.length = 0;
  await (await oneRun(9, { github })).done;
  assert.deepEqual(asked, ["/meta"], "no call by a key, no job looked up");

  asked.length = 0;
  const later = await oneRun(9, { github, records: [record(APP_ID, "2026-12-30T08:30:00Z")] });
  await later.done;
  assert.deepEqual(asked, ["/meta", "/repos/o/one/deployments"], "no deployment that could cover the call");
});

test("a key deleted since its call is still reported by the record's name; a call with no token id, or no key to check, is mailed", async () => {
  const deleted = record("e".repeat(32), "2026-12-30T08:00:00Z", { ip: OTHER });
  deleted.actor.token.name = "preprod-data";
  const named = await oneRun(9, { records: [deleted] });
  await named.done;
  assert.deepEqual(named.sent.map((m) => m.subject), ["ALERT: preprod-data used outside a real run"]);

  const nameless = record(APP_ID, "2026-12-30T08:00:00Z");
  delete nameless.actor.token;
  const unidentified = await oneRun(9, { records: [nameless] });
  await assert.rejects(unidentified.done, /no id for/);
  assert.deepEqual(unidentified.sent.map((m) => m.subject), ["The key watch is broken"]);

  const none = await oneRun(9, { tokens: [] });
  await assert.rejects(none.done, /no key was checked/);
});

test("a key the settings do not name is reported with something to say about who uses it", async () => {
  const stray = record("c".repeat(32), "2026-12-30T08:00:00Z");
  const { done, sent } = await oneRun(9, { records: [stray], tokens: [{ id: "c".repeat(32), name: "preprod-data" }] });
  await done;
  const { key } = sent[0].data;
  assert.deepEqual([key.data, key.environment, key.used_by], [true, "preprod-data", "any app that holds it"]);
});

test("a mail whose layout fails is still sent, as plain text", async () => {
  const sent = [];
  const env = { SENDER: "watch@example.com", RECIPIENT: "owner@example.com", EMAIL: { send: async (m) => sent.push(m) }, RENDER: { fetch: async () => answer("", false) } };
  await deliver(env, { template: "leak", subject: "ALERT", data: { findings: [{ ip: "1.2.3.4", count: 2 }], key: { name: "preprod-one" } } });
  assert.equal(sent[0].html, undefined);
  assert.ok(sent[0].text.endsWith("findings:\n  - ip: 1.2.3.4\n    count: 2\nkey:\n  name: preprod-one"), sent[0].text);
});

const SETTINGS = JSON.stringify({
  recipient: "owner@example.com", sender: "watch@example.com", githubOwner: "o",
  keys: { "preprod-one": { repos: ["one"], environment: "preprod" } }, stores: ["s-flags"],
});

test("settings: every field is required, and a bad file is reported without its text", () => {
  assert.equal(parseSettings(SETTINGS, "f").recipient, "owner@example.com");
  assert.throws(() => parseSettings("{}", "f"), /recipient[\s\S]*sender[\s\S]*githubOwner[\s\S]*keys[\s\S]*stores/);
  assert.throws(() => parseSettings('{"recipient": "secret@example.com",', "f"), (e) => e.message === "f: not valid JSON");
});

const runner = (missing = []) => {
  const calls = [];
  return {
    calls,
    run: (cmd, args, options = {}) => {
      calls.push({ cmd, args, ...options });
      if (cmd === "security") {
        const account = args[args.indexOf("-a") + 1];
        return missing.includes(account) ? { code: 44, stdout: "", stderr: "" } : { code: 0, stdout: `value-of-${account}\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
};

test("deploy: a plan uploads nothing, a missing key stops it, and no address or key value is printed or put in an argument", () => {
  const settings = parseSettings(SETTINGS, "f");
  const logs = [];
  const plan = runner();
  assert.equal(deployWatch({ run: plan.run, log: (l) => logs.push(l) }, { settings, accountId: "acct", apply: false }), 0);
  assert.ok(plan.calls.every((c) => c.cmd === "security" && !c.args.includes("-w")));

  const short = runner([WATCH_SECRETS.GITHUB_TOKEN]);
  assert.equal(deployWatch({ run: short.run, log: (l) => logs.push(l) }, { settings, accountId: "acct", apply: true }), 2);
  assert.ok(short.calls.every((c) => c.cmd === "security"));

  const apply = runner();
  assert.equal(deployWatch({ run: apply.run, log: (l) => logs.push(l) }, { settings, accountId: "acct", apply: true }), 0);
  const uploads = apply.calls.filter((c) => c.cmd !== "security");
  const [packages, renderer, watch] = uploads;
  assert.deepEqual(packages.args, ["run", "--locked", "pywrangler", "sync"]);
  assert.equal(packages.env, undefined, "the package step is not given the setup token");
  assert.ok(renderer.args.includes("deploy") && renderer.cwd === packages.cwd, "the renderer before the Worker bound to it");
  assert.ok(watch.args.includes("deploy") && watch.cwd !== renderer.cwd);
  assert.ok(uploads.filter((c) => c.cmd === "npx").every((c) => /^wrangler@\d+\.\d+\.\d+$/.test(c.args[1])));
  assert.equal(uploads.filter((c) => c.args.includes("secret")).length, 4);
  const args = JSON.stringify(apply.calls.map((c) => c.args));
  assert.ok(!args.includes("value-of-") && !args.includes("@example.com"));
  assert.ok(!logs.join("\n").includes("@") && !logs.join("\n").includes("value-of-"));
});

test("deploy: what is laid out has no route, no data binding, the one recipient and every file the Workers import", () => {
  const dir = mkdtempSync(join(tmpdir(), "key-watch-test-"));
  const { watch, render } = buildWatch(dir, parseSettings(SETTINGS, "f"));
  const config = JSON.parse(readFileSync(join(watch, "wrangler.jsonc"), "utf8"));
  const renderer = JSON.parse(readFileSync(join(render, "wrangler.jsonc"), "utf8"));
  for (const c of [config, renderer]) {
    assert.equal(c.workers_dev, false);
    for (const key of ["route", "routes", "d1_databases", "kv_namespaces", "r2_buckets"]) assert.ok(!(key in c), key);
  }
  assert.ok(!("vars" in renderer) && !("send_email" in renderer));
  assert.deepEqual(config.triggers.crons, [WATCH_CRON]);
  assert.ok(WATCH_CRON.split(" ")[1].split(",").includes(String(DAILY_HOUR)), "one run a day is the daily one");
  assert.deepEqual(config.send_email, [{ name: "EMAIL", destination_address: "owner@example.com" }]);
  // Loading the entry module resolves every import as the upload will.
  execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(join(watch, "worker.mjs"))})`]);
});

// The templates are rendered with real Jinja where the machine has it (JINJA_PYTHON, else python3).
const python = process.env.JINJA_PYTHON ?? "python3";
const noJinja = spawnSync(python, ["-c", "import jinja2"]).status !== 0 && "no jinja2 for python3 here";

test("templates: every mail the checks make renders with Jinja, and its values are escaped", { skip: noJinja }, () => {
  const dir = mkdtempSync(join(tmpdir(), "key-watch-jinja-"));
  writeFileSync(join(dir, "templates.py"), templatesModule());
  const found = judge([record(DATA_ID, "2026-12-30T03:00:00Z", { ip: "<b>" })]);
  const unnamed = new Map([[DATA_ID, { ...keys().get(DATA_ID), repos: [], expires: null }]]);
  const mails = [
    ...leakMails({ findings: found, keys: keys(), owner: "o" }),
    ...leakMails({ findings: found, keys: unnamed, owner: "o" }),
    { template: "notice", subject: "s", data: { heading: "h", summary: "s", lines: ["l"] } },
    ...[5, 0, -3].flatMap((d) => renewalMails({ keys: keys(), now: at("2028-01-31T05:30:00Z") - d * 86_400_000, owner: "o" })),
    ...backupMails({ names: [], stores: ["s-flags"], now: at("2026-12-30T05:30:00Z") }),
    ...leakMails({ findings: judge([record(APP_ID, "2026-12-30T03:00:00Z")]), keys: keys(), owner: "o" }),
  ];
  writeFileSync(join(dir, "render.py"), [
    "import json, sys, jinja2", "from templates import TEMPLATES",
    "env = jinja2.Environment(loader=jinja2.DictLoader(TEMPLATES), autoescape=True, undefined=jinja2.StrictUndefined)",
    "print(json.dumps([env.get_template(m['template'] + '.html.j2').render(subject=m['subject'], **m['data']) for m in json.load(sys.stdin)]))",
  ].join("\n"));
  const out = JSON.parse(execFileSync(python, [join(dir, "render.py")], { input: JSON.stringify(mails), encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }));
  assert.equal(out.length, mails.length);
  const [leak, stray, broken, due, today, overdue, backup, appLeak] = out;
  const keychain = /Needs your computer\.<\/strong>[^\n]*security add-generic-password -U -s portfolio-app -a cloudflare-preprod-data-token -w<\/span>/;
  assert.match(leak, keychain);
  assert.match(stray, keychain);
  assert.ok(!appLeak.includes("security add-generic-password"), "an app key has no keychain copy to replace");
  assert.match(stray, /name no repo/);
  assert.match(broken, /#991b1b/);
  assert.match(leak, /within about 4-5 hours/);
  assert.match(leak, /<strong>Do not copy<\/strong>/);
  assert.ok(leak.includes("&lt;b&gt;") && !leak.includes("from <b>"));
  assert.match(due, /in 5 days/);
  assert.match(today, /end today/);
  assert.match(due, /If the renewal failed,<\/strong>[^\n]*new<\/strong> one-day[^\n]*\(step 1\), then run the command again \(step 2\)/);
  assert.ok(!due.includes("run step 2 again"));
  assert.ok(due.includes("~/.config/portfolio-app/key-watch.json") && due.includes("githubOwner"));
  assert.match(overdue, /A key ended on/);
  assert.match(backup, /Too old[\s\S]*retired/);
});
