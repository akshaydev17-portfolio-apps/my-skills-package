// An app's switch store: one Workers KV namespace for each environment. This file is every
// call the tool makes to it through Cloudflare's API. Workers read the store through their
// FLAGS binding instead (see ../../reader/flags-provider.mjs).
//
// API shape (the API reference, read 2026-12-29; see README "Research notes"):
//   namespaces   GET/POST /accounts/{id}/storage/kv/namespaces — `{ id, title }`; POST takes
//                `{ title }` and answers 400 when the title is taken
//   one value    GET /accounts/{id}/storage/kv/namespaces/{ns}/values/{key} — the raw value,
//                not an envelope. A key that does not exist is taken to be a 404 (not stated on
//                the page, not verified against this account)
//   many values  PUT /accounts/{id}/storage/kv/namespaces/{ns}/bulk — `[{ key, value }]`, up
//                to 10,000; answers `{ successful_key_count, unsuccessful_keys }`
//   keys         GET /accounts/{id}/storage/kv/namespaces/{ns}/keys?prefix=&cursor=&limit=
//
// What is in a store:
//   state            the one document Workers read: `{ version, flags: { <name>: { on, since, entry } }, updated }`
//   release-notes    what the app's release-notes page serves: released features and approved notes only
//   releases         the release record: every release in order, its version and notes, which one is live, and the lines from before versions (release-record.mjs)
//   log/<when>-<id>  one entry for each flip, release, rollback, restore, recorded or withdrawn note and recorded check; written once and never changed
//   checks/<commit>  pre-prod's store only: the checks recorded for that commit, and which switches were on (flags-checks.mjs)
//   versions/<key>/<entry>~<after>   a copy of `state`, `release-notes`, `releases` or `checks/<commit>` as log entry <entry> wrote it; written once (flags-docs.mjs)
//   versions/<key>/<entry>~lost~<by> that the write of <entry> to that key is not in it, and that the command of entry <by> went on knowing so
//
// A key that is overwritten can be read as it was before its last write, for a minute or more
// (README "Research notes", "What a read of the store may be"). No command reads one of the
// four documents with `readKey` alone: flags-docs.mjs reads them.
//
// The store is not the app's database and not part of a Worker version, so neither a
// database restore nor a rollback of a Worker changes a switch or loses the log.

import { PREPROD, PREPROD_SUFFIX } from "./env.mjs";

export { STATE_KEY, NOTES_KEY } from "../../reader/flags-provider.mjs";
export const RELEASES_KEY = "releases";
export const LOG_PREFIX = "log/";
export const CHECKS_PREFIX = "checks/";
/** The binding every Worker of an app reads its switches through. */
export const FLAGS_BINDING = "FLAGS";
/** The API-token permission the store needs, as Cloudflare's dashboard names it. */
export const KV_PERMISSION = "Workers KV Storage: Edit";

const API = "https://api.cloudflare.com/client/v4";

/** The name of `repo`'s switch store in an environment: `<repo>-flags`, `<repo>-flags-preprod`. */
export const storeName = (repo, environment) => `${repo.split("/").pop()}-flags${environment === PREPROD ? PREPROD_SUFFIX : ""}`;

/** One API call. Errors carry the method, the path without the account id, and Cloudflare's own words; never a header. */
async function kvFetch(cf, method, path, { body, raw = false } = {}) {
  const shown = `${method} ${path.split("?")[0]}`;
  const res = await cf.fetch(`${API}/accounts/${cf.accountId}/storage/kv${path}`, {
    method,
    headers: { Authorization: `Bearer ${cf.token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw && res.ok) return { text: await res.text() };
  let json = null;
  try {
    json = await res.json();
  } catch {
    // A body that is not JSON is reported by its status below.
  }
  if (!res.ok || !json?.success) {
    const detail = json?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${res.status}`;
    throw Object.assign(new Error(`Cloudflare ${shown} (key-value store) failed — ${detail}`.split(cf.accountId).join("<account>")), { status: res.status });
  }
  return json;
}

const refused = (err) => err.status === 401 || err.status === 403;

/** Says which token lacks the permission, when that is why a call failed; any other error is passed on. */
export function permissionError(err, { token, doing }) {
  if (!refused(err)) return err;
  return Object.assign(new Error(`the ${token} may not ${doing} — add "${KV_PERMISSION}" to it; see the README's keychain table`), { status: err.status, permission: true });
}

/** Every key-value namespace of the account, as `{ id, title }`. */
export async function listStores(cf) {
  const stores = [];
  for (let page = 1; ; page++) {
    const json = await kvFetch(cf, "GET", `/namespaces?per_page=100&page=${page}`);
    const batch = json.result ?? [];
    stores.push(...batch.map(({ id, title }) => ({ id, title })));
    const info = json.result_info ?? {};
    const pages = info.total_pages ?? (info.total_count && info.per_page ? Math.ceil(info.total_count / info.per_page) : page);
    if (batch.length === 0 || page >= pages) return stores;
  }
}

export async function createStore(cf, title) {
  const json = await kvFetch(cf, "POST", "/namespaces", { body: { title } });
  return { id: json.result.id, title: json.result.title };
}

/** The JSON under `key`, or null when the key does not exist. */
export async function readKey(cf, storeId, key) {
  let text;
  try {
    ({ text } = await kvFetch(cf, "GET", `/namespaces/${storeId}/values/${encodeURIComponent(key)}`, { raw: true }));
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`the store's "${key}" is not JSON; it was written by something other than this tool`);
  }
}

/** What `key` holds, as the text the store has, or null when the key does not exist. */
export async function readText(cf, storeId, key) {
  try {
    return (await kvFetch(cf, "GET", `/namespaces/${storeId}/values/${encodeURIComponent(key)}`, { raw: true })).text;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/** Writes every `{ key, value }` in one request, each value as JSON. Throws when any key was not written. */
export async function writeKeys(cf, storeId, pairs) {
  await writeTexts(cf, storeId, pairs.map(({ key, value }) => ({ key, value: JSON.stringify(value) })));
}

/** As writeKeys, with each value already the text to store. */
export async function writeTexts(cf, storeId, pairs) {
  const json = await kvFetch(cf, "PUT", `/namespaces/${storeId}/bulk`, { body: pairs });
  const failed = json.result?.unsuccessful_keys ?? [];
  if (failed.length > 0) throw new Error(`the store did not take ${failed.map((k) => `"${k}"`).join(", ")}; nothing else is known to be wrong — run "flags status" and repeat the command`);
}

/** Every key name starting with `prefix`, in the store's (alphabetical) order. */
export async function listKeys(cf, storeId, prefix) {
  const names = [];
  for (let cursor = ""; ;) {
    const qs = new URLSearchParams({ prefix, limit: "1000", ...(cursor ? { cursor } : {}) });
    const json = await kvFetch(cf, "GET", `/namespaces/${storeId}/keys?${qs}`);
    names.push(...(json.result ?? []).map((k) => k.name));
    cursor = json.result_info?.cursor ?? "";
    if (!cursor) return names;
  }
}
