// A fake of the part of Cloudflare's Workers API that says whether a Worker exists and that
// creates one: a read of each endpoint a deploy asks, the account's list of Workers, the script
// upload and the workers.dev setting. helpers.mjs and preprod-helpers.mjs both answer with it.
//
// It can lag as Cloudflare does. `state.workerLag[name]` scripts the next answers about one
// Worker, by endpoint; each read (or write) takes the next one, and when a list is used up the
// truth is answered:
//   { services: [false, true, false], workers: [false], subdomain: [], writes: [false], list: [false],
//     deployments: [false], versions: [false] }
// `false` is "This Worker does not exist" (404, error 10007) whatever the truth, `true` is
// found, "down" is a 500. `state.lagOnCreate` is the same shape, given to every Worker an
// upload creates, so the lag starts when the Worker is made.
//
// Not recorded from Cloudflare: the shapes follow wrangler 4.177.0's source and Cloudflare's
// API reference (cloudflare.mjs has them). No test here shows what Cloudflare answers.

import { ACCOUNT } from "./helpers.mjs";

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), json: async () => body });
const found = (result) => json(200, { success: true, errors: [], messages: [], result });
const NOT_FOUND = { success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }], messages: [], result: null };
const notFound = () => json(404, JSON.parse(JSON.stringify(NOT_FOUND)));
const down = () => json(500, { success: false, errors: [{ code: 10001, message: "service temporarily unavailable" }] });
const refused = () => json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });

/** What a fake records of a request body: a JSON body parsed, a form by its metadata and the names of its other parts. */
export function recordedBody(body) {
  if (body === undefined || body === null) return undefined;
  if (body instanceof FormData) return { multipart: { metadata: JSON.parse(body.get("metadata")), parts: [...body.keys()].filter((k) => k !== "metadata") } };
  return JSON.parse(body);
}

const exists = (state, name) => Object.hasOwn(state.workers ?? {}, name) || (state.scripts ?? []).includes(name);
/** What a Worker named in `state.scripts` alone serves: a version the app deployed. */
const DEPLOYED = {
  versions: [{ id: "v-deployed", number: 1, annotations: { "workers/triggered_by": "version_upload" } }],
  deployments: [{ id: "dep-deployed", created_on: "2026-12-28T00:00:00Z", versions: [{ version_id: "v-deployed", percentage: 100 }] }],
};
const uploadsOf = (state) => (state.uploads ??= []);

/** Every Worker upload the fake account received: `[{ name, metadata, modules: { <part>: { type, text } }, contentType }]`. */
export const workerUploads = (state) => uploadsOf(state);
/** Every request a test's fake recorded that changes a Worker itself: an upload or the workers.dev setting. */
export const isWorkerWrite = (c) => (c.method === "PUT" && /\/workers\/scripts\/[^/]+$/.test(new URL(c.url).pathname)) || (c.method === "POST" && /\/workers\/scripts\/[^/]+\/subdomain$/.test(new URL(c.url).pathname));
/** Every request about whether a Worker exists and what it serves, or creating one: what the Workers step of bootstrap and check-workers send. */
export const isWorkerCall = (c) => /\/workers\/(services|workers)\/[^/]+$|\/workers\/scripts(\/[^/]+(\/(subdomain|deployments|versions))?)?$/.test(new URL(c.url).pathname);

/**
 * Answers one request if it is one of these endpoints, else null. `state.scripts` (names) and
 * `state.workers` (records with versions, deployments and secrets) both say a Worker exists.
 * `state.workerDeny` refuses every one of them; `state.scriptless` names Workers the services
 * read reports without a script; `state.subdomainAnswer` replaces the answer to the write.
 */
export async function answerWorkers(state, method, path, init = {}) {
  const base = `/accounts/${ACCOUNT}/workers`;
  if (!path.startsWith(`${base}/`)) return null;
  const rest = path.slice(base.length + 1);
  const lagged = (name, endpoint) => {
    const queue = state.workerLag?.[name]?.[endpoint];
    return queue?.length > 0 ? queue.shift() : exists(state, name);
  };
  const read = (name, endpoint, result) => {
    const answer = lagged(name, endpoint);
    return answer === "down" ? down() : answer ? found(result()) : notFound();
  };
  const one = /^(services|workers|scripts)\/([^/]+)(?:\/(subdomain|deployments|versions)(?:\/([^/]+))?)?$/.exec(rest);
  if (rest === "scripts" && method === "GET") {
    if (state.workerDeny) return refused();
    const names = [...new Set([...(state.scripts ?? []), ...Object.keys(state.workers ?? {})])];
    return found(names.filter((name) => lagged(name, "list")).map((id) => ({ id })));
  }
  if (!one) return null;
  const [, area, encoded, sub, id] = one;
  const name = decodeURIComponent(encoded);
  const record = state.workers?.[name];
  const subdomain = () => record?.subdomain ?? { enabled: false, previews_enabled: false };

  if (area === "services" && !sub && method === "GET") {
    if (state.workerDeny) return refused();
    const script = (state.scriptless ?? []).includes(name) ? {} : { script: { id: name, tag: `tag-${name}`, last_deployed_from: record?.placeholder ? "api" : "wrangler" } };
    return read(name, "services", () => ({ id: name, default_environment: { environment: "production", ...script } }));
  }
  if (area === "workers" && !sub && method === "GET") {
    if (state.workerDeny) return refused();
    return read(name, "workers", () => ({ id: `worker-${name}`, name, subdomain: subdomain() }));
  }
  if (area !== "scripts") return null;
  if (sub === "subdomain" && method === "GET") {
    if (state.workerDeny) return refused();
    return read(name, "subdomain", () => subdomain());
  }
  if (sub === "subdomain" && method === "POST") {
    const answer = lagged(name, "writes");
    if (answer === "down") return down();
    if (!answer) return notFound();
    const body = JSON.parse(init.body);
    const set = { enabled: body.enabled, previews_enabled: body.previews_enabled };
    if (record) record.subdomain = set;
    (state.subdomainWrites ??= []).push({ name, ...set });
    return found(state.subdomainAnswer ?? set);
  }
  if (!sub && method === "PUT") {
    if (!(init.body instanceof FormData)) return json(400, { success: false, errors: [{ code: 10021, message: "expected multipart/form-data" }] });
    const metadata = JSON.parse(init.body.get("metadata"));
    const modules = {};
    for (const [key, value] of init.body.entries()) if (key !== "metadata") modules[key] = { type: value.type, text: await value.text() };
    uploadsOf(state).push({ name, metadata, modules, contentType: init.headers?.["Content-Type"] ?? null, replaced: exists(state, name) });
    const version = { id: `v-upload-${uploadsOf(state).length}`, number: 1, annotations: { ...metadata.annotations, "workers/triggered_by": "upload" } };
    state.workers ??= {};
    // As Cloudflare's does, the upload replaces a Worker of the same name: its versions, its secrets, everything.
    state.workers[name] = {
      versions: [version], secrets: [], placeholder: true, subdomain: { ...(state.newWorkerSubdomain ?? { enabled: true, previews_enabled: true }) },
      deployments: [{ id: `dep-upload-${uploadsOf(state).length}`, created_on: "2026-12-29T00:00:00Z", annotations: { ...metadata.annotations }, versions: [{ version_id: version.id, percentage: 100 }] }],
    };
    if (state.scripts && !state.scripts.includes(name)) state.scripts.push(name);
    if (state.lagOnCreate) (state.workerLag ??= {})[name] = JSON.parse(JSON.stringify(state.lagOnCreate));
    return found({ id: name, etag: "etag", last_deployed_from: "api" });
  }
  // A Worker's deployments and versions, for an account modelled by helpers.mjs alone (preprod-helpers.mjs answers its own).
  const served = record ?? DEPLOYED;
  if (sub === "deployments" && method === "GET") return read(name, "deployments", () => ({ deployments: served.deployments }));
  if (sub === "versions" && !id && method === "GET") return read(name, "versions", () => ({ items: served.versions }));
  if (sub === "versions" && id && method === "GET") {
    const version = record?.versions.find((v) => v.id === id);
    return version ? found(version) : notFound();
  }
  return null;
}
