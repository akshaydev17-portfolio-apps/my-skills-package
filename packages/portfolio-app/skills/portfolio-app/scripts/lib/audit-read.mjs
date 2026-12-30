// audit-read: which calls the pre-prod tokens made, from Cloudflare's audit log.
//
// A pre-prod token is held by a repo's GitHub environment and by nothing else, so a call it
// made that no deploy job makes means somebody else holds it. Cloudflare has no alert for
// that; the log records every call with the token's name, the caller's address, the method
// and the path. The fleet reads it daily. It is detection: it stops nothing.
//
// The tokens are known by name. `preprod-data` may call the account's D1 paths and the
// analytics endpoint. `preprod-<app>` may call its own `<app>…-preprod` Workers, read the
// Access layout and read the zone and its routes; one named with `--d1-key` may also call
// what `preprod-data` may (the Election Atlas, until its deploy job is split). Every token
// may ask to verify itself. Every other call by a `preprod-` token is reported, refused or not.

import { listAuditLogs } from "./cloudflare.mjs";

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
  if (read && at(`${ACCOUNT}/tokens/verify`)) return true;
  const database = at(`${ACCOUNT}/d1/.*`) || at("/graphql");
  if (key === DATA_KEY) return database;
  if (database && d1Keys.includes(key)) return true;
  const app = escaped(key.slice(KEY_PREFIX.length));
  if (at(`${ACCOUNT}/workers/(scripts|services|workers)/${app}(-[a-z0-9]+)*-preprod(/.*)?`)) return true;
  if (!read) return false;
  return at(`${ACCOUNT}/access/(apps|policies|service_tokens)(/.*)?`) || at("/zones") || at("/zones/[^/]+/workers/routes");
}

const hidden = (path) => path.replace(/^\/accounts\/[^/]+/, "/accounts/<account>");

/**
 * Reads the log from `since` to `before` (RFC 3339) and returns
 * `{ ok, total, keys: { name: calls }, unnamed, findings: [{ key, method, path, status, ip, first, count }] }`.
 * `unnamed` counts calls made with an API token the log gives no name for: which token that
 * was cannot be told, so the read is not clean.
 */
export async function auditRead(cf, { since, before, d1Keys = [] }) {
  const records = await listAuditLogs(cf, { since, before });
  const keys = {};
  let unnamed = 0;
  const findings = new Map();
  for (const record of records) {
    if (record.actor?.context !== "api_token") continue;
    const key = record.actor.token_name;
    if (!key) {
      unnamed += 1;
      continue;
    }
    if (!key.startsWith(KEY_PREFIX)) continue;
    keys[key] = (keys[key] ?? 0) + 1;
    const method = String(record.raw?.method ?? "").toUpperCase();
    const path = logPath(record.raw?.uri);
    if (withinRule(key, method, path, { d1Keys })) continue;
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
  return { ok: findings.size === 0 && unnamed === 0, total: records.length, keys, unnamed, findings: [...findings.values()] };
}

export function formatAuditRead({ ok, total, keys, unnamed, findings }, { since, before }) {
  const lines = [`audit log from ${since} to ${before}: ${total} call(s)`];
  const names = Object.keys(keys).sort();
  lines.push(names.length > 0 ? `by pre-prod tokens: ${names.map((n) => `${n} ${keys[n]}`).join(", ")}` : `no call by a token named ${KEY_PREFIX}…`);
  for (const f of findings) {
    lines.push(`✗ ${f.key} called ${f.method} ${f.path} (answer ${f.status ?? "unknown"}) from ${f.ip ?? "an unknown address"}${f.first ? `, first at ${f.first}` : ""}${f.count > 1 ? `, ${f.count} times` : ""}`);
  }
  if (unnamed > 0) lines.push(`✗ ${unnamed} call(s) were made with an API token the log names no name for, so whether a pre-prod token made them is not known`);
  lines.push(ok ? "no pre-prod token called anything outside its rule"
    : "a pre-prod token did what no deploy job does, or could not be told apart: roll that token in the Cloudflare dashboard if you cannot account for the call, then run check-bindings for every app");
  return lines.join("\n");
}
