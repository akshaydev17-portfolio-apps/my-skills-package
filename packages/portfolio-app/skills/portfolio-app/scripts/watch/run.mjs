// One run of the key watch: read, check, and hand each mail to `deliver`. A check that cannot
// be made is itself mailed, and the others still run.

import { LOG_LAG, READ_BACK, DAILY_HOUR, DATA_ENVIRONMENT, addressRanges, backupMails, leakFindings, leakMails, moment, renewalMails } from "./checks.mjs";
import { KEY_PREFIX, readLog, verifiesOwnRoll } from "../lib/audit-read.mjs";
import { bucketNames, environmentJobs, runnerRanges } from "./sources.mjs";
import { listAccountTokens, withoutAccount } from "../lib/cloudflare.mjs";

export const BUCKET = "site-settings-backup";
/** The name of the token whose id the S3 list call signs with. */
export const BACKUP_TOKEN_NAME = "backup-watch";
/** The calls one run may make. The watch needs Workers Paid (10,000 subrequests by default); it keeps to 1,000. */
const CALL_LIMIT = 1_000;
/** What one mail costs: the renderer, then the send. */
const MAIL_CALLS = 2;

/**
 * `settings` is `{ githubOwner, keys: { <token name>: { repos, environment, d1 } }, stores, retired }`.
 * `deps` is `{ cf, fetch, now, githubToken, backupToken, deliver, listAuditLogs, allowed }`.
 */
export async function run(settings, deps) {
  const { now, githubToken, deliver } = deps;
  const owner = settings.githubOwner;
  const failures = [];
  const mails = [];
  const check = async (what, work) => {
    try {
      mails.push(...await work());
    } catch (err) {
      failures.push(`${what}: ${withoutAccount(err.message)}`);
    }
  };

  // Reads stop while there are calls left to render and send every mail that may be due.
  let spent = 0;
  let mailsDue = 3; // renewal, backup and the broken watch
  const counted = (call) => async (...args) => {
    if (spent + MAIL_CALLS * mailsDue >= CALL_LIMIT) throw new Error(`the run reached its limit of ${CALL_LIMIT} calls`);
    spent += 1;
    return call(...args);
  };
  const cf = { ...deps.cf, fetch: counted(deps.cf.fetch) };
  const fetch = counted(deps.fetch);

  // A pre-prod key the settings do not name has no job that accounts for it: every call is reported.
  const settingsOf = (name) => settings.keys[name]
    ?? { repos: [], environment: name === DATA_ENVIRONMENT ? DATA_ENVIRONMENT : "preprod" };

  let tokens = null;
  const tokenList = async () => (tokens ??= await listAccountTokens(cf));
  const watched = async () => new Map((await tokenList())
    .filter((t) => t.name.startsWith(KEY_PREFIX))
    .map((t) => [t.id, { name: t.name, ...settingsOf(t.name), expires: t.expires_on ? Date.parse(t.expires_on) : null }]));

  if (new Date(now).getUTCHours() === DAILY_HOUR) {
    await check("the renewal check", async () => renewalMails({ keys: await watched(), now, owner, settingsKeys: settings.keys }));
    await check("the backup check", async () => {
      const id = (await tokenList()).find((t) => t.name === BACKUP_TOKEN_NAME)?.id;
      if (!id) throw new Error(`no account token is named ${BACKUP_TOKEN_NAME}`);
      const names = await bucketNames(fetch, { accountId: cf.accountId, bucket: BUCKET, tokenId: id, token: deps.backupToken, now });
      return backupMails({ names, stores: settings.stores, retired: settings.retired, now });
    });
  }

  await check("the leak check", async () => {
    const keys = await watched();
    mailsDue = mails.length + keys.size + 1;
    const before = now - LOG_LAG;
    const since = before - READ_BACK;
    const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const { log, judged: records } = await readLog(deps.listAuditLogs, cf, { since: iso(since), before: iso(before) });
    // A key deleted since its call is no longer listed; its records may still name it.
    for (const { actor } of records) {
      const { id, name } = actor?.token ?? {};
      if (id && !keys.has(id) && name?.startsWith(KEY_PREFIX)) {
        keys.set(id, { name, ...settingsOf(name), expires: null });
      }
    }
    if (keys.size === 0) throw new Error(`the account's token list holds no token named ${KEY_PREFIX}…, so no key was checked`);
    const unidentified = records
      .filter((r) => (r.actor?.context === "api_token" || r.actor?.token) && !r.actor.token?.id).length;
    if (unidentified > 0) failures.push(`the leak check: ${unidentified} call(s) were made with an API token the log gives no id for`);
    const calls = records.filter((r) => !verifiesOwnRoll(r, log));
    const lookups = new Map();
    let calling = 0;
    for (const [id, key] of keys) {
      const times = calls.filter((r) => r.actor?.token?.id === id).map((r) => Date.parse(r.action?.time));
      if (times.length === 0) continue;
      calling += 1;
      for (const repo of key.repos) {
        const at = `${repo}\n${key.environment}`;
        const lookup = lookups.get(at) ?? { repo, environment: key.environment, times: [] };
        lookup.times.push(...times);
        lookups.set(at, lookup);
      }
    }
    mailsDue = mails.length + calling + 1;
    const fromGitHub = addressRanges(await runnerRanges(fetch, githubToken));
    const jobs = [];
    const unread = new Map();
    for (const [at, lookup] of lookups) {
      try {
        jobs.push(...await environmentJobs(fetch, githubToken, { owner, now, ...lookup }));
      } catch (err) {
        unread.set(at, withoutAccount(err.message));
      }
    }
    const findings = leakFindings({ records, log, keys, jobs, unread, fromGitHub, allowed: deps.allowed });
    for (const [id, key] of keys) {
      const left = findings.filter((f) => f.id === id && f.unchecked);
      if (left.length === 0) continue;
      const why = key.repos.map((repo) => unread.get(`${repo}\n${key.environment}`)).find(Boolean);
      failures.push(`the leak check: ${left.length} call(s) by ${key.name}, the first at ${moment(Math.min(...left.map((f) => f.time)))}, could not be checked against GitHub's runs: ${why}`);
    }
    return leakMails({ findings: findings.filter((f) => !f.unchecked), keys, owner });
  });

  if (failures.length > 0) {
    mails.push({
      template: "notice",
      subject: "The key watch is broken",
      data: { heading: "The key watch is broken", summary: "Until this is fixed, do not read silence as safety.", lines: failures },
    });
  }
  const unsent = [];
  for (const mail of mails) {
    try {
      await deliver(mail);
    } catch (err) {
      unsent.push(`sending "${mail.subject}": ${withoutAccount(err.message)}`);
    }
  }
  const problems = [...failures, ...unsent];
  if (problems.length > 0) throw new Error(`key watch: ${problems.join("; ")}`);
  return mails;
}
