// check-env: refuses a Worker config whose pre-prod environment could touch a live resource.
//
// Why it exists. Wrangler copies some top-level keys into a named environment that does not
// restate them. With wrangler 4.152.0's own reader, `"env": { "preprod": {} }` resolved to a
// Worker named `<name>-preprod` that kept the LIVE routes, the LIVE cron and the live
// `workers_dev` (test/fixtures/wrangler-resolved.json is that reading, saved). A deploy of it
// would have moved the live route to the pre-prod Worker. Bindings and vars are the other
// way round: not copied, so an environment that forgets one simply lacks it.
//
// How it reads. It works on the config file as written and needs no wrangler install and no
// token, so a pull request's test job can run it. It does not trust inheritance for anything
// that matters: every key wrangler would copy and that can reach a live resource must be
// STATED in `env.preprod`, which makes the stated value the resolved one. A key it has no
// rule for is refused rather than guessed at, at the top level and in `env.preprod` alike:
// whether a key is copied into an environment is wrangler's decision, and a new key may be.
// The lists below were taken from `config-schema.json` of wrangler 4.152.0 and 4.177.0
// (test/fixtures/wrangler-config-keys.json), where a key that is not copied carries the note
// "not automatically inherited".
//
// Rules C1-C8 are the design's (the README lists them). Two more guard what the names rest
// on: `name` (an environment may rename its Worker, to the live one too) and `keys`.
//
// C9 is the rule for the one key-value binding an app may have: FLAGS, its switch store.
// A switch turned on in pre-prod must never be read by the live Worker, nor the other way
// round, so each environment binds its own store and nothing else: the pre-prod id is stated,
// is a real id, and is not the live id of any config in the repo.

import { PREPROD, PREPROD_SUFFIX, SHELL_WORKER, preprodHost, twinName } from "./env.mjs";
import { D1_PLACEHOLDERS } from "./wrangler-config.mjs";

/** Keys that cannot reach a live resource, wherever they are stated. */
const HARMLESS_KEYS = [
  "$schema", "main", "compatibility_date", "compatibility_flags", "find_additional_modules", "preserve_file_names",
  "base_dir", "tsconfig", "jsx_factory", "jsx_fragment", "limits", "rules", "build", "no_bundle", "minify",
  "keep_names", "upload_source_maps", "placement", "assets", "observability", "python_modules", "compliance_region",
  "logpush", "cache", "access", "previews", "version_metadata",
  // Top level only, and about the local machine or the build:
  "send_metrics", "dev", "alias", "keep_vars", "dependencies_instrumentation",
];
/** Keys wrangler copies into an environment and that decide where the Worker answers: each has a rule. */
const INHERITED_KEYS = ["name", "account_id", "workers_dev", "preview_urls", "routes", "triggers"];
/** The binding kinds with a rule, and the field that names each binding. */
const BINDING_KINDS = { d1_databases: "binding", r2_buckets: "binding", services: "binding", send_email: "name", kv_namespaces: "binding" };
/** The one key-value binding with a rule, and what a store id looks like. */
const FLAGS_BINDING = "FLAGS";
const KV_ID = /^[0-9a-f]{32}$/;
const VALUE_KINDS = ["vars", "define"];
const KNOWN_KEYS = new Set([...HARMLESS_KEYS, ...INHERITED_KEYS, ...Object.keys(BINDING_KINDS), ...VALUE_KINDS, "env"]);
/** The same lists, for the test that holds them against wrangler's own schema. */
export const KEYS = { harmless: HARMLESS_KEYS, inherited: INHERITED_KEYS, bindings: Object.keys(BINDING_KINDS), values: VALUE_KINDS };

/** Pre-prod vars that may hold the live hostname: the shell's homepage origin, because the homepage has no pre-prod. */
export const LIVE_HOST_VARS = ["HOME_ORIGIN"];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const quote = (items) => items.map((i) => `"${i}"`).join(", ");

/** A route entry as `{ pattern, host, path, customDomain, zoneName }`, or `{ problem }`. */
export function parseRoute(entry) {
  const route = typeof entry === "string" ? { pattern: entry } : entry;
  if (!isObject(route) || typeof route.pattern !== "string" || route.pattern === "") return { problem: `a route without a "pattern"` };
  const bare = route.pattern.replace(/^https?:\/\//, "");
  const slash = bare.indexOf("/");
  return {
    pattern: route.pattern,
    host: slash === -1 ? bare : bare.slice(0, slash),
    path: slash === -1 ? "" : bare.slice(slash),
    customDomain: route.custom_domain === true,
    zoneName: route.zone_name ?? null,
  };
}

/** Whether `text` names the live hostname anywhere but inside the pre-prod one. */
export function holdsLiveHost(text, domain) {
  return String(text).split(preprodHost(domain)).join("").includes(domain);
}

/** Every string anywhere inside `value`, depth first. */
function strings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isObject(value)) return Object.values(value).flatMap(strings);
  return [];
}

/**
 * Checks one Worker config, parsed. Returns `{ worker, twin, refusals: [{ rule, message }], notes }`;
 * the config passes when `refusals` is empty.
 *
 * `opts.domain`               the live hostname
 * `opts.livePaths`            for a Worker whose live routes are attached outside its config:
 *                             the route paths it has in prod (`/elections*`)
 * `opts.allowCrons`           the cron expressions the app has said run in pre-prod too
 * `opts.allowedDestinations`  the only addresses pre-prod may email, or null when the caller
 *                             has no list (then only "is it limited at all" is checked)
 * `opts.liveDatabaseIds`      the live D1 ids of the repo's other configs, which are as
 *                             forbidden in pre-prod as this config's own
 */
export function checkWorkerConfig(config, { domain, livePaths = [], allowCrons = [], allowedDestinations = null, liveDatabaseIds = [], liveStoreIds = [] } = {}) {
  const refusals = [];
  const notes = [];
  const refuse = (rule, message) => refusals.push({ rule, message });
  const worker = typeof config?.name === "string" ? config.name : null;
  const host = preprodHost(domain);
  if (!isObject(config) || !worker) {
    refuse("name", `the config has no top-level "name", so the pre-prod Worker's name cannot be derived`);
    return { worker, twin: null, refusals, notes };
  }
  const twin = twinName(worker);
  const env = config.env?.[PREPROD];

  // C8 first: it is about the live config alone, and holds whether or not env.preprod exists.
  const { env: _environments, ...live } = config;
  const leaked = [...new Set(strings(live).filter((s) => s.includes(PREPROD_SUFFIX) || s.includes(host)))];
  if (leaked.length > 0) refuse("C8", `the live (top-level) config names a pre-prod resource: ${quote(leaked)}`);

  for (const key of Object.keys(live)) {
    if (!KNOWN_KEYS.has(key)) {
      refuse("keys", `top-level "${key}": check-env has no rule for this key, so it cannot say whether env.${PREPROD} shares it with the live Worker; the rule belongs in the tool`);
    }
  }

  if (!isObject(env)) {
    refuse("C1", `there is no env.${PREPROD}`);
    return { worker, twin, refusals, notes };
  }
  for (const key of Object.keys(env)) {
    if (!KNOWN_KEYS.has(key) || key === "env") {
      refuse("keys", `env.${PREPROD}."${key}": check-env has no rule for this key; the rule belongs in the tool`);
    }
  }
  if ("name" in env && env.name !== twin) {
    refuse("name", `env.${PREPROD} names its Worker "${env.name}"; leave "name" out so wrangler derives "${twin}"`);
  }
  if ("account_id" in env && env.account_id !== config.account_id) {
    refuse("name", `env.${PREPROD} states its own account_id; pre-prod lives in the same account as the live Worker`);
  }

  // C2: routes.
  const liveRoutes = list(config.routes).map(parseRoute);
  const livePathSet = new Set();
  for (const route of liveRoutes) {
    if (route.problem) refuse("C2", `the live config has ${route.problem}`);
    else if (route.customDomain) refuse("C2", `the live route ${route.pattern} is a Custom Domain; check-env can derive a pre-prod twin only for a route on ${domain}`);
    else if (route.host !== domain) refuse("C2", `the live route ${route.pattern} is not on ${domain}, so no pre-prod twin can be derived for it`);
    else livePathSet.add(route.path);
  }
  if (liveRoutes.length === 0) for (const path of livePaths) livePathSet.add(path);
  if (!Array.isArray(env.routes)) {
    refuse("C2", liveRoutes.length > 0
      ? `env.${PREPROD} does not state "routes", so it inherits the LIVE ones (${liveRoutes.map((r) => r.pattern).join(", ")}): a deploy would move them to ${twin}`
      : `env.${PREPROD} does not state "routes"; state them, even as an empty list`);
  } else {
    const isShell = worker === SHELL_WORKER;
    const mirrored = new Set();
    let holdsHost = false;
    for (const route of env.routes.map(parseRoute)) {
      if (route.problem) {
        refuse("C2", `env.${PREPROD} has ${route.problem}`);
      } else if (route.zoneName !== null && route.zoneName !== domain) {
        refuse("C2", `pre-prod route ${route.pattern} is in zone ${route.zoneName}, not ${domain}`);
      } else if (route.customDomain) {
        if (isShell && route.pattern === host) holdsHost = true;
        else refuse("C2", `pre-prod route ${route.pattern} is a Custom Domain; only ${SHELL_WORKER} may hold one, and only ${host}`);
      } else if (route.host !== host) {
        refuse("C2", `pre-prod route ${route.pattern} is not on ${host}`);
      } else if (!livePathSet.has(route.path)) {
        refuse("C2", `pre-prod route ${route.pattern} has a path this Worker does not have in prod (${[...livePathSet].join(", ") || "none"})`);
      } else {
        mirrored.add(route.path);
      }
    }
    // The shell's Custom Domain already sends every unclaimed pre-prod path to it.
    const missing = holdsHost ? [] : [...livePathSet].filter((path) => !mirrored.has(path));
    if (missing.length > 0) refuse("C2", `no pre-prod route for the live path(s) ${missing.join(", ")}; pre-prod has the same paths as prod, on ${host}`);
  }
  if ("route" in config || "route" in env) {
    refuse("C2", `"route" (singular) is not read; write it as a one-entry "routes" list`);
  }

  // C3: the two public addresses wrangler can switch on.
  for (const key of ["workers_dev", "preview_urls"]) {
    if (!(key in env)) {
      refuse("C3", `env.${PREPROD} does not state "${key}"${key in config ? `, so it inherits the live value ${JSON.stringify(config[key])}` : ""}; state "${key}": false`);
    } else if (env[key] !== false) {
      refuse("C3", `env.${PREPROD}."${key}" is ${JSON.stringify(env[key])}; it would give ${twin} a public address outside the sign-in gate`);
    }
  }

  // C4: cron triggers.
  const liveCrons = list(config.triggers?.crons);
  if (!isObject(env.triggers) || !Array.isArray(env.triggers.crons)) {
    refuse("C4", liveCrons.length > 0
      ? `env.${PREPROD} does not state "triggers", so it inherits the LIVE cron (${liveCrons.join(", ")}); state "triggers": { "crons": [] } or the crons that run in pre-prod`
      : `env.${PREPROD} does not state "triggers"; state "triggers": { "crons": [] }`);
  } else {
    for (const cron of env.triggers.crons) {
      if (!liveCrons.includes(cron)) refuse("C4", `pre-prod cron "${cron}" is not one of the live crons (${liveCrons.join(", ") || "none"})`);
      else if (!allowCrons.includes(cron)) refuse("C4", `pre-prod cron "${cron}" is on, and the app has not said so: pass --allow-cron "${cron}" once what it does in pre-prod is known to be safe`);
    }
  }

  // C5: every binding kind and var the live config has, restated under the same names.
  for (const [kind, nameField] of Object.entries(BINDING_KINDS)) {
    const liveEntries = list(config[kind]);
    const envEntries = list(env[kind]);
    if (kind in env && !Array.isArray(env[kind])) refuse("C5", `env.${PREPROD}.${kind} is not a list`);
    const liveNames = liveEntries.map((e) => e?.[nameField]);
    const envNames = envEntries.map((e) => e?.[nameField]);
    const lacking = [...new Set(liveNames.filter((n) => !envNames.includes(n)))];
    const extra = [...new Set(envNames.filter((n) => !liveNames.includes(n)))];
    if (lacking.length > 0) refuse("C5", `env.${PREPROD}.${kind} does not restate ${quote(lacking)}: bindings are not inherited, so ${twin} would run without ${lacking.length > 1 ? "them" : "it"}`);
    if (extra.length > 0) refuse("C5", `env.${PREPROD}.${kind} has ${quote(extra)}, which the live config does not: pre-prod carries the same bindings as prod`);
    for (const entry of envEntries) {
      const name = entry?.[nameField];
      const twinOf = liveEntries.find((e) => e?.[nameField] === name);
      if (!twinOf) continue;
      const where = `env.${PREPROD}.${kind} "${name}"`;
      if (kind === "d1_databases") {
        if (entry.database_name !== twinName(twinOf.database_name)) refuse("C5", `${where} names database "${entry.database_name}"; it must be "${twinName(twinOf.database_name)}"`);
        if (D1_PLACEHOLDERS.includes(entry.database_id)) refuse("C5", `${where} still holds a placeholder database_id; bootstrap --env ${PREPROD} writes the real one`);
        else if (typeof entry.database_id !== "string" || entry.database_id === "") refuse("C5", `${where} has no database_id`);
        else if ([...liveEntries.map((e) => e?.database_id), ...liveDatabaseIds].includes(entry.database_id)) refuse("C5", `${where} has the LIVE database_id ${entry.database_id}`);
        if ((entry.migrations_dir ?? null) !== (twinOf.migrations_dir ?? null) || (entry.migrations_table ?? null) !== (twinOf.migrations_table ?? null)) {
          refuse("C5", `${where} does not use the live binding's migrations_dir and migrations_table, so pre-prod would not rehearse the same migrations`);
        }
      } else if (kind === "r2_buckets") {
        if (entry.bucket_name !== twinName(twinOf.bucket_name)) refuse("C5", `${where} names bucket "${entry.bucket_name}"; it must be "${twinName(twinOf.bucket_name)}"`);
      } else if (kind === "services") {
        if (entry.service !== twinName(twinOf.service)) refuse("C5", `${where} binds service "${entry.service}"; it must be "${twinName(twinOf.service)}"`);
        if ("environment" in entry) refuse("C5", `${where} states an "environment"; the pre-prod service is a Worker of its own, named by "service"`);
      } else if (kind === "kv_namespaces") {
        if (typeof entry.id !== "string" || !KV_ID.test(entry.id)) refuse("C9", `${where} has no store id (32 hex characters); bootstrap --env ${PREPROD} --flags-only makes the pre-prod store and gives its id`);
        else if ([...liveEntries.map((e) => e?.id), ...liveStoreIds].includes(entry.id)) refuse("C9", `${where} has the LIVE store's id ${entry.id}: a switch turned on in pre-prod would be on in live`);
      }
    }
  }

  // C9: the one key-value binding is FLAGS, once, by a real id, in both places.
  for (const [where, entries] of [["top-level", list(config.kv_namespaces)], [`env.${PREPROD}`, list(env.kv_namespaces)]]) {
    for (const entry of entries) {
      if (entry?.binding !== FLAGS_BINDING) refuse("C9", `${where} kv_namespaces binds "${entry?.binding}": the only key-value binding with a rule is ${FLAGS_BINDING}, the app's switch store`);
      else if ("preview_id" in entry) refuse("C9", `${where} kv_namespaces "${FLAGS_BINDING}" states a "preview_id"; a store has one id for each environment and no other`);
    }
    if (entries.filter((e) => e?.binding === FLAGS_BINDING).length > 1) refuse("C9", `${where} kv_namespaces binds ${FLAGS_BINDING} more than once`);
  }
  for (const entry of list(config.kv_namespaces)) {
    if (entry?.binding === FLAGS_BINDING && (typeof entry.id !== "string" || !KV_ID.test(entry.id))) refuse("C9", `top-level kv_namespaces "${FLAGS_BINDING}" has no store id (32 hex characters); bootstrap --flags-only makes the live store and gives its id`);
  }
  for (const kind of VALUE_KINDS) {
    if (kind in config && !isObject(config[kind])) refuse("C5", `top-level ${kind} is not an object`);
    if (kind in env && !isObject(env[kind])) refuse("C5", `env.${PREPROD}.${kind} is not an object`);
    const lacking = Object.keys(isObject(config[kind]) ? config[kind] : {}).filter((key) => !(key in (isObject(env[kind]) ? env[kind] : {})));
    if (lacking.length > 0) refuse("C5", `env.${PREPROD}.${kind} does not restate ${quote(lacking)}: ${kind} are not inherited, so ${twin} would run without ${lacking.length > 1 ? "them" : "it"}`);
    // C6: no pre-prod value may point back at the live site.
    for (const [key, value] of Object.entries(isObject(env[kind]) ? env[kind] : {})) {
      if (kind === "vars" && LIVE_HOST_VARS.includes(key)) continue;
      if (holdsLiveHost(typeof value === "string" ? value : JSON.stringify(value), domain)) {
        refuse("C6", `env.${PREPROD}.${kind}."${key}" holds the live hostname ${domain}; pre-prod is ${host}`);
      }
    }
  }

  // C7: email only to named addresses.
  for (const entry of list(env.send_email)) {
    const where = `env.${PREPROD}.send_email "${entry?.name}"`;
    const destinations = [entry?.destination_address, ...list(entry?.allowed_destination_addresses)].filter((a) => typeof a === "string" && a !== "");
    if (destinations.length === 0) {
      refuse("C7", `${where} is not limited to any destination address, so pre-prod could email anyone in a copy of prod's data; state "allowed_destination_addresses"`);
    } else if (allowedDestinations) {
      const allowed = allowedDestinations.map((a) => a.toLowerCase());
      const others = destinations.filter((a) => !allowed.includes(a.toLowerCase()));
      if (others.length > 0) refuse("C7", `${where} may send to ${others.length} address(es) outside the allowed list`);
    } else {
      notes.push(`${where} is limited to ${destinations.length} destination address(es); no allowed list was given, so the addresses themselves were not compared`);
    }
  }

  return { worker, twin, refusals, notes };
}

/**
 * Checks every config of a repo. `configs` is `[{ file, config } | { file, problem }]`.
 * `--path` values belong to the Workers whose live routes are outside their config; a run
 * where no config is such a Worker refuses them rather than ignore them.
 */
export function checkEnv(configs, opts) {
  const liveDatabaseIds = configs.flatMap(({ config }) => list(config?.d1_databases).map((e) => e?.database_id));
  const storeIds = (pick) => configs.flatMap(({ config }) => list(pick(config)?.kv_namespaces).filter((e) => e?.binding === FLAGS_BINDING && typeof e.id === "string").map((e) => e.id));
  const liveStoreIds = storeIds((config) => config);
  const results = configs.map(({ file, config, problem }) => (problem
    ? { file, worker: null, twin: null, refusals: [{ rule: "keys", message: problem }], notes: [] }
    : { file, ...checkWorkerConfig(config, { ...opts, liveDatabaseIds, liveStoreIds }) }));
  // One app has one store for each environment: every Worker of the repo that reads switches reads the same one.
  for (const [where, ids] of [["live", new Set(liveStoreIds)], ["pre-prod", new Set(storeIds((config) => config?.env?.[PREPROD]))]]) {
    if (ids.size > 1) {
      results.push({ file: "kv_namespaces", worker: null, twin: null, notes: [],
        refusals: [{ rule: "C9", message: `the repo's configs bind ${FLAGS_BINDING} to ${ids.size} different ${where} stores (${[...ids].join(", ")}); an app has one switch store for each environment` }] });
    }
  }
  const livePaths = opts.livePaths ?? [];
  if (livePaths.length > 0 && configs.every(({ config }) => list(config?.routes).length > 0)) {
    results.push({ file: "--path", worker: null, twin: null, notes: [],
      refusals: [{ rule: "C2", message: `--path ${livePaths.join(", ")} was given, but every config states its live routes itself; --path is only for a Worker whose live routes are attached outside its config` }] });
  }
  return { ok: results.every((r) => r.refusals.length === 0), results };
}

export function formatCheckEnv({ ok, results }, { domain }) {
  const lines = [];
  for (const result of results) {
    if (result.refusals.length === 0) lines.push(`✓ ${result.file}: ${result.twin} shares nothing with ${result.worker}`);
    for (const { rule, message } of result.refusals) lines.push(`✗ ${result.file} [${rule}]: ${message}`);
    for (const note of result.notes) lines.push(`· ${result.file}: ${note}`);
  }
  lines.push(ok ? `pre-prod (${preprodHost(domain)}) is isolated from ${domain} in ${results.length} config(s)`
    : `refusing: a pre-prod deploy of this repo could touch a live resource`);
  return lines.join("\n");
}
