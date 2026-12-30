// keys renew: the yearly roll of the pre-prod keys and the data key.
//
// The owner makes one key-making key that lasts a day (Account API Tokens Edit and nothing
// else, filtered to this computer's address) and pastes it at a hidden prompt. Every account
// key named `preprod-…` then gets the new end date and a new value, the value is asked to
// verify itself from this computer (the key watch and `audit-read` take a verify within 15 minutes
// of the roll, from the roll's address, as part of the renewal), its scope is compared with what it was,
// and it is written to GitHub over `gh`'s standard input. One key goes first and the others
// follow only when it proved out. A pasted key that was confirmed to be a key-making key is
// deleted at the end, also when the run fails; a signal that stops the process skips that.
//
// No value is printed, logged or put in an argument. The one value written anywhere but GitHub
// is the data token, into the keychain entry that already holds it.
//
// The date is set before the roll, so the value the roll answers is the final one and no old
// value is ever used: a lone verify of an old value would be mailed as a leak.
//
// Which repos hold which key comes from the key watch's settings file (`githubOwner`, `keys`),
// which the audit log and Cloudflare cannot say.

import { homedir } from "node:os";
import { join } from "node:path";
import {
  deleteAccountToken, getAccountToken, listAccountTokens, listPermissionGroups, rollAccountToken,
  updateAccountToken, verifyAccountToken, withoutAccount,
} from "./cloudflare.mjs";
import { DATA_KEY, KEY_PREFIX } from "./audit-read.mjs";
import { PREPROD, PREPROD_DATA, PREPROD_DATA_TOKEN_ACCOUNT, SHELL_WORKER, preprodTokenAccount } from "./env.mjs";
import {
  KEYCHAIN_SERVICE, ghEnvironmentExists, ghSecretNames, ghSetSecret, keychainDelete, keychainHas, keychainWrite,
} from "./local.mjs";

export const defaultKeysPath = () => join(homedir(), ".config", "portfolio-app", "key-watch.json");

const SECRET = "CLOUDFLARE_API_TOKEN";
const DAY = 86_400_000;
/** The key-making key is made to end the next day; a date is 00:00 UTC, so "tomorrow" is under two days away. */
const MAKER_LIFE = 2 * DAY;
const KEY_NAME = new RegExp(`^${KEY_PREFIX}[a-z0-9]+(-[a-z0-9]+)*$`);
/** What a Cloudflare key's value holds. Anything else never reaches a request header, whose error would quote it. */
const VALUE = /^[A-Za-z0-9._-]{20,}$/;
/** A new value can be refused for a moment after the roll; all tries fit well inside the watch's 15 minutes. */
const VERIFY_TRIES = 6;
const VERIFY_WAIT = 5000;
/** P3: permissions that reach live, reported by name when the key-making key may select them. */
const NOTABLE = ["Account API Tokens Write", "D1 Write", "Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "DNS Write"];
const DASHBOARD = "https://dash.cloudflare.com/?to=/:account/settings/api-tokens";

const DELETE_IF_MAKER = `If that was the key-making key, delete it now: ${DASHBOARD}`;

/** `githubOwner` and `keys` of the settings file; the rest of it is the key watch's. */
export function parseKeys(text, path) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, which holds addresses.
    throw new Error(`${path}: not valid JSON`);
  }
  const problems = [];
  const name = (n) => typeof n === "string" && /^[A-Za-z0-9._-]+$/.test(n);
  if (!/^[A-Za-z0-9-]+$/.test(raw?.githubOwner ?? "")) problems.push(`"githubOwner" must be the account that holds the app repos`);
  const keys = Object.entries(raw?.keys ?? {});
  if (keys.length === 0) problems.push(`"keys" must name each pre-prod key`);
  for (const [key, entry] of keys) {
    const environment = key === DATA_KEY ? PREPROD_DATA : PREPROD;
    if (!KEY_NAME.test(key) || !Array.isArray(entry?.repos) || entry.repos.length === 0 || !entry.repos.every(name) || entry.environment !== environment) {
      problems.push(`"keys"."${key}" must be a ${KEY_PREFIX}… name with "repos" and "environment": "${environment}"`);
    }
  }
  const holders = new Map();
  for (const [key, entry] of keys) {
    if (key === DATA_KEY || !Array.isArray(entry?.repos)) continue;
    for (const repo of new Set(entry.repos.map((r) => String(r).toLowerCase()))) {
      if (holders.has(repo)) problems.push(`"keys"."${holders.get(repo)}" and "keys"."${key}" both list "${repo}": its "${PREPROD}" ${SECRET} holds one key`);
      else holders.set(repo, key);
    }
  }
  if (problems.length > 0) throw new Error(`${path}:\n  - ${problems.join("\n  - ")}`);
  return new Map(keys.map(([key, entry]) => [key, { environment: entry.environment, repos: entry.repos.map((repo) => `${raw.githubOwner}/${repo}`) }]));
}

/** Every repo the file sends a key to has its environment, and `gh` may read it: asked before a key is pasted. */
function checkGithub(run, keys) {
  const problems = [];
  const dataRepos = new Set(keys.get(DATA_KEY)?.repos ?? []);
  for (const { environment, repos } of keys.values()) {
    for (const repo of repos) {
      if (!ghEnvironmentExists(run, repo, environment)) problems.push(`${repo} has no GitHub environment "${environment}" (bootstrap --env ${PREPROD} makes it)`);
      else ghSecretNames(run, repo, environment);
    }
  }
  for (const repo of new Set([...keys].filter(([key]) => key !== DATA_KEY).flatMap(([, k]) => k.repos))) {
    if (!dataRepos.has(repo) && ghEnvironmentExists(run, repo, PREPROD_DATA)) {
      problems.push(`${repo} has a "${PREPROD_DATA}" environment and "keys"."${DATA_KEY}" does not list it: it would keep the old data token`);
    }
  }
  if (problems.length > 0) throw new Error(`nothing was changed:\n  - ${problems.join("\n  - ")}`);
}

const groupIds = (policies) => (policies ?? []).flatMap((p) => (p.permission_groups ?? []).map((g) => g.id));
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])]));
  return value;
};

/** What a key may do, where from and since when: everything a roll must leave as it was. Policy ids are not part of it. */
export const scopeOf = (token) => JSON.stringify(sorted({
  name: token.name,
  policies: (token.policies ?? []).map((p) => ({ effect: p.effect, resources: p.resources, groups: (p.permission_groups ?? []).map((g) => g.id) })),
  condition: token.condition ?? {},
  not_before: token.not_before ?? null,
}));

const settingsFor = (token, expiresOn) => ({
  name: token.name,
  policies: token.policies.map((p) => ({ effect: p.effect, resources: p.resources, permission_groups: p.permission_groups.map((g) => ({ id: g.id })) })),
  status: "active",
  expires_on: expiresOn,
  ...(token.condition && Object.keys(token.condition).length > 0 ? { condition: token.condition } : {}),
  ...(token.not_before ? { not_before: token.not_before } : {}),
});

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const aYearAfter = (ms) => {
  const d = new Date(ms);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return Math.floor(d.getTime() / DAY) * DAY;
};

/**
 * The end date every key gets, as 00:00 UTC: a year after the date they end now, which is what
 * the reminder mail says. When that is not about a year from today (long overdue, or every key
 * already renewed), a year from today.
 */
export function newEnd(ends, now) {
  const year = aYearAfter(now);
  if (ends.length > 0) {
    const next = aYearAfter(Math.min(...ends));
    if (next >= year - 30 * DAY && next <= year + 14 * DAY) return next;
  }
  return year;
}

/**
 * Reads the pasted key. Answers `{ id, groups, problems }`; `isMaker` is true only for a key
 * that manages keys and nothing else, which is the only kind this command deletes.
 */
async function inspectMaker(cf, now) {
  const refused = (err) => err.status === 401 || err.status === 403;
  const unchecked = (err) => new Error(`the pasted key could not be checked (${err.message}). It was NOT deleted, and nothing was changed. Delete it now: ${DASHBOARD}`);
  let seen;
  try {
    seen = await verifyAccountToken(cf);
  } catch (err) {
    if (!refused(err)) throw unchecked(err);
    throw new Error(`Cloudflare did not accept the pasted key as one of this account's (${err.message}). Nothing was changed. ${DELETE_IF_MAKER}`);
  }
  let record;
  try {
    record = await getAccountToken(cf, seen.id);
  } catch (err) {
    if (!refused(err)) throw unchecked(err);
    throw new Error(`the pasted key cannot manage the account's keys (${err.message}): it is not the key-making key. It was left as it is and nothing was changed`);
  }
  let groups = [];
  let unread = null;
  try {
    groups = await listPermissionGroups(cf);
  } catch (err) {
    unread = err;
  }
  const names = new Map(groups.map((g) => [g.id, g.name]));
  const held = (record.policies ?? []).flatMap((p) => (p.permission_groups ?? []).map((g) => g.name ?? names.get(g.id) ?? null));
  if (unread && held.includes(null)) throw unchecked(unread);
  const isMaker = held.length > 0 && held.every((n) => /^(Account )?API Tokens (Read|Write|Edit)$/i.test(n)) && held.some((n) => /(Write|Edit)$/i.test(n)) && !String(record.name).startsWith(KEY_PREFIX);
  if (!isMaker) {
    throw new Error(`the pasted key is not a key-making key: it must hold Account API Tokens Edit and nothing else, and not be named ${KEY_PREFIX}…. It was left as it is and nothing was changed`);
  }
  const problems = [];
  if (unread) problems.push(`which permissions it may select could not be read (${unread.message})`);
  const ends = Date.parse(record.expires_on ?? "");
  if (seen.status !== "active") problems.push(`its status is "${seen.status}"`);
  if (!(ends <= now + MAKER_LIFE)) problems.push(record.expires_on ? `it ends on ${isoDay(ends)}, not by tomorrow` : "it has no end date");
  if (!(record.condition?.request_ip?.in?.length > 0)) problems.push("it is not limited to an address");
  return { id: seen.id, ends: record.expires_on, groups, problems };
}

/** P3, as far as Cloudflare says it: which permissions the key-making key may select. */
function reportP3(groups, keys, log) {
  const selectable = groups.filter((g) => g.is_selectable === true);
  const offered = new Set(selectable.map((g) => g.id));
  const notable = NOTABLE.filter((n) => selectable.some((g) => g.name === n));
  const held = new Set(keys.flatMap((k) => groupIds(k.record.policies)));
  const unoffered = [...held].filter((id) => !offered.has(id)).length;
  log(`The key-making key may select ${selectable.length} of ${groups.length} permission groups${notable.length > 0 ? `, among them ${notable.join(", ")}` : ", none of the live-reaching ones looked for"}.`);
  log(`Of the ${held.size} permission groups the pre-prod keys hold, ${unoffered} are not among those it may select.`);
}

/** The account's `preprod-` keys with their records, the one to roll first first and the data token last. */
async function readKeys(cf, mapped, makerId) {
  const found = (await listAccountTokens(cf)).filter((t) => t.id !== makerId && String(t.name).startsWith(KEY_PREFIX));
  const problems = [];
  if (found.length === 0) problems.push(`the account has no key named ${KEY_PREFIX}…`);
  const names = found.map((t) => t.name);
  for (const name of new Set(names.filter((n, i) => names.indexOf(n) !== i))) problems.push(`two keys are named ${name}: which one GitHub holds cannot be told; delete the unused one`);
  for (const name of new Set(names)) {
    if (!mapped.has(name)) problems.push(`the settings file does not say which repo holds ${name}: add it under "keys"`);
  }
  const keys = [];
  if (problems.length === 0) {
    for (const { id, name } of found) {
      const record = await getAccountToken(cf, id);
      if (record.name !== name) problems.push(`Cloudflare's record of ${name} carries another name`);
      else if (record.status === "disabled") problems.push(`${name} is disabled; this command does not enable a key: enable or delete it first`);
      else if (!record.policies?.length) problems.push(`Cloudflare's record of ${name} lists no policy, so its scope cannot be kept`);
      keys.push({ id, name, record, ...mapped.get(name) });
    }
  }
  if (problems.length > 0) throw new Error(`nothing was rolled:\n  - ${problems.join("\n  - ")}`);
  const rank = (k) => (k.name === DATA_KEY ? 2 : k.name === `${KEY_PREFIX}${SHELL_WORKER}` ? 0 : 1);
  return keys.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Asks the new value to verify itself, from this computer, until Cloudflare takes it. */
async function verifyNew(cf, sleep) {
  for (let tries = 1; ; tries++) {
    try {
      return await verifyAccountToken(cf);
    } catch (err) {
      if (tries >= VERIFY_TRIES) throw err;
      await sleep(VERIFY_WAIT);
    }
  }
}

const keychain = (account) => `keychain ${KEYCHAIN_SERVICE}/${account}`;

/** One key: date, roll, prove, write. Throws with a line that says where the key was left. */
async function renewKey(deps, maker, key, expiresOn, secrets) {
  const { run, log, sleep } = deps;
  try {
    await updateAccountToken(maker, key.id, settingsFor(key.record, expiresOn));
  } catch (err) {
    throw new Error(`its end date could not be set (${err.message}). It was not rolled: GitHub's copy still works until its old end date`);
  }
  let value;
  try {
    value = await rollAccountToken(maker, key.id);
  } catch (err) {
    throw new Error(`the roll failed (${err.message}). If Cloudflare did roll it, GitHub's copy no longer works: run this again`);
  }
  if (typeof value !== "string" || !VALUE.test(value)) throw new Error("rolled, but Cloudflare's answer held no value in the expected form. GitHub's copy no longer works: run this again");
  secrets.add(value);

  const dead = "Nothing was written to GitHub, so its copy no longer works";
  let seen;
  let record;
  try {
    seen = await verifyNew({ ...maker, token: value }, sleep);
    record = await getAccountToken(maker, key.id);
  } catch (err) {
    throw new Error(`rolled, but the new value could not be checked (${err.message}). ${dead}: run this again`);
  }
  const wrong = [];
  if (seen.id !== key.id) wrong.push("the new value verifies as another key");
  if (seen.status !== "active") wrong.push(`its status is "${seen.status}"`);
  for (const ends of [seen.expires_on, record.expires_on]) {
    if (Date.parse(ends ?? "") !== Date.parse(expiresOn)) wrong.push(`its end date is ${ends ?? "none"}, not ${expiresOn}`);
  }
  if (scopeOf(record) !== scopeOf(key.record)) wrong.push("its permissions, resources or conditions are not what they were");
  if (wrong.length > 0) throw new Error(`rolled, but not as expected: ${[...new Set(wrong)].join("; ")}. ${dead}. Look at the key in ${DASHBOARD} before running this again`);

  const failed = [];
  const data = key.name === DATA_KEY;
  // The keychain first: it is what a later bootstrap would set over GitHub's secret.
  if (data && keychainHas(run, PREPROD_DATA_TOKEN_ACCOUNT)) {
    try {
      keychainWrite(run, PREPROD_DATA_TOKEN_ACCOUNT, value);
    } catch {
      // The command's own message is not repeated: it was given the value.
      failed.push(`${keychain(PREPROD_DATA_TOKEN_ACCOUNT)} still holds the old value: delete that entry, or the next bootstrap sets the old value over the new`);
    }
  }
  const written = [];
  for (const repo of key.repos) {
    try {
      ghSetSecret(run, repo, SECRET, value, key.environment);
      written.push(repo);
    } catch (err) {
      failed.push(err.message);
    }
    // An app's token still waiting in the keychain is now the dead one.
    const account = preprodTokenAccount(repo);
    if (!data && keychainHas(run, account)) {
      try {
        keychainDelete(run, account);
      } catch (err) {
        failed.push(`${err.message}: delete it by hand, or the next bootstrap sets the old value`);
      }
    }
  }
  if (failed.length > 0) throw new Error(`rolled and checked, but not written everywhere: ${failed.join("; ")}${written.length > 0 ? `. Written to ${written.join(", ")}` : ""}. Run this again`);
  log(`OK ${key.name}: rolled, ends ${expiresOn.slice(0, 10)}, verified, scope unchanged, ${SECRET} written to ${written.join(", ")} (${key.environment})`);
}

async function renewAll(deps, cf, maker, mapped, secrets) {
  const { log, now } = deps;
  const keys = await readKeys(cf, mapped, maker.id);
  reportP3(maker.groups, keys, log);
  const end = newEnd(keys.map((k) => Date.parse(k.record.expires_on ?? "")).filter(Number.isFinite), now());
  const expiresOn = `${isoDay(end)}T00:00:00Z`;
  for (const name of mapped.keys()) {
    if (!keys.some((k) => k.name === name)) log(`! the settings file names ${name}, and the account has no such key`);
  }
  log(`renewing ${keys.map((k) => k.name).join(", ")} to end on ${isoDay(end)}; ${keys[0].name} goes first`);
  for (const [i, key] of keys.entries()) {
    try {
      await renewKey(deps, cf, key, expiresOn, secrets);
    } catch (err) {
      log(`NOT OK ${key.name}: ${err.message}`);
      for (const rest of keys.slice(i + 1)) log(`NOT DONE ${rest.name}: not touched`);
      return false;
    }
  }
  return true;
}

/**
 * `deps = { fetch, run, log, sleep, now, prompt }`, `opts = { accountId, keys }`, `keys` as
 * parseKeys answers. Returns the exit code.
 */
export async function renewKeys(deps, { accountId, keys }) {
  const { fetch, run, log, now, prompt } = deps;
  checkGithub(run, keys);
  const token = await prompt("Paste the key-making key (nothing is shown), then press Return: ");
  if (!VALUE.test(token)) throw new Error(`that is not a Cloudflare key's value. Nothing was changed. ${DELETE_IF_MAKER}`);
  const secrets = new Set([token]);
  // Errors are logged here and not by the caller: they can name the account, and are not to hold a key.
  const scrub = (text) => [...secrets].reduce((t, s) => t.split(s).join("<key>"), withoutAccount(text));
  const safe = { ...deps, log: (line) => log(scrub(line)) };
  const cf = { fetch, accountId, token };
  let maker = null;
  let ok = false;
  try {
    maker = await inspectMaker(cf, now());
    if (maker.problems.length > 0) {
      safe.log(`NOT OK the key-making key: ${maker.problems.join("; ")}. Nothing was rolled`);
    } else {
      ok = await renewAll(safe, cf, maker, keys, secrets);
    }
  } catch (err) {
    safe.log(`NOT OK ${err.message}`);
  } finally {
    if (maker) {
      try {
        await deleteAccountToken(cf, maker.id);
        safe.log("OK the key-making key is deleted");
      } catch (err) {
        ok = false;
        safe.log(`NOT OK the key-making key was NOT deleted (${err.message}). Delete it now: ${DASHBOARD}${maker.ends ? ` (it ends on its own at ${maker.ends})` : ""}`);
      }
    }
  }
  if (!ok) log(maker ? "not finished: make a new key-making key and run this again; keys already renewed are renewed again" : "not finished");
  return ok ? 0 : 1;
}
