// audit-read: which calls the pre-prod tokens made, from Cloudflare's audit log.
//
// A pre-prod token is held by a repo's GitHub environment and by nothing else, so a call it
// made that no deploy job makes means somebody else holds it. Cloudflare has no alert for
// that; the log records a call with the token's id, the caller's address, the method and the
// path. The fleet reads it daily. It is detection: it stops nothing.
//
// Real records (read 2026-12-30) carry `actor.token.id` and often no `actor.token.name`, so a
// call is matched by id against the account's token list. A user's own tokens are not in that
// list; the pre-prod tokens are account-owned and are.
//
// The tokens are known by name. `preprod-data` may call the account's D1 paths and the
// analytics endpoint. `preprod-<app>` may call its own `<app>…-preprod` Workers, read the
// Access layout and read the zone and its routes; one named with `--d1-key` may also call
// what `preprod-data` may (the Election Atlas, until its deploy job is split). Any of them may
// verify itself within 15 minutes of its own roll, from the roll's address (`keys renew`).
// Every other call by a `preprod-` token is reported, refused or not.

import { listAccountTokens, listAuditLogs } from "./cloudflare.mjs";

export const KEY_PREFIX = "preprod-";
export const DATA_KEY = "preprod-data";

const ACCOUNT = "/accounts/[^/]+";
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The path of a logged call, without scheme, host, `/client/v4` or query. */
export const logPath = (uri) => String(uri ?? "").replace(/^https?:\/\/[^/]+/, "").replace(/^\/client\/v4/, "").split("?")[0].replace(/\/+$/, "");

/** Whether the token named `key` is one a deploy job's call of `method` on `path` may come from. */
export function withinRule(key, method, path, { d1Keys = [] } = {}) {
  const read = method === "GET";
  const at = (pattern) => new RegExp(`^${pattern}$`).test(path);
  const database = at(`${ACCOUNT}/d1/.*`) || at("/graphql");
  if (key === DATA_KEY) return database;
  if (database && d1Keys.includes(key)) return true;
  const app = escaped(key.slice(KEY_PREFIX.length));
  if (at(`${ACCOUNT}/workers/(scripts|services|workers)/${app}(-[a-z0-9]+)*-preprod(/.*)?`)) return true;
  if (!read) return false;
  return at(`${ACCOUNT}/access/(apps|policies|service_tokens)(/.*)?`) || at("/zones") || at("/zones/[^/]+/workers/routes");
}

const ROLL_VERIFY_WINDOW = 15 * 60_000;

/**
 * Whether `record` is a token asking to verify itself within 15 minutes after the log shows its
 * own value rolled (answer 200), from the address that rolled it. `records` is the log.
 */
export function verifiesOwnRoll(record, records) {
  const id = record.actor?.token?.id;
  const ip = record.actor?.ip_address;
  const method = (r) => String(r.raw?.method ?? "").toUpperCase();
  if (!id || !ip || method(record) !== "GET" || !new RegExp(`^${ACCOUNT}/tokens/verify$`).test(logPath(record.raw?.uri))) return false;
  const rolled = new RegExp(`^${ACCOUNT}/tokens/${escaped(id)}/value$`);
  return records.some((roll) => {
    const after = Date.parse(record.action?.time ?? "") - Date.parse(roll.action?.time ?? "");
    return method(roll) === "PUT" && rolled.test(logPath(roll.raw?.uri)) && Number(roll.raw?.status_code) === 200 &&
      roll.actor?.ip_address === ip && after >= 0 && after <= ROLL_VERIFY_WINDOW;
  });
}

/**
 * The log from `since` to `before` (RFC 3339): `judged` is its records from `since` on, and `log`
 * also holds those of the 15 minutes before, so a roll there still accounts for its verify.
 * `list` is `listAuditLogs`.
 */
export async function readLog(list, cf, { since, before }) {
  const from = Date.parse(since);
  const earlier = new Date(from - ROLL_VERIFY_WINDOW).toISOString().replace(/\.\d{3}Z$/, "Z");
  const log = await list(cf, { since: earlier, before });
  return { log, judged: log.filter((r) => !(Date.parse(r.action?.time) < from)) };
}

const hidden = (path) => path.replace(/^\/accounts\/[^/]+/, "/accounts/<account>");

/**
 * Reads the account's tokens and the log from `since` to `before` (RFC 3339) and returns
 * `{ ok, total, keys: { name: calls }, unidentified, unlisted, known, findings: [{ key, method, path, status, ip, first, count }] }`.
 * `unidentified` counts API-token calls with no token id: which token that was cannot be told,
 * so the read is not clean. `unlisted` counts calls of tokens that are neither in the list nor
 * named by the record (a user's own, or one deleted since); `known` is how many tokens of the
 * list are named `preprod-…`: with none, nothing was checked and the read is not clean.
 */
export async function auditRead(cf, { since, before, d1Keys = [] }) {
  let tokens;
  try {
    tokens = await listAccountTokens(cf);
  } catch (err) {
    if (err.status !== 401 && err.status !== 403) throw err;
    throw new Error(`${err.message}. audit-read matches calls by token id and needs the account's token list: run it with a read-only token that has Account API Tokens Read and Audit Logs Read, in CLOUDFLARE_API_TOKEN`);
  }
  const names = new Map(tokens.map((t) => [t.id, t.name]));
  const { log, judged } = await readLog(listAuditLogs, cf, { since, before });
  const keys = {};
  let unidentified = 0;
  let unlisted = 0;
  const findings = new Map();
  for (const record of judged) {
    const id = record.actor?.token?.id;
    if (!id) {
      if (record.actor?.context === "api_token") unidentified += 1;
      continue;
    }
    const key = names.get(id) ?? record.actor.token.name;
    if (!key) {
      unlisted += 1;
      continue;
    }
    if (!key.startsWith(KEY_PREFIX)) continue;
    keys[key] = (keys[key] ?? 0) + 1;
    const method = String(record.raw?.method ?? "").toUpperCase();
    const path = logPath(record.raw?.uri);
    if (withinRule(key, method, path, { d1Keys }) || verifiesOwnRoll(record, log)) continue;
    const found = { key, method, path: hidden(path), status: record.raw?.status_code ?? null, ip: record.actor.ip_address ?? null };
    const same = JSON.stringify(found);
    const time = record.action?.time ?? null;
    const seen = findings.get(same);
    if (seen) {
      seen.count += 1;
      if (time && (!seen.first || time < seen.first)) seen.first = time;
    } else {
      findings.set(same, { ...found, first: time, count: 1 });
    }
  }
  const known = [...names.values()].filter((name) => name?.startsWith(KEY_PREFIX)).length;
  return { ok: findings.size === 0 && unidentified === 0 && known > 0, total: judged.length, keys, unidentified, unlisted, known, findings: [...findings.values()] };
}

export function formatAuditRead({ ok, total, keys, unidentified, unlisted, known, findings }, { since, before }) {
  const lines = [`audit log from ${since} to ${before}: ${total} call(s)`];
  const names = Object.keys(keys).sort();
  lines.push(names.length > 0 ? `by pre-prod tokens: ${names.map((n) => `${n} ${keys[n]}`).join(", ")}` : `no call by a token named ${KEY_PREFIX}…`);
  for (const f of findings) {
    lines.push(`✗ ${f.key} called ${f.method} ${f.path} (answer ${f.status ?? "unknown"}) from ${f.ip ?? "an unknown address"}${f.first ? `, first at ${f.first}` : ""}${f.count > 1 ? `, ${f.count} times` : ""}`);
  }
  if (unidentified > 0) lines.push(`✗ ${unidentified} call(s) were made with an API token the log gives no id for, so whether a pre-prod token made them is not known`);
  if (known === 0) lines.push(`✗ nothing was checked by token id: the account's token list holds no token named ${KEY_PREFIX}…`);
  if (unlisted > 0) lines.push(`· ${unlisted} call(s) by tokens that are not the account's (a user's own, or deleted since) and that the log does not name were not checked`);
  if (ok) lines.push("no pre-prod token called anything outside its rule");
  if (findings.length > 0 || unidentified > 0) lines.push("a pre-prod token did what no deploy job does, or could not be told apart: roll that token in the Cloudflare dashboard if you cannot account for the call, then run check-bindings for every app");
  return lines.join("\n");
}
