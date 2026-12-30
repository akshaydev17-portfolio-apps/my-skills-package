// A fake of what the settings backup asks of Cloudflare, on top of flags-helpers' account: the
// bucket's lock, lifecycle, public addresses and objects, and the backup Worker's upload,
// settings, timer and workers.dev address. The shapes follow Cloudflare's public API schema and
// docs as read on 2026-12-30. NOT recorded from the live account: none of these calls was made.

import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN } from "./helpers.mjs";
import { flagsFetch } from "./flags-helpers.mjs";
import { backup } from "../skills/portfolio-app/scripts/worker/settings-backup.mjs";

const NAME = "site-settings-backup";
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
const ok = (result, info) => json(200, { success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
const denied = () => json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });

/**
 * flagsFetch plus the backup's calls. `state.backup` is `{ worker, crons, subdomain, lock,
 * lifecycle, managed, custom, objects: { <name>: <text> } }`; the bucket itself is in `state.r2`.
 * `state.backupDeny` names who is refused what: `{ setup: ["workers", "workers-write", "r2"], deploy: ["r2"] }`.
 */
export function backupFetch(state) {
  const inner = flagsFetch(state);
  const held = (state.backup ??= {});
  held.objects ??= {};
  const base = `/accounts/${ACCOUNT}`;
  const script = `${base}/workers/scripts/${NAME}`;
  const bucket = `${base}/r2/buckets/${NAME}`;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace("/client/v4", "");
    const ours = u.hostname === "api.cloudflare.com" && (path === script || path.startsWith(`${script}/`) || path.startsWith(`${bucket}/`));
    if (!ours) return inner.fetch(url, init);
    const method = init.method ?? "GET";
    const bearer = init.headers?.Authorization;
    const token = bearer === `Bearer ${SETUP_TOKEN}` ? "setup" : bearer === `Bearer ${DEPLOY_TOKEN}` ? "deploy" : null;
    const form = init.body instanceof FormData ? init.body : null;
    const body = form ? JSON.parse(form.get("metadata")) : init.body ? JSON.parse(init.body) : undefined;
    inner.calls.push({ url, method, body, token });
    if (!token) return denied();
    const area = path.startsWith(bucket) ? "r2" : "workers";
    const refusedAreas = state.backupDeny?.[token] ?? [];
    if (refusedAreas.includes(area) || (method !== "GET" && refusedAreas.includes(`${area}-write`))) return denied();

    if (area === "workers") {
      const sub = path.slice(script.length);
      if (sub === "" && method === "PUT") {
        held.worker = { metadata: body, source: await form.get(body.main_module).text() };
        return ok({ id: NAME });
      }
      if (!held.worker) return json(404, { success: false, errors: [{ code: 10007, message: "This Worker does not exist on your account." }] });
      if (sub === "/settings") return ok({ bindings: held.worker.metadata.bindings ?? [] });
      if (sub === "/schedules" && method === "GET") return ok({ schedules: (held.crons ?? []).map((cron) => ({ cron })) });
      if (sub === "/schedules") {
        held.crons = body.map((s) => s.cron);
        return ok({ schedules: body });
      }
      if (sub === "/subdomain") {
        if (method === "POST") held.subdomain = body;
        return ok(held.subdomain ?? { enabled: true, previews_enabled: true });
      }
    } else {
      const sub = path.slice(bucket.length);
      if (sub === "/lock" || sub === "/lifecycle") {
        const kind = sub.slice(1);
        if (method === "PUT") held[kind] = body.rules;
        return ok({ rules: held[kind] ?? [] });
      }
      if (sub === "/domains/managed") return ok({ bucketId: "b", domain: "pub-test.r2.dev", enabled: held.managed === true });
      if (sub === "/domains/custom") return ok({ domains: (held.custom ?? []).map((domain) => ({ domain })) });
      if (sub === "/objects") {
        const names = Object.keys(held.objects).filter((k) => k.startsWith(u.searchParams.get("prefix"))).sort();
        return ok(names.map((key) => ({ key })), { is_truncated: false });
      }
      const object = /^\/objects\/([^/]+)$/.exec(sub);
      if (object && method === "GET") {
        const text = held.objects[decodeURIComponent(object[1])];
        return text === undefined ? json(404, {}) : { ok: true, status: 200, headers: new Map(), text: async () => text };
      }
    }
    return json(404, { success: false, errors: [{ code: 7003, message: `no route ${method} ${path}` }] });
  };
  return { fetch, calls: inner.calls };
}

/** A key-value binding over `values` (`{ <key>: <text> }`), a page of `page` keys at a time. */
export function kvBinding(values, { page = 1000 } = {}) {
  return {
    async list({ cursor } = {}) {
      const names = Object.keys(values).sort();
      const from = Number(cursor ?? 0);
      const complete = from + page >= names.length;
      return { keys: names.slice(from, from + page).map((name) => ({ name })), list_complete: complete, cursor: complete ? undefined : String(from + page) };
    },
    get: async (name) => values[name] ?? null,
  };
}

/** An R2 binding that keeps what is put, and refuses to overwrite, as a locked bucket does. */
export function bucketBinding(objects) {
  return {
    async put(name, body) {
      if (name in objects) throw new Error("the object is locked");
      objects[name] = body;
    },
  };
}

/** Runs the backup Worker's code against the stores of `world`, into the fake account's bucket. */
export async function takeSnapshot(world, at) {
  const stores = world.site.kv.stores;
  const env = { STORES: JSON.stringify(stores.map((s) => ({ title: s.title, binding: s.id }))), BACKUP: bucketBinding((world.site.backup ??= { objects: {} }).objects ??= {}) };
  for (const store of stores) env[store.id] = kvBinding(world.site.kv.values[store.id]);
  return await backup(env, { now: () => at });
}
