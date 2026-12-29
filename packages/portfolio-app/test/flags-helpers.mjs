// Stubs for the feature-switch commands: a fake key-value API on top of preprod-helpers'
// fake account, and a fake git that knows the flags.json of a commit.
//
// The key-value answers are written from Cloudflare's API reference as read on 2026-12-29
// (namespaces list and create, the raw value read, the bulk write, the key list). NOT
// recorded from the live account: no store exists there yet, and this work may not make one.
// That a missing key answers 404 is from experience of the API, not from the reference page.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT, DEPLOY_TOKEN, SETUP_TOKEN, config } from "./helpers.mjs";
import { SHA_A, SHA_B, cloneWith, preprodFetch, preprodRun, preprodWorld, worker, workerVersion } from "./preprod-helpers.mjs";

export const LIVE_STORE = "a".repeat(32);
export const PREPROD_STORE = "b".repeat(32);
export const REPO = "owner/demo";
/** A fixed "now": 2027-01-20 12:00:00 UTC. */
export const NOW = Date.UTC(2027, 0, 20, 12, 0, 0);

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
const okBody = (result, info) => ({ result, success: true, errors: [], messages: [], ...(info ? { result_info: info } : {}) });
const denied = () => json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });

/**
 * preprodFetch plus `/storage/kv`. `state.kv` is `{ stores: [{ id, title }], values: { <id>: { <key>: <text> } } }`.
 * `state.kvDeny` names who is refused: `{ setup: true }`, `{ deploy: "all" }` or `{ deploy: "write" }`.
 */
export function flagsFetch(state) {
  state.kv ??= { stores: [], values: {} };
  const inner = preprodFetch(state);
  const base = `/accounts/${ACCOUNT}/storage/kv`;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace("/client/v4", "");
    if (u.hostname !== "api.cloudflare.com" || !path.startsWith(base)) return inner.fetch(url, init);
    const method = init.method ?? "GET";
    const bearer = init.headers?.Authorization;
    const token = bearer === `Bearer ${SETUP_TOKEN}` ? "setup" : bearer === `Bearer ${DEPLOY_TOKEN}` ? "deploy" : null;
    inner.calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined, token });
    if (!token) return denied();
    const deny = state.kvDeny ?? {};
    if (deny[token] === true || deny[token] === "all" || (deny[token] === "write" && method !== "GET")) return denied();
    const rest = path.slice(base.length);
    if (rest === "/namespaces" && method === "GET") return json(200, okBody(state.kv.stores, { page: 1, per_page: 100, count: state.kv.stores.length, total_count: state.kv.stores.length }));
    if (rest === "/namespaces" && method === "POST") {
      const { title } = JSON.parse(init.body);
      if (state.kv.stores.some((s) => s.title === title)) return json(400, { success: false, errors: [{ code: 10014, message: "a namespace with this account ID and title already exists" }] });
      const created = { id: String(state.kv.stores.length + 1).repeat(32).slice(0, 32).replace(/[^0-9a-f]/g, "c"), title, supports_url_encoding: true };
      state.kv.stores.push(created);
      state.kv.values[created.id] = {};
      return json(200, okBody(created));
    }
    const one = /^\/namespaces\/([0-9a-f]{32})\/(values|bulk|keys)(?:\/(.+))?$/.exec(rest);
    const values = one ? state.kv.values[one[1]] : null;
    if (!one || !values) return json(404, { success: false, errors: [{ code: 10013, message: "namespace not found" }] });
    if (one[2] === "values" && method === "GET") {
      const key = decodeURIComponent(one[3]);
      if (state.kvReadFails) return json(500, { success: false, errors: [{ code: 10001, message: "service temporarily unavailable" }] });
      if (!(key in values)) return json(404, { success: false, errors: [{ code: 10009, message: "key not found" }] });
      return { ok: true, status: 200, headers: new Map(), text: async () => values[key], json: async () => JSON.parse(values[key]) };
    }
    if (one[2] === "bulk" && method === "PUT") {
      const pairs = JSON.parse(init.body);
      const failed = pairs.filter((p) => (state.kvUnsuccessful ?? []).includes(p.key)).map((p) => p.key);
      for (const p of pairs) if (!failed.includes(p.key) && !state.kvDropsWrites) values[p.key] = p.value;
      if (state.kvBlindAfterWrite) state.kvReadFails = true;
      return json(200, okBody({ successful_key_count: pairs.length - failed.length, unsuccessful_keys: failed }));
    }
    if (one[2] === "keys" && method === "GET") {
      const prefix = u.searchParams.get("prefix") ?? "";
      const names = Object.keys(values).filter((k) => k.startsWith(prefix)).sort();
      return json(200, okBody(names.map((name) => ({ name })), { count: names.length, cursor: "" }));
    }
    return json(404, { success: false, errors: [{ code: 7003, message: `no route ${method} ${rest}` }] });
  };
  return { fetch, calls: inner.calls };
}

/**
 * preprodRun plus `git show <sha>:flags.json` (from `state.commits`) and `git log` (from
 * `state.merged`: each a subject, or `{ subject, body }`), answered in the format the tool asks for.
 */
export function flagsRun(state) {
  const inner = preprodRun(state);
  const run = (cmd, args, opts = {}) => {
    if (cmd === "git" && args.includes("show")) {
      inner.calls.push({ cmd, args });
      const [sha] = args.at(-1).split(":");
      if (!(sha in (state.commits ?? {}))) return { code: 128, stdout: "", stderr: `fatal: invalid object name '${sha}'.` };
      const text = state.commits[sha];
      return text === null ? { code: 128, stdout: "", stderr: `fatal: path 'flags.json' does not exist in '${sha}'` } : { code: 0, stdout: text, stderr: "" };
    }
    if (cmd === "git" && args.includes("log")) {
      inner.calls.push({ cmd, args });
      const format = args.find((a) => a.startsWith("--format="))?.slice("--format=".length) ?? "%s";
      const one = (commit) => format.replace(/%x1e/g, "\x1e").replace(/%x1f/g, "\x1f").replace("%s", commit.subject ?? commit).replace("%b", commit.body ? `${commit.body}\n` : "");
      return { code: 0, stdout: `${(state.merged ?? []).map(one).join("\n")}\n`, stderr: "" };
    }
    return inner.run(cmd, args, opts);
  };
  return { run, calls: inner.calls };
}

export const flag = (over = {}) => ({ description: "A new thing on the page.", release_note: "There is a new thing on the page.", default: "off", depends_on: [], added: "2026-12-30", pr: "https://github.com/owner/demo/pull/1", ...over });
export const flagsJson = (flags, retired = []) => JSON.stringify({ version: 1, flags, retired }, null, 2);

/** attendance; chart needs attendance; search is on its own. */
export const DECLARED = {
  "mp-attendance": flag({ description: "Each MP's attendance figures on their page.", release_note: "MP pages now show attendance figures.", look_at: "/demo/mp/" }),
  "mp-attendance-chart": flag({ description: "Those figures as a chart.", release_note: "Attendance is also drawn as a chart.", depends_on: ["mp-attendance"], pr: "https://github.com/owner/demo/pull/2" }),
  "bill-search": flag({ description: "A search box on each state's bill list.", release_note: "Bill lists can be searched.", pr: "https://github.com/owner/demo/pull/3" }),
};

export const wranglerText = ({ live = LIVE_STORE, preprod = PREPROD_STORE } = {}) => JSON.stringify({
  name: "demo", main: "src/index.mjs", compatibility_date: "2026-10-10", compatibility_flags: ["nodejs_compat"],
  routes: [{ pattern: "example.com/demo*", zone_name: "example.com" }],
  ...(live ? { kv_namespaces: [{ binding: "FLAGS", id: live }] } : {}),
  env: { preprod: {
    routes: [{ pattern: "preprod.example.com/demo*", zone_name: "example.com" }], workers_dev: false, preview_urls: false, triggers: { crons: [] },
    ...(preprod ? { kv_namespaces: [{ binding: "FLAGS", id: preprod }] } : {}),
  } },
}, null, 2);

export const READS = `export default { async fetch(request, env) {
  const a = await flags(env).getBooleanValue("mp-attendance", false);
  const c = await flags(env).getBooleanValue('mp-attendance-chart', false);
  const s = await flags(env).getBooleanDetails("bill-search", false);
  return new Response(String(a && c && s.value));
} };
`;

/**
 * A check recorded on pre-prod for `sha`, made with `names` on, as `flags record-check` writes
 * it under `checks/<sha>`. The log entry that goes with a real one is left out.
 */
export function seedCheck(world, sha, names, at = "2027-01-01T00:00:00Z") {
  const values = world.site.kv.values[PREPROD_STORE];
  const doc = values[`checks/${sha}`] ? JSON.parse(values[`checks/${sha}`]) : { version: 1, sha, records: [] };
  doc.records.push({ entry: `${at}-5eeded00`, at, by: "deploy job", run: null, checked: "the smoke check", on: [...names].sort() });
  values[`checks/${sha}`] = JSON.stringify(doc);
}

/**
 * An app with both stores, live on SHA_A and pre-prod on SHA_B, both commits declaring
 * `declared`. `on` lists the switches stored as on in each environment.
 *
 * Unless `checks` is false, pre-prod's store already holds a recorded check of each of the two
 * commits with every declared switch on, so a test about another rule of a live turn-on is not
 * stopped by that one. A test that puts live on a third commit records its check with seedCheck.
 */
export function flagsWorld({ declared = DECLARED, liveDeclared = declared, on = {}, stores = true, checks = true } = {}) {
  const world = preprodWorld();
  world.local.tracked = ["wrangler.jsonc", "flags.json", "src/index.mjs"];
  world.local.commits = { [SHA_A]: flagsJson(liveDeclared), [SHA_B]: flagsJson(declared) };
  world.local.merged = ["open every seat's MP page", "add attendance figures behind a switch"];
  world.site.workers = { demo: worker([workerVersion("v-live", SHA_A)]), "demo-preprod": worker([workerVersion("v-pre", SHA_B)]) };
  world.site.kv = { stores: [], values: {} };
  if (stores) {
    world.site.kv.stores.push({ id: LIVE_STORE, title: "demo-flags" }, { id: PREPROD_STORE, title: "demo-flags-preprod" });
    const state = (names) => JSON.stringify({ version: 1, flags: Object.fromEntries(names.map((n) => [n, { on: true, since: "2027-01-01T00:00:00Z", entry: "seeded" }])), updated: "2027-01-01T00:00:00Z" });
    world.site.kv.values[LIVE_STORE] = on.production ? { state: state(on.production) } : {};
    world.site.kv.values[PREPROD_STORE] = on.preprod ? { state: state(on.preprod) } : {};
    if (checks) {
      seedCheck(world, SHA_A, Object.keys(liveDeclared));
      seedCheck(world, SHA_B, Object.keys(declared));
    }
  }
  return world;
}

export const cloneOf = (declared = DECLARED, files = {}) => cloneWith({ "wrangler.jsonc": wranglerText(), "flags.json": flagsJson(declared), "src/index.mjs": READS, ...files });

export function writeConfig() {
  const path = join(mkdtempSync(join(tmpdir(), "portfolio-app-config-")), "config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

// Each write draws its own "random" bytes, as the real ones would differ: two flips in one second get two log entries.
let draws = 0;

/**
 * Runs the tool. Returns `{ code, out, http, proc, world }`; `out` is everything it printed, to either stream.
 * `wrapRun` is given the stub that answers for child processes and returns the one the tool gets:
 * a test that needs a real git for some commands passes those through there.
 */
export async function cli(main, world, argv, { env = {}, now = NOW, wrapRun = (run) => run } = {}) {
  const http = flagsFetch(world.site);
  const proc = flagsRun(world.local);
  const out = [];
  let tick = 0;
  const code = await main(argv, {
    fetch: http.fetch, run: wrapRun(proc.run), log: (l) => out.push(l), error: (l) => out.push(l), env, sleep: async () => {},
    now: () => now + 1000 * tick++, randomBytes: (n) => Buffer.alloc(n, (draws += 1) % 256),
  });
  return { code, out: out.join("\n"), http, proc, world };
}

/** What a store holds under `key`, parsed. */
export const stored = (world, storeId, key) => (key in world.site.kv.values[storeId] ? JSON.parse(world.site.kv.values[storeId][key]) : null);
export const logEntries = (world, storeId) => Object.keys(world.site.kv.values[storeId]).filter((k) => k.startsWith("log/")).sort().map((k) => JSON.parse(world.site.kv.values[storeId][k]));
export const isWrite = (c) => c.method !== "GET";
