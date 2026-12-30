// One run of the key watch: read, check, and hand each mail to `deliver`. A check that cannot
// be made is itself mailed, and the others still run.

import { LOG_LAG, READ_BACK, DAILY_HOUR, DATA_ENVIRONMENT, addressRanges, backupMails, leakFindings, leakMails, renewalMails } from "./checks.mjs";
import { KEY_PREFIX, readLog } from "../lib/audit-read.mjs";
import { bucketNames, environmentJobs, runnerRanges } from "./sources.mjs";
import { listAccountTokens, withoutAccount } from "../lib/cloudflare.mjs";

export const BUCKET = "site-settings-backup";
/** The name of the token whose id the S3 list call signs with. */
export const BACKUP_TOKEN_NAME = "backup-watch";

/**
 * `settings` is `{ githubOwner, keys: { <token name>: { repos, environment, d1 } }, stores, retired }`.
 * `deps` is `{ cf, fetch, now, githubToken, backupToken, deliver, listAuditLogs, allowed }`.
 */
export async function run(settings, deps) {
  const { cf, fetch, now, githubToken, deliver } = deps;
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

  // A pre-prod key the settings do not name has no job that accounts for it: every call is reported.
  const settingsOf = (name) => settings.keys[name]
    ?? { repos: [], environment: name === DATA_ENVIRONMENT ? DATA_ENVIRONMENT : "preprod" };

  let tokens = null;
  const tokenList = async () => (tokens ??= await listAccountTokens(cf));
  const watched = async () => new Map((await tokenList())
    .filter((t) => t.name.startsWith(KEY_PREFIX))
    .map((t) => [t.id, { name: t.name, ...settingsOf(t.name), expires: t.expires_on ? Date.parse(t.expires_on) : null }]));

  await check("the leak check", async () => {
    const keys = await watched();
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
    const jobs = [];
    const asked = new Set();
    for (const key of keys.values()) {
      for (const repo of key.repos) {
        const at = `${repo}\n${key.environment}`;
        if (asked.has(at)) continue;
        asked.add(at);
        jobs.push(...await environmentJobs(fetch, githubToken, { owner, repo, environment: key.environment, since, now }));
      }
    }
    const fromGitHub = addressRanges(await runnerRanges(fetch, githubToken));
    return leakMails({ findings: leakFindings({ records, log, keys, jobs, fromGitHub, allowed: deps.allowed }), keys, owner });
  });

  if (new Date(now).getUTCHours() === DAILY_HOUR) {
    await check("the renewal check", async () => renewalMails({ keys: await watched(), now, owner, settingsKeys: settings.keys }));
    await check("the backup check", async () => {
      const id = (await tokenList()).find((t) => t.name === BACKUP_TOKEN_NAME)?.id;
      if (!id) throw new Error(`no account token is named ${BACKUP_TOKEN_NAME}`);
      const names = await bucketNames(fetch, { accountId: cf.accountId, bucket: BUCKET, tokenId: id, token: deps.backupToken, now });
      return backupMails({ names, stores: settings.stores, retired: settings.retired, now });
    });
  }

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
