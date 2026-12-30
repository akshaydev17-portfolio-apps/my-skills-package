// bootstrap's step for feature switches: the app's switch store in one environment.
//
// Plan, then apply, as every bootstrap step. The plan reads only. It says plainly when a
// token lacks the permission the store needs, and which token:
//   - the setup token creates the store. Without "Workers KV Storage: Edit" the plan is a
//     conflict and nothing is created.
//   - the deploy token turns switches (the flags commands) and deploys the Workers that bind
//     the store. The plan can only see whether it may READ key-value stores; whether it may
//     write is known at the first write, and the plan says so.
//
// The store's id goes into every Worker config of the repo, as the FLAGS binding of that
// environment. A config that carries the placeholder gets the id written in; any other
// config is left alone and the line to add is printed.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planBackupStore, rebindBackup } from "./backup.mjs";
import { bindingsOf } from "./configs.mjs";
import { PREPROD, PRODUCTION } from "./env.mjs";
import { FLAGS_FILE } from "./flags-file.mjs";
import { FLAGS_BINDING, KV_PERMISSION, createStore, listStores, storeName } from "./flags-store.mjs";
import { DEPLOY_TOKEN_ACCOUNT, SETUP_TOKEN_ACCOUNT } from "./local.mjs";

/** What a config holds in place of the store's id until the store exists; one for each environment, so a text replace cannot mix them up. */
export const KV_PLACEHOLDERS = { [PRODUCTION]: "REPLACE_AFTER_kv_create", [PREPROD]: "REPLACE_AFTER_kv_create_preprod" };

/** Whether a bootstrap of this clone includes the store step: the repo declares switches. */
export const usesFlags = (cloneDir) => existsSync(join(cloneDir, FLAGS_FILE));

const refused = (err) => err.status === 401 || err.status === 403;
const section = (environment) => (environment === PREPROD ? `env.${PREPROD}` : "the top level");
const bindingLine = (id) => `"kv_namespaces": [{ "binding": "${FLAGS_BINDING}", "id": "${id}" }]`;

/**
 * The actions for `repo`'s switch store in `environment`:
 * `[{ step: "flags", kind: "store" | "deploy-token" | "binding" | "backup", state, summary, … }]`.
 * `cf` carries the setup token; `deployCf()` gives the deploy token when it is needed.
 */
export async function planFlagStore({ cf, deployCf }, { repo, environment, configs }) {
  const title = storeName(repo, environment);
  const actions = [];
  const line = (kind, state, summary, extra = {}) => actions.push({ step: "flags", kind, state, summary, ...extra });

  // Both tokens are asked, even when the first is refused: the owner is then told about both at once.
  let store = null;
  let known = true;
  try {
    store = (await listStores(cf)).find((s) => s.title === title) ?? null;
  } catch (err) {
    if (!refused(err)) throw err;
    known = false;
    line("store", "conflict", `the setup token (keychain account ${SETUP_TOKEN_ACCOUNT}) may not read or create key-value stores — add "${KV_PERMISSION}" to it; "${title}" cannot be looked for or created until then`);
  }
  if (store) line("store", "ok", `key-value store "${title}" exists (id ${store.id})`, { id: store.id });
  else if (known) line("store", "create", `create key-value store "${title}"`, { title });

  try {
    await listStores(deployCf());
    line("deploy-token", "ok", `the deploy token may read key-value stores (whether it may also write is known only at the first flip; it needs "${KV_PERMISSION}")`);
  } catch (err) {
    if (!refused(err)) throw err;
    line("deploy-token", "warn", `the deploy token (keychain account ${DEPLOY_TOKEN_ACCOUNT}, and the CLOUDFLARE_API_TOKEN secret of the GitHub environment ${PRODUCTION}) may not read key-value stores — add "${KV_PERMISSION}" to it; until then no switch can be shown or turned, and a deploy of a Worker that binds the store may be refused`);
  }
  if (!known) return actions;

  const backup = await planBackupStore(cf, { title, store });
  line("backup", backup.state, backup.summary);

  for (const { file, path, config } of configs) {
    const entry = (bindingsOf(config, environment).kv_namespaces ?? []).find((e) => e?.binding === FLAGS_BINDING);
    if (!entry) {
      line("binding", "info", `${file} does not bind ${FLAGS_BINDING} in ${section(environment)}; when its Worker reads switches, add there: ${bindingLine(store?.id ?? "<the id, printed by --apply>")}`, { file, add: true });
    } else if (store && entry.id === store.id) {
      line("binding", "ok", `${file} binds ${FLAGS_BINDING} to "${title}" in ${section(environment)}`);
    } else if (entry.id === KV_PLACEHOLDERS[environment]) {
      line("binding", "create", `write the store's id over ${KV_PLACEHOLDERS[environment]} in ${file}`, { file, path, placeholder: KV_PLACEHOLDERS[environment] });
    } else {
      line("binding", "conflict", `${file} binds ${FLAGS_BINDING} in ${section(environment)} to ${entry.id === undefined ? "nothing" : `"${entry.id}"`}, which is not "${title}"${store ? ` (id ${store.id})` : ", a store that does not exist yet"}; put ${KV_PLACEHOLDERS[environment]} or the right id there`);
    }
  }
  return actions;
}

const MARK = { ok: "✓", create: "+", warn: "!", conflict: "✗", info: "·" };

/** The step's plan as text. `only` is `bootstrap --flags-only`, which prints its own first and last line. */
export function formatFlagStorePlan(actions, { repo, environment, apply, only }) {
  const lines = [];
  if (only) lines.push(`portfolio-app bootstrap ${repo}${environment === PREPROD ? ` --env ${PREPROD}` : ""} --flags-only — ${apply ? "applying" : "plan only; nothing changes without --apply"}`);
  lines.push(`Switch store (${environment})`);
  for (const a of actions) lines.push(`  ${MARK[a.state]} ${a.summary}`);
  const creates = actions.filter((a) => a.state === "create").length;
  const conflicts = actions.filter((a) => a.state === "conflict").length;
  if (only || conflicts > 0) {
    lines.push(conflicts > 0 ? `${conflicts} conflict(s) in the switch store step — resolve them before --apply`
      : creates > 0 ? `${creates} change(s) planned` : "nothing to create — the switch store is set up");
  }
  return lines.join("\n");
}

/** Creates the store when the plan says so and writes its id over the placeholder in each config that carries one. */
export async function applyFlagStore({ cf, log }, actions) {
  let id = actions.find((a) => a.kind === "store")?.id ?? null;
  for (const action of actions) {
    if (action.kind === "store" && action.state === "create") {
      ({ id } = await createStore(cf, action.title));
      log(`  + created key-value store "${action.title}" (id ${id})`);
    }
    if (action.kind === "binding" && action.state === "create") {
      // The placeholder is replaced as a whole quoted string, so the other environment's (a longer word) is not touched.
      writeFileSync(action.path, readFileSync(action.path, "utf8").split(`"${action.placeholder}"`).join(`"${id}"`));
      log(`  + wrote the store's id into ${action.file}`);
    }
    if (action.kind === "binding" && action.add && action.state === "info" && id) log(`  · ${action.file}: ${bindingLine(id)}`);
  }
}

/** Gives the store to the backup Worker when the plan says so: a bootstrap's last step, so that a failure here leaves the app's own setup whole. */
export async function applyStoreBackup({ cf, log }, actions) {
  if (!actions.some((a) => a.kind === "backup" && a.state === "create")) return;
  try {
    await rebindBackup({ cf, log });
  } catch (err) {
    throw new Error(`everything else of this bootstrap is set up, but the backup Worker could not be given the store (${err.message}); run "portfolio-app bootstrap-site --env ${PREPROD} --apply"`);
  }
}
