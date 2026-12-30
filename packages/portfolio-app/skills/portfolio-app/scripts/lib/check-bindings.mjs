// check-bindings: what each pre-prod Worker is wired to, asked of Cloudflare.
//
// Why it exists. A token that may deploy a pre-prod Worker may deploy it wired to any
// database, bucket or settings store of the account: Cloudflare asks for no permission on
// the resource that is bound. check-env reads the config a deploy job is about to use, so it
// says nothing about a deploy made outside a job with the raw token. This reads the Workers
// themselves. It is detection, not prevention.
//
// What it refuses, for the pre-prod Worker of every config:
//   a binding that is not the pre-prod twin of the live config's binding of the same name
//     (D1 `<db>-preprod` by the id Cloudflare gives that name, R2 `<bucket>-preprod`, service
//     `<service>-preprod`, FLAGS the store `<repo>-flags-preprod`), a send_email binding that
//     is not limited to destinations env.preprod states, and any kind of binding that is not
//     known to reach no resource
//   a workers.dev address or preview addresses that are on
//   a route or Custom Domain anywhere but `preprod.<zone>`
// A binding the Worker lacks reaches nothing and is not refused. Both the Worker's settings
// (its newest version) and every version it is serving are read. Reads only. A message never
// holds an email address or an id of the account.

import { activeDeployment, getWorkerSettings, getWorkerSubdomain, getWorkerVersion, listD1, listWorkerDomains, listWorkerRoutes, listZones } from "./cloudflare.mjs";
import { databasesOf } from "./configs.mjs";
import { PREPROD, PRODUCTION, preprodHost, twinName } from "./env.mjs";
import { listStores, storeName } from "./flags-store.mjs";
import { parseRoute } from "./check-env.mjs";

/** Binding kinds that hold a value or the Worker's own files and name no resource of the account. */
const HARMLESS_BINDINGS = ["plain_text", "json", "secret_text", "secret_key", "assets", "version_metadata"];
const FLAGS_BINDING = "FLAGS";

const list = (v) => (Array.isArray(v) ? v : []);
const destinationsOf = (entry) => [entry?.destination_address, ...list(entry?.allowed_destination_addresses)]
  .filter((a) => typeof a === "string" && a !== "").map((a) => a.toLowerCase());
const once = (load) => {
  let loaded = null;
  return () => (loaded ??= load());
};

/** Why `bound` (one binding as Cloudflare lists it) is not allowed on the pre-prod twin of `config`, or null. */
async function bindingProblem(bound, config, account) {
  const named = (entries, field = "binding") => list(entries).find((e) => e?.[field] === bound.name);
  const where = `binding "${bound.name}"`;
  const absent = (kind) => `${where} is a ${kind} the live config does not bind under that name`;
  if (HARMLESS_BINDINGS.includes(bound.type)) return null;
  if (bound.type === "d1") {
    const live = named(config.d1_databases);
    if (!live) return absent("D1 database");
    const twin = twinName(live.database_name);
    const id = bound.database_id ?? bound.id;
    const databases = await account.databases();
    if (databases.some((d) => d.uuid === id && d.name === twin)) return null;
    const other = databases.find((d) => d.uuid === id);
    return `${where} is wired to ${other ? `database "${other.name}"` : "a database the account does not list"}, not "${twin}"`;
  }
  if (bound.type === "r2_bucket") {
    const live = named(config.r2_buckets);
    if (!live) return absent("R2 bucket");
    const twin = twinName(live.bucket_name);
    return bound.bucket_name === twin ? null : `${where} is wired to bucket "${bound.bucket_name}", not "${twin}"`;
  }
  if (bound.type === "service") {
    const live = named(config.services);
    if (!live) return absent("service");
    const twin = twinName(live.service);
    return bound.service === twin ? null : `${where} is wired to Worker "${bound.service}", not "${twin}"`;
  }
  if (bound.type === "kv_namespace") {
    if (bound.name !== FLAGS_BINDING || !named(config.kv_namespaces)) return absent("key-value store");
    const { title, stores } = await account.stores();
    if (stores.some((s) => s.id === bound.namespace_id && s.title === title)) return null;
    const other = stores.find((s) => s.id === bound.namespace_id);
    return `${where} is wired to ${other ? `store "${other.title}"` : "a store the account does not list"}, not "${title}"`;
  }
  if (bound.type === "send_email") {
    if (!named(config.send_email, "name")) return absent("send_email");
    const stated = destinationsOf(list(config.env?.[PREPROD]?.send_email).find((e) => e?.name === bound.name));
    const wired = destinationsOf(bound);
    if (wired.length === 0) return `${where} may send email to any address`;
    const others = wired.filter((a) => !stated.includes(a)).length;
    return others === 0 ? null : `${where} may send email to ${others} address(es) env.${PREPROD} does not state`;
  }
  return `${where} is of kind "${bound.type}", which check-bindings cannot tie to a pre-prod resource; the rule belongs in the tool`;
}

/** Everything wired to `worker` now: its settings, and each version it is serving. Null when Cloudflare has no such Worker. */
async function boundTo(cf, worker) {
  const settings = await getWorkerSettings(cf, worker);
  if (settings === null) return null;
  const bindings = [...list(settings.bindings)];
  for (const { version_id } of (await activeDeployment(cf, worker))?.versions ?? []) {
    const version = await getWorkerVersion(cf, worker, version_id);
    if (!Array.isArray(version?.resources?.bindings)) throw new Error(`Cloudflare's answer for the version Worker "${worker}" is serving lists no bindings, so what it is wired to is not known`);
    bindings.push(...version.resources.bindings);
  }
  return bindings;
}

/** The routes and Custom Domains of `workers` that are not on a pre-prod hostname: `[{ worker, message }]`. */
async function liveAddresses(cf, workers) {
  const zones = await listZones(cf);
  if (zones.length === 0) throw new Error("the token sees no zone, so the routes of the pre-prod Workers cannot be read (it needs Zone Read and Workers Routes Read)");
  const found = [];
  for (const zone of zones) {
    for (const route of await listWorkerRoutes(cf, zone.id)) {
      if (workers.includes(route.script) && parseRoute(route.pattern).host !== preprodHost(zone.name)) {
        found.push({ worker: route.script, message: `route ${route.pattern} is not on ${preprodHost(zone.name)}` });
      }
    }
  }
  for (const domain of await listWorkerDomains(cf)) {
    if (workers.includes(domain.service) && domain.hostname !== preprodHost(domain.zone_name)) {
      found.push({ worker: domain.service, message: `Custom Domain ${domain.hostname} is not ${preprodHost(domain.zone_name)}` });
    }
  }
  return found;
}

/**
 * Read-only. `configs` are the repo's loaded Worker configs; `repo()` names the repo, asked
 * only when a Worker is wired to a key-value store. `{ ok, results: [{ worker, ok, reason }] }`,
 * one result for each problem and one for each Worker with none. A read Cloudflare refuses
 * throws: what cannot be read is not known to be safe.
 */
export async function checkBindings(cf, { configs, repo }) {
  const account = {
    databases: once(() => listD1(cf)),
    stores: once(async () => ({ title: storeName(repo(), PREPROD), stores: await listStores(cf) })),
  };
  const workers = configs.map(({ config }) => twinName(config.name));
  const addresses = await liveAddresses(cf, workers);
  const results = [];
  for (const { config } of configs) {
    const worker = twinName(config.name);
    const problems = [];
    const bindings = await boundTo(cf, worker);
    if (bindings === null) {
      problems.push("does not exist (renamed or deleted?)");
    } else {
      for (const bound of bindings) problems.push(await bindingProblem(bound, config, account));
      const { enabled, previews_enabled } = (await getWorkerSubdomain(cf, worker)) ?? {};
      if (enabled !== false) problems.push("its workers.dev address is not off");
      if (previews_enabled !== false) problems.push("its preview addresses are not off");
    }
    problems.push(...addresses.filter((a) => a.worker === worker).map((a) => a.message));
    const distinct = [...new Set(problems.filter(Boolean))];
    if (distinct.length === 0) {
      const names = databasesOf(config, PRODUCTION).map((d) => `"${twinName(d.name)}"`);
      results.push({ worker, ok: true, reason: `Worker "${worker}" is wired to pre-prod resources only${names.length > 0 ? ` (D1 ${names.join(", ")})` : ""}, has no public address of its own and no live route` });
    }
    for (const problem of distinct) results.push({ worker, ok: false, reason: `Worker "${worker}": ${problem}` });
  }
  return { ok: results.every((r) => r.ok), results };
}
