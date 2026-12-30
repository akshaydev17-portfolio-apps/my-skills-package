// The settings-store backup, as bootstrap-site sets it up: a private bucket whose objects cannot
// be deleted or overwritten for 90 days and are removed after 400, and the Worker on a daily
// timer (../worker/settings-backup.mjs) bound to that bucket and to every switch store of the
// account. The Worker holds no API key. Everything here is done with the setup token, on the
// owner's machine, and is planned before it is applied.
//
// Which stores: every key-value store of the account named `<repo>-flags` or
// `<repo>-flags-preprod`. The bootstrap that creates a store uploads the Worker again with it
// (flags-bootstrap.mjs), so an app needs no step of its own.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  bucketPublicAddresses,
  createR2Bucket,
  findR2Bucket,
  getBucketRules,
  getWorkerBindings,
  getWorkerSchedules,
  getWorkerSubdomain,
  putBucketRules,
  setWorkerSchedules,
  setWorkerSubdomain,
  uploadWorkerModule,
} from "./cloudflare.mjs";
import { KV_PERMISSION, listStores } from "./flags-store.mjs";

export const BACKUP_WORKER = "site-settings-backup";
export const BACKUP_BUCKET = "site-settings-backup";
export const BACKUP_CRON = "23 3 * * *";
export const LOCK_DAYS = 90;
export const EXPIRY_DAYS = 400;
export const BACKUP_COMPATIBILITY_DATE = "2026-10-01";
const MODULE = "settings-backup.mjs";
const RULE_ID = "portfolio-app settings backup";
const DAY_SECONDS = 86_400;

export const backupSource = () => readFileSync(new URL(`../worker/${MODULE}`, import.meta.url), "utf8");
const sourceHash = () => createHash("sha256").update(`${BACKUP_COMPATIBILITY_DATE}\n${backupSource()}`).digest("hex");

export const isSwitchStore = (title) => /-flags(-preprod)?$/.test(title);
const bindingName = (title) => `STORE_${title.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
const switchStores = async (cf) => (await listStores(cf)).filter((s) => isSwitchStore(s.title)).sort((a, b) => a.title.localeCompare(b.title));
const storesText = (stores) => JSON.stringify(stores.map(({ title }) => ({ title, binding: bindingName(title) })));

const refused = (err) => err.status === 401 || err.status === 403;

const lockRule = () => ({ id: RULE_ID, enabled: true, prefix: "", condition: { type: "Age", maxAgeSeconds: LOCK_DAYS * DAY_SECONDS } });
const expiryRule = () => ({ id: RULE_ID, enabled: true, conditions: { prefix: "" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: EXPIRY_DAYS * DAY_SECONDS } } });

/** A lock rule that holds every object for 90 days or longer. */
const holds = (rule) => rule.enabled && !rule.prefix &&
  (rule.condition?.type === "Indefinite" || (rule.condition?.type === "Age" && rule.condition.maxAgeSeconds >= LOCK_DAYS * DAY_SECONDS));

/** A lifecycle rule that would delete snapshots before 400 days, or on a date. */
const deletesEarly = (rule) => {
  const condition = rule.enabled ? rule.deleteObjectsTransition?.condition : null;
  return Boolean(condition) && !(condition.type === "Age" && condition.maxAge >= EXPIRY_DAYS * DAY_SECONDS);
};

/** The Worker as Cloudflare has it: `{ found: false }`, or whether it is ours, what it binds, and whether that is what `stores` asks. */
async function readWorker(cf, stores) {
  const bindings = await getWorkerBindings(cf, BACKUP_WORKER);
  if (bindings === null) return { found: false };
  const text = (name) => bindings.find((b) => b.type === "plain_text" && b.name === name)?.text;
  if (text("STORES") === undefined || text("SOURCE_SHA256") === undefined) return { found: true, ours: false };
  const bound = new Map(bindings.filter((b) => b.type === "kv_namespace").map((b) => [b.name, b.namespace_id]));
  const bucket = bindings.find((b) => b.type === "r2_bucket" && b.name === "BACKUP")?.bucket_name;
  const same = text("SOURCE_SHA256") === sourceHash() && bucket === BACKUP_BUCKET && text("STORES") === storesText(stores) &&
    bound.size === stores.length && stores.every((s) => bound.get(bindingName(s.title)) === s.id);
  return { found: true, ours: true, same, bound };
}

const notOurs = `a Worker "${BACKUP_WORKER}" exists and was not made by this tool; it is not overwritten — rename or delete it, then re-run`;

/** Read-only. `[{ step: "backup", kind, state, summary }]`, as bootstrap-site's other actions. */
export async function planBackup({ cf }) {
  const actions = [];
  const add = (kind, state, summary, extra = {}) => actions.push({ step: "backup", kind, state, summary, ...extra });
  const asking = async (kind, permission, read) => {
    try {
      await read();
    } catch (err) {
      if (!refused(err)) throw err;
      add(kind, "conflict", `the setup token was refused (${err.message}) — add "${permission}" to it; see the README's keychain table`);
    }
  };

  let stores = null;
  await asking("stores", KV_PERMISSION, async () => { stores = await switchStores(cf); });

  await asking("bucket", "Workers R2 Storage: Edit", async () => {
    const bucket = await findR2Bucket(cf, BACKUP_BUCKET);
    if (!bucket) {
      add("bucket", "create", `create private bucket "${BACKUP_BUCKET}"`);
      add("lock", "create", `lock it: no object can be deleted or overwritten for ${LOCK_DAYS} days`);
      add("lifecycle", "create", `delete its objects after ${EXPIRY_DAYS} days`);
      return;
    }
    const open = await bucketPublicAddresses(cf, BACKUP_BUCKET);
    if (open.length > 0) add("bucket", "conflict", `bucket "${BACKUP_BUCKET}" is public at ${open.join(", ")}; turn that off in the dashboard, then re-run`);
    else add("bucket", "ok", `bucket "${BACKUP_BUCKET}" exists and is private`);
    if ((await getBucketRules(cf, BACKUP_BUCKET, "lock")).some(holds)) add("lock", "ok", `its objects are locked for at least ${LOCK_DAYS} days`);
    else add("lock", "create", `lock it: no object can be deleted or overwritten for ${LOCK_DAYS} days`);
    const rules = await getBucketRules(cf, BACKUP_BUCKET, "lifecycle");
    const early = rules.filter(deletesEarly);
    if (early.length > 0) add("lifecycle", "conflict", `bucket "${BACKUP_BUCKET}" has a lifecycle rule that deletes objects before ${EXPIRY_DAYS} days (${early.map((r) => `"${r.id}"`).join(", ")}); remove it in the dashboard, then re-run`);
    else if (rules.some((r) => r.enabled && !r.conditions?.prefix && r.deleteObjectsTransition)) add("lifecycle", "ok", `its objects are deleted after ${EXPIRY_DAYS} days or later`);
    else add("lifecycle", "create", `delete its objects after ${EXPIRY_DAYS} days`);
  });

  if (stores === null) return actions;
  const titles = stores.map((s) => `"${s.title}"`).join(", ") || "no store yet";
  await asking("worker", "Workers Scripts: Edit", async () => {
    const worker = await readWorker(cf, stores);
    if (worker.found && !worker.ours) return add("worker", "conflict", notOurs);
    if (!worker.found) {
      add("worker", "create", `create Worker "${BACKUP_WORKER}" with no API key, bound to the bucket and to ${titles}; it runs daily (cron "${BACKUP_CRON}"), with no route and no workers.dev address`);
      return;
    }
    if (!worker.same) add("worker", "create", `upload Worker "${BACKUP_WORKER}" again, bound to the bucket and to ${titles}`);
    else add("worker", "ok", `Worker "${BACKUP_WORKER}" is bound to the bucket and to ${titles}`);
    const crons = await getWorkerSchedules(cf, BACKUP_WORKER);
    if (crons.length === 1 && crons[0] === BACKUP_CRON) add("schedule", "ok", `it runs daily (cron "${BACKUP_CRON}")`);
    else add("schedule", "create", `set its timer to cron "${BACKUP_CRON}" (it has ${crons.length === 0 ? "none" : crons.map((c) => `"${c}"`).join(", ")})`);
    const address = await getWorkerSubdomain(cf, BACKUP_WORKER);
    if (address?.enabled || address?.previews_enabled) add("address", "create", `turn its workers.dev and preview addresses off`);
  });
  return actions;
}

async function upload(cf, stores) {
  const source = backupSource();
  await uploadWorkerModule(cf, BACKUP_WORKER, {
    module: MODULE, source, compatibilityDate: BACKUP_COMPATIBILITY_DATE, message: "portfolio-app settings backup",
    observability: { enabled: true },
    bindings: [
      { type: "r2_bucket", name: "BACKUP", bucket_name: BACKUP_BUCKET },
      ...stores.map((s) => ({ type: "kv_namespace", name: bindingName(s.title), namespace_id: s.id })),
      { type: "plain_text", name: "STORES", text: storesText(stores) },
      { type: "plain_text", name: "SOURCE_SHA256", text: sourceHash() },
    ],
  });
}

const addressOff = (cf) => setWorkerSubdomain(cf, BACKUP_WORKER, { enabled: false, previewsEnabled: false });

/** Carries out the "create" actions of a backup plan: the bucket and its rules before the Worker that writes to it. */
export async function applyBackup({ cf, log }, actions) {
  const conflicts = actions.filter((a) => a.state === "conflict");
  if (conflicts.length > 0) throw new Error(`refusing to apply: ${conflicts.length} conflict(s) in the plan`);
  const wants = (kind) => actions.some((a) => a.kind === kind && a.state === "create");
  if (wants("bucket")) {
    await createR2Bucket(cf, BACKUP_BUCKET);
    log(`  + created bucket "${BACKUP_BUCKET}"`);
  }
  // A PUT takes the whole list: the rules a bucket has are kept, the tool's own is replaced.
  for (const [kind, rule, said] of [["lock", lockRule(), `locked its objects for ${LOCK_DAYS} days`], ["lifecycle", expiryRule(), `set its objects to be deleted after ${EXPIRY_DAYS} days`]]) {
    if (!wants(kind)) continue;
    const kept = (await getBucketRules(cf, BACKUP_BUCKET, kind)).filter((r) => r.id !== RULE_ID);
    await putBucketRules(cf, BACKUP_BUCKET, kind, [...kept, rule]);
    log(`  + ${said}`);
  }
  if (wants("worker")) {
    const stores = await switchStores(cf);
    await upload(cf, stores);
    await addressOff(cf);
    await setWorkerSchedules(cf, BACKUP_WORKER, [BACKUP_CRON]);
    log(`  + uploaded Worker "${BACKUP_WORKER}" (${stores.length} store(s)), workers.dev and previews off, timer "${BACKUP_CRON}"`);
    return;
  }
  if (wants("address")) {
    await addressOff(cf);
    log(`  + turned the workers.dev and preview addresses of "${BACKUP_WORKER}" off`);
  }
  if (wants("schedule")) {
    await setWorkerSchedules(cf, BACKUP_WORKER, [BACKUP_CRON]);
    log(`  + set the timer of "${BACKUP_WORKER}" to "${BACKUP_CRON}"`);
  }
}

/** For the bootstrap of one store: whether the backup Worker binds it, `{ state, summary }`. `store` is null when it is about to be created. */
export async function planBackupStore(cf, { title, store }) {
  let worker;
  try {
    worker = await readWorker(cf, []);
  } catch (err) {
    if (!refused(err)) throw err;
    return { state: "warn", summary: `the setup token may not read the backup Worker (${err.message}), so whether "${title}" is backed up is not known: add "Workers Scripts: Edit" to it, then run bootstrap-site --env preprod` };
  }
  if (!worker.found) return { state: "info", summary: `there is no backup Worker yet, so "${title}" is not backed up: run bootstrap-site --env preprod` };
  if (!worker.ours) return { state: "warn", summary: notOurs };
  if (store && worker.bound.get(bindingName(title)) === store.id) return { state: "ok", summary: `the backup Worker copies "${title}" daily` };
  return { state: "create", summary: `add "${title}" to the backup Worker` };
}

/** Uploads the backup Worker again, bound to every switch store the account has now. */
export async function rebindBackup({ cf, log }) {
  const stores = await switchStores(cf);
  await upload(cf, stores);
  await addressOff(cf);
  await setWorkerSchedules(cf, BACKUP_WORKER, [BACKUP_CRON]);
  log(`  + the backup Worker now copies ${stores.map((s) => `"${s.title}"`).join(", ")}`);
}
