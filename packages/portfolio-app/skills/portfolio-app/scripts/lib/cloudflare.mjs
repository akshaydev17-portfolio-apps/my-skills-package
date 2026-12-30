// Cloudflare v4 API calls for the resources bootstrap manages: Access (reusable
// policies + self-hosted apps), D1 databases, R2 buckets and Worker routes. Every
// function takes `cf` —
// `{ fetch, token, accountId }` — explicitly, so tests stub `fetch` and nothing else.
//
// The token goes into the Authorization header and nowhere else: errors carry the
// method, path and Cloudflare's own error messages, never request headers.
//
// API shape (read 2026-10-31, see README "Research notes"):
//   reusable policies  GET/POST /accounts/{id}/access/policies — `decision` is allow or
//                      bypass here; Everyone is the include rule `{ everyone: {} }`
//   applications       GET/POST /accounts/{id}/access/apps  — `destinations` supersedes
//                      the deprecated `self_hosted_domains`; `policies: [{ id, precedence }]`
//                      links reusable policies, and reusable + inline are mutually exclusive.
//                      GET/PUT /accounts/{id}/access/apps/{app_id} reads one app and
//                      replaces it: PUT takes the app's full settings, not a patch.
//   D1                 GET/POST /accounts/{id}/d1/database
//   R2                 GET /accounts/{id}/r2/buckets/{name}, POST /accounts/{id}/r2/buckets
//   zones              GET /zones?name=<domain>
//   Worker routes      GET/POST /zones/{zone_id}/workers/routes — `{ pattern, script }`;
//                      DELETE /zones/{zone_id}/workers/routes/{route_id}
//   check-bindings     GET …/scripts/{name}/settings (`bindings`), GET /accounts/{id}/workers/domains,
//                      GET /zones (API schema, read 2026-12-30)
//   audit log          GET /accounts/{id}/logs/audit?since=&before=&limit=&cursor= — `actor.token.id`,
//                      `actor.token.name` (often absent), `actor.ip_address`, `action.time` (real
//                      records, 2026-12-30); `raw.method`, `raw.uri`, `raw.status_code` (API schema)
//   account tokens     GET /accounts/{id}/tokens — `[{ id, name }]`
//   keys renew         GET/PUT/DELETE /accounts/{id}/tokens/{token_id} (PUT replaces: `name` and `policies`
//                      required), PUT …/tokens/{token_id}/value rolls and answers the new value,
//                      GET …/tokens/verify → `{ id, status, expires_on }`, GET …/tokens/permission_groups
//                      → `[{ id, name, is_selectable }]` (API schema, read 2026-12-30; nothing run)
//   Worker scripts     GET /accounts/{id}/workers/scripts — a route can only name a
//                      deployed script (creating one for a missing script is refused)

const API = "https://api.cloudflare.com/client/v4";

/** An API error names the path it failed on, and the path of an account call holds the account id: this is the message without it. */
export const withoutAccount = (message) => String(message).replace(/\/accounts\/[0-9a-f]{32}/g, "/accounts/<account>");

export async function cfRequest(cf, method, path, body) {
  // A form (a Worker upload) is sent as it is: fetch writes its multipart Content-Type, boundary included.
  const form = typeof FormData !== "undefined" && body instanceof FormData;
  const res = await cf.fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cf.token}`, ...(form ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // A non-JSON body is reported by status below.
  }
  if (!res.ok || !json?.success) {
    const detail = json?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${res.status}`;
    // `status` lets callers tell "not found" and "not allowed" apart from other failures.
    throw Object.assign(new Error(`Cloudflare ${method} ${path.split("?")[0]} failed — ${detail}`), { status: res.status });
  }
  return json;
}

/** Every page of a list endpoint. Stops on the last page or an empty one. */
export async function cfListAll(cf, path, params = {}) {
  const items = [];
  for (let page = 1; ; page++) {
    const qs = new URLSearchParams({ ...params, page: String(page) });
    const json = await cfRequest(cf, "GET", `${path}?${qs}`);
    const batch = json.result ?? [];
    items.push(...batch);
    const info = json.result_info ?? {};
    const totalPages =
      info.total_pages ?? (info.total_count && info.per_page ? Math.ceil(info.total_count / info.per_page) : page);
    if (batch.length === 0 || page >= totalPages) return items;
  }
}

export const policyEmails = (policy) =>
  (policy.include ?? []).filter((rule) => rule.email?.email).map((rule) => rule.email.email);

export const listAccessPolicies = (cf) => cfListAll(cf, `/accounts/${cf.accountId}/access/policies`, { per_page: "1000" });
export const listAccessApps = (cf) => cfListAll(cf, `/accounts/${cf.accountId}/access/apps`, { per_page: "1000" });

export const pickReusablePolicy = (policies, name) => policies.find((p) => p.name === name && p.reusable !== false) ?? null;

/** `include` is a list of Access rules, such as `{ email: { email } }` or `{ everyone: {} }`. */
export async function createReusablePolicy(cf, { name, decision, include }) {
  const json = await cfRequest(cf, "POST", `/accounts/${cf.accountId}/access/policies`, { name, decision, include });
  return json.result;
}

/** A policy that lets anyone through without signing in: Bypass, Everyone, nothing narrower. */
export function isBypassEveryone(policy) {
  return policy?.decision === "bypass" &&
    (policy.include ?? []).some((rule) => rule.everyone) &&
    (policy.require ?? []).length === 0 && (policy.exclude ?? []).length === 0;
}

/**
 * An app's policies as full objects. The apps list carries them inline; a reference
 * with only an id is looked up in the account's policy list.
 */
export function appPolicies(app, policies) {
  return (app.policies ?? []).map((ref) => (ref.decision ? ref : policies.find((p) => p.id === ref.id) ?? ref));
}

/** The URIs an app guards, whichever field it was created with. */
export function appUris(app) {
  const fromDestinations = (app.destinations ?? []).map((d) => d.uri).filter(Boolean);
  if (fromDestinations.length > 0) return fromDestinations;
  return app.self_hosted_domains?.length ? app.self_hosted_domains : app.domain ? [app.domain] : [];
}

/** Apps guarding any of `uris`, so an exact match and a partial overlap are both visible. */
export async function findAppsTouching(cf, uris) {
  const apps = await listAccessApps(cf);
  return apps.filter((app) => appUris(app).some((uri) => uris.includes(uri)));
}

export async function createSelfHostedApp(cf, { name, uris, policyId }) {
  const json = await cfRequest(cf, "POST", `/accounts/${cf.accountId}/access/apps`, {
    name,
    type: "self_hosted",
    domain: uris[0],
    destinations: uris.map((uri) => ({ type: "public", uri })),
    policies: [{ id: policyId, precedence: 1 }],
    session_duration: "24h",
  });
  return json.result;
}

export async function getAccessApp(cf, appId) {
  return (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/access/apps/${encodeURIComponent(appId)}`)).result;
}

/** PUT replaces the whole app, so `app` is its full current settings with the change applied. */
export async function updateAccessApp(cf, appId, app) {
  return (await cfRequest(cf, "PUT", `/accounts/${cf.accountId}/access/apps/${encodeURIComponent(appId)}`, app)).result;
}

/** A PUT body: `app`'s full settings with `destinations` in place, policies as `{ id, precedence }` links. */
const withDestinations = (app, destinations) => ({
  ...app,
  destinations,
  policies: (app.policies ?? []).map((p, i) => ({ id: p.id, precedence: p.precedence ?? i + 1 })),
});

/**
 * `app`'s full settings with `uris` appended to its destinations, every other field as it
 * was. Its policies are sent as `{ id, precedence }` links, keeping each id and precedence.
 */
export function withAddedDestinations(app, uris) {
  return withDestinations(app, [...app.destinations, ...uris.map((uri) => ({ type: "public", uri }))]);
}

/**
 * `app`'s full settings with the one destination `uri` taken out, and at least one left.
 * `domain` names the app's first destination when the tool creates it; if it named `uri`,
 * it names the first that stays.
 */
export function withoutDestination(app, uri) {
  const destinations = app.destinations.filter((d) => d.uri !== uri);
  const rest = withDestinations(app, destinations);
  return app.domain === uri ? { ...rest, domain: destinations[0].uri } : rest;
}

export const listD1 = (cf) => cfListAll(cf, `/accounts/${cf.accountId}/d1/database`, { per_page: "100" });

export async function findD1(cf, name) {
  const dbs = await cfListAll(cf, `/accounts/${cf.accountId}/d1/database`, { name, per_page: "100" });
  return dbs.find((db) => db.name === name) ?? null;
}

export async function createD1(cf, name) {
  const json = await cfRequest(cf, "POST", `/accounts/${cf.accountId}/d1/database`, { name });
  return json.result;
}

/** The bucket, or null when it does not exist (Cloudflare answers 404). */
export async function findR2Bucket(cf, name) {
  try {
    return (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(name)}`)).result;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

export async function createR2Bucket(cf, name) {
  const json = await cfRequest(cf, "POST", `/accounts/${cf.accountId}/r2/buckets`, { name });
  return json.result;
}

/** The zone for `domain`, or null when the token cannot see it (the list is filtered, not refused). */
export async function findZone(cf, domain) {
  const zones = await cfListAll(cf, "/zones", { name: domain, per_page: "50" });
  return zones.find((z) => z.name === domain) ?? null;
}

export async function listWorkerRoutes(cf, zoneId) {
  return (await cfRequest(cf, "GET", `/zones/${zoneId}/workers/routes`)).result ?? [];
}

export async function createWorkerRoute(cf, zoneId, { pattern, script }) {
  const json = await cfRequest(cf, "POST", `/zones/${zoneId}/workers/routes`, { pattern, script });
  return json.result;
}

export async function deleteWorkerRoute(cf, zoneId, routeId) {
  await cfRequest(cf, "DELETE", `/zones/${zoneId}/workers/routes/${encodeURIComponent(routeId)}`);
}

export const listZones = (cf) => cfListAll(cf, "/zones", { per_page: "50" });

/** The account's Custom Domains: `[{ hostname, service, zone_name }]`. */
export async function listWorkerDomains(cf) {
  return (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/workers/domains`)).result ?? [];
}

/** The account-owned tokens, `[{ id, name }]`; a user's own tokens are not among them. Takes `Account API Tokens Read`. */
export const listAccountTokens = (cf) => cfListAll(cf, `/accounts/${cf.accountId}/tokens`, { per_page: "50" });

const tokenPath = (cf, id) => `/accounts/${cf.accountId}/tokens/${encodeURIComponent(id)}`;

/** The token `cf` carries, as Cloudflare sees it: `{ id, status, expires_on }`. */
export const verifyAccountToken = async (cf) => (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/tokens/verify`)).result;
export const getAccountToken = async (cf, id) => (await cfRequest(cf, "GET", tokenPath(cf, id))).result;
/** Replaces the token's settings: what `settings` leaves out is gone. Its value is not part of them. */
export const updateAccountToken = async (cf, id, settings) => (await cfRequest(cf, "PUT", tokenPath(cf, id), settings)).result;
/** Gives the token a new value and ends the old one. The answer is the only place the value is ever shown. */
export const rollAccountToken = async (cf, id) => (await cfRequest(cf, "PUT", `${tokenPath(cf, id)}/value`, {})).result;
export const deleteAccountToken = async (cf, id) => { await cfRequest(cf, "DELETE", tokenPath(cf, id)); };
export const listPermissionGroups = async (cf) => (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/tokens/permission_groups`)).result ?? [];

/** Every audit record from `since` to `before`, following the cursor to the end; a cursor that comes back again is an error, not an end. */
export async function listAuditLogs(cf, { since, before }) {
  const records = [];
  const seen = new Set();
  for (let cursor = null; ;) {
    const qs = new URLSearchParams({ since, before, limit: "1000", ...(cursor ? { cursor } : {}) });
    const json = await cfRequest(cf, "GET", `/accounts/${cf.accountId}/logs/audit?${qs}`);
    const batch = json.result ?? [];
    records.push(...batch);
    cursor = json.result_info?.cursor || null;
    if (!cursor || batch.length === 0) return records;
    if (seen.has(cursor)) throw new Error("the audit log was not read to its end: Cloudflare gave the same cursor twice");
    seen.add(cursor);
  }
}

export async function workerExists(cf, name) {
  const scripts = (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/workers/scripts`)).result ?? [];
  return scripts.some((s) => s.id === name);
}

// --- Pre-prod: the whole-host sign-in app, the service token, and what each Worker runs ---
//
// API shape (read 2026-12-28; README "Research notes: pre-prod"):
//   service tokens     GET/POST /accounts/{id}/access/service_tokens — `duration` is a Go
//                      duration ("8760h", the default) or "forever"; the answer to the
//                      create is the only time `client_secret` is shown.
//                      DELETE …/service_tokens/{token_id}.
//   Service Auth       a policy with `decision: "non_identity"` whose include rule is
//                      `{ service_token: { token_id } }`
//   deployments        GET/POST /accounts/{id}/workers/scripts/{name}/deployments — the first
//                      in the list is the one serving traffic; POST with one version at 100
//                      percent is what `wrangler rollback` sends.
//   versions           GET …/scripts/{name}/versions?per_page= — `result.items[]`, each with
//                      `annotations`; `workers/tag` is what `wrangler deploy --tag` set
//                      (at most 100 bytes). GET …/versions/{version_id} reads one.
//   Worker secrets     GET/PUT …/scripts/{name}/secrets — names only on the way out;
//                      `{ name, text, type: "secret_text" }` on the way in.
//   D1                 GET /accounts/{id}/d1/database/{uuid} (size, table count),
//                      GET …/database/{uuid}/time_travel/bookmark

/** The status Cloudflare answers (with error 10007, "This Worker does not exist on your account") for a Worker it does not have. */
const NO_SUCH_WORKER = 404;

export const listServiceTokens = (cf) => cfListAll(cf, `/accounts/${cf.accountId}/access/service_tokens`, { per_page: "1000" });

/** The answer carries `client_id` and, this once, `client_secret`. */
export async function createServiceToken(cf, { name, duration }) {
  return (await cfRequest(cf, "POST", `/accounts/${cf.accountId}/access/service_tokens`, { name, duration })).result;
}

export async function deleteServiceToken(cf, tokenId) {
  await cfRequest(cf, "DELETE", `/accounts/${cf.accountId}/access/service_tokens/${encodeURIComponent(tokenId)}`);
}

/** A PUT body: `app`'s full settings with one more reusable policy linked after the ones it has. */
export function withAddedPolicy(app, policyId) {
  const links = (app.policies ?? []).map((p, i) => ({ id: p.id, precedence: p.precedence ?? i + 1 }));
  return { ...app, policies: [...links, { id: policyId, precedence: Math.max(0, ...links.map((l) => l.precedence)) + 1 }] };
}

/** Runs a read that names a Worker; null when Cloudflare says the Worker does not exist. */
async function orNoWorker(read) {
  try {
    return await read();
  } catch (err) {
    if (err.status === NO_SUCH_WORKER) return null;
    throw err;
  }
}

const scriptPath = (cf, script) => `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(script)}`;

/** The deployment serving traffic (`{ id, versions: [{ version_id, percentage }], created_on, … }`), or null: no such Worker, or never deployed. */
export async function activeDeployment(cf, script) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", `${scriptPath(cf, script)}/deployments`));
  return json?.result?.deployments?.[0] ?? null;
}

export async function getWorkerVersion(cf, script, versionId) {
  return (await cfRequest(cf, "GET", `${scriptPath(cf, script)}/versions/${encodeURIComponent(versionId)}`)).result;
}

/** The settings of a Worker's newest version, its bindings among them, or null when the Worker does not exist. */
export async function getWorkerSettings(cf, script) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", `${scriptPath(cf, script)}/settings`));
  return json ? json.result ?? {} : null;
}

/** The newest versions first, each with its annotations; null when the Worker does not exist. A rollback reaches the 100 newest. */
export async function listWorkerVersions(cf, script) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", `${scriptPath(cf, script)}/versions?per_page=100`));
  return json ? json.result?.items ?? [] : null;
}

/** Makes `versionId` the only version serving traffic: the call `wrangler rollback` makes. */
export async function deployWorkerVersion(cf, script, versionId, message) {
  return (await cfRequest(cf, "POST", `${scriptPath(cf, script)}/deployments`, {
    strategy: "percentage",
    versions: [{ version_id: versionId, percentage: 100 }],
    annotations: { "workers/message": message },
  })).result;
}

/** The names of a Worker's secrets, or null when the Worker does not exist. Values never come back. */
export async function listWorkerSecretNames(cf, script) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", `${scriptPath(cf, script)}/secrets`));
  return json ? (json.result ?? []).map((s) => s.name) : null;
}

/** The value travels in the request body, and `cfRequest` never puts a body into an error. */
export async function putWorkerSecret(cf, script, name, text) {
  await cfRequest(cf, "PUT", `${scriptPath(cf, script)}/secrets`, { name, text, type: "secret_text" });
}

// --- A Worker as a deploy reads it, and the upload that creates one ----------------------
//
// API shape (wrangler 4.177.0's source and Cloudflare's API reference, read 2026-12-29; README
// "Research notes: a Worker that exists before its first deploy"):
//   the three reads    `wrangler deploy` asks three endpoints about a Worker. It reads
//                      GET /accounts/{id}/workers/services/{name} before it uploads (a Worker
//                      "exists" when the answer has `default_environment.script`) and
//                      GET …/workers/workers/{name} right after the upload. It writes
//                      …/workers/scripts/{name}/subdomain after every upload, and reads it only
//                      as its fallback on a first deploy. By the source each answers error
//                      10007 for a Worker Cloudflare does not report (the services read also
//                      10090), and wrangler does not retry that answer. This tool reads all
//                      three with GET and takes HTTP 404 as that answer.
//   upload             PUT …/workers/scripts/{name}, multipart/form-data: a `metadata` part
//                      (JSON; `main_module` names the entry file) and one part per module, an
//                      ES module as `application/javascript+module`. It creates the Worker or
//                      REPLACES the one of that name: the reference documents no create-only
//                      form, so "never over an existing Worker" is decided by reads before it.
//   subdomain          POST …/workers/scripts/{name}/subdomain `{ enabled, previews_enabled }`
//                      sets workers.dev and the preview addresses; the answer repeats both.

/** A GET of each of the three endpoints a deploy asks about a Worker, by the short name the tool uses for each. */
export const WORKER_READS = {
  services: (cf, name) => `/accounts/${cf.accountId}/workers/services/${encodeURIComponent(name)}`,
  workers: (cf, name) => `/accounts/${cf.accountId}/workers/workers/${encodeURIComponent(name)}`,
  subdomain: (cf, name) => `${scriptPath(cf, name)}/subdomain`,
};

/** One of those reads: true when Cloudflare reports the Worker there, false when it answers that there is no such Worker. */
export async function workerReportedOn(cf, endpoint, name) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", WORKER_READS[endpoint](cf, name)));
  if (json === null) return false;
  // The services read can answer for a name that has no script; wrangler reads that as "does not exist" too.
  return endpoint === "services" ? Boolean(json.result?.default_environment?.script) : true;
}

/**
 * Uploads one ES module as the Worker `name`. This call replaces a Worker that exists: the
 * caller has made sure, immediately before, that Cloudflare reports none of that name.
 */
export async function uploadWorkerModule(cf, name, { module, source, compatibilityDate, message, bindings, observability }) {
  const form = new FormData();
  form.set("metadata", JSON.stringify({ main_module: module, compatibility_date: compatibilityDate, annotations: { "workers/message": message }, ...(bindings ? { bindings } : {}), ...(observability ? { observability } : {}) }));
  form.set(module, new Blob([source], { type: "application/javascript+module" }), module);
  return (await cfRequest(cf, "PUT", scriptPath(cf, name), form)).result;
}

/** Whether the Worker answers on workers.dev and on preview addresses, `{ enabled, previews_enabled }`, or null when Cloudflare reports no such Worker. */
export async function getWorkerSubdomain(cf, name) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", WORKER_READS.subdomain(cf, name)));
  return json ? json.result ?? {} : null;
}

/** Sets whether the Worker answers on workers.dev and on preview addresses: `{ enabled, previews_enabled }` as Cloudflare then has them. */
export async function setWorkerSubdomain(cf, name, { enabled, previewsEnabled }) {
  return (await cfRequest(cf, "POST", `${scriptPath(cf, name)}/subdomain`, { enabled, previews_enabled: previewsEnabled })).result ?? {};
}

// --- The settings backup: its Worker's bindings and timer, and its bucket ------------------
//
// API shape (Cloudflare's public API schema and docs, read 2026-12-30; README "Research notes:
// the settings backup"). Not called on the account.
//   settings    GET …/workers/scripts/{name}/settings — `{ bindings: [{ type, name, … }] }`
//   schedules   GET/PUT …/workers/scripts/{name}/schedules — PUT takes `[{ cron }]`, the whole
//               list; GET answers `{ schedules: [{ cron }] }`
//   bucket lock GET/PUT /accounts/{id}/r2/buckets/{name}/lock — `{ rules: [{ id, enabled, prefix,
//               condition: { type: "Age", maxAgeSeconds } }] }`, PUT the whole list
//   lifecycle   GET/PUT …/r2/buckets/{name}/lifecycle — `{ rules: [{ id, enabled, conditions:
//               { prefix }, deleteObjectsTransition: { condition: { type: "Age", maxAge } } }] }`,
//               maxAge in seconds, PUT the whole list
//   public      GET …/domains/managed `{ enabled }`, GET …/domains/custom `{ domains }`
//   objects     GET …/objects?prefix=&per_page=&cursor= — `result[].key`, `result_info`
//               `{ cursor, is_truncated }`; GET …/objects/{key} answers the object's bytes

/** The Worker's bindings, or null when Cloudflare reports no such Worker. */
export async function getWorkerBindings(cf, name) {
  const json = await orNoWorker(() => cfRequest(cf, "GET", `${scriptPath(cf, name)}/settings`));
  return json ? json.result?.bindings ?? [] : null;
}

export async function getWorkerSchedules(cf, name) {
  return ((await cfRequest(cf, "GET", `${scriptPath(cf, name)}/schedules`)).result?.schedules ?? []).map((s) => s.cron);
}

export async function setWorkerSchedules(cf, name, crons) {
  await cfRequest(cf, "PUT", `${scriptPath(cf, name)}/schedules`, crons.map((cron) => ({ cron })));
}

const bucketPath = (cf, bucket) => `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(bucket)}`;

/** The rules of a bucket's "lock" or "lifecycle" configuration. */
export async function getBucketRules(cf, bucket, kind) {
  return (await cfRequest(cf, "GET", `${bucketPath(cf, bucket)}/${kind}`)).result?.rules ?? [];
}

export async function putBucketRules(cf, bucket, kind, rules) {
  await cfRequest(cf, "PUT", `${bucketPath(cf, bucket)}/${kind}`, { rules });
}

/** The addresses at which the bucket is public: empty for a private one. */
export async function bucketPublicAddresses(cf, bucket) {
  const managed = (await cfRequest(cf, "GET", `${bucketPath(cf, bucket)}/domains/managed`)).result;
  const custom = (await cfRequest(cf, "GET", `${bucketPath(cf, bucket)}/domains/custom`)).result?.domains ?? [];
  return [...(managed?.enabled ? [managed.domain ?? "its r2.dev address"] : []), ...custom.map((d) => d.domain)];
}

/** Every object name starting with `prefix`. */
export async function listObjectKeys(cf, bucket, prefix) {
  const names = [];
  for (let cursor = ""; ;) {
    const qs = new URLSearchParams({ prefix, per_page: "1000", ...(cursor ? { cursor } : {}) });
    const json = await cfRequest(cf, "GET", `${bucketPath(cf, bucket)}/objects?${qs}`);
    names.push(...(json.result ?? []).map((o) => o.key));
    cursor = json.result_info?.is_truncated ? json.result_info.cursor ?? "" : "";
    if (!cursor) return names;
  }
}

/** One object's text. The answer is the object itself, not an envelope. */
export async function getObjectText(cf, bucket, key) {
  const path = `${bucketPath(cf, bucket)}/objects/${encodeURIComponent(key)}`;
  const res = await cf.fetch(`${API}${path}`, { method: "GET", headers: { Authorization: `Bearer ${cf.token}` } });
  if (!res.ok) throw Object.assign(new Error(`Cloudflare GET ${path} failed — HTTP ${res.status}`), { status: res.status });
  return await res.text();
}

export async function getD1(cf, databaseId) {
  return (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/d1/database/${encodeURIComponent(databaseId)}`)).result;
}

/** A point D1 can be restored to: the state of the database right now. */
export async function d1Bookmark(cf, databaseId) {
  return (await cfRequest(cf, "GET", `/accounts/${cf.accountId}/d1/database/${encodeURIComponent(databaseId)}/time_travel/bookmark`)).result?.bookmark ?? null;
}
