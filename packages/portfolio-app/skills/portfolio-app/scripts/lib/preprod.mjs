// bootstrap --env preprod: an app's pre-prod twins, planned and (only with --apply) made.
//
// It is a different job from bootstrap without --env, which sets up an app's place on the
// live site, so it lives here and leaves that code path as it was. Here there is no
// sign-in app to create and no route to attach: one sign-in app already covers the whole
// pre-prod hostname (bootstrap-site makes it, and this command refuses to go on without
// it), and pre-prod routes are written in each `env.preprod`.
//
// What it does, for every Worker config of the repo:
//   D1        finds or creates `<db>-preprod`, and writes its id over a placeholder in
//             `env.preprod.d1_databases` (when the block is not written yet, it prints the id
//             for the pull request that adds it)
//   R2        finds or creates `<bucket>-preprod`
//   Workers   creates each `<worker>-preprod` that Cloudflare does not report, as an inert
//             placeholder, and waits until Cloudflare reports it, so that the app's first
//             pre-prod deploy does not create it (workers.mjs has the why and the rules; a
//             Worker that exists is never uploaded to, and one that still serves the
//             placeholder is waited for again)
//   GitHub    the `preprod` environment, the account id and this app's own pre-prod deploy
//             token (keychain `cloudflare-preprod-token-<repo name>`, never the live deploy
//             token; the keychain entry is deleted once GitHub has it); for an app with a
//             database, the `preprod-data` environment with the data token, the account id and
//             PREPROD_OWNER_EMAIL; and the service token's two values when the keychain holds them; with --access-vars, ACCESS_AUD (the
//             whole-host app's) and ACCESS_TEAM_DOMAIN, in `preprod` only; for an app that
//             declares a column, contact or free text, PREPROD_OWNER_EMAIL, the one address a
//             seed leaves as it is (contacts.mjs), taken from the config and never printed
//   secrets   the Worker secrets the app lists in `preprod/secrets.json`, set in the same
//             run that creates the Worker: they are set after it, on a Worker that by then
//             exists, with the call the tool always used for an existing Worker
//
// Every name is derived from the live one (see env.mjs) and the plan prints only the
// pre-prod names. Planning reads; nothing is written without --apply.
//
// `preprod/secrets.json`, in the app's repo, lists each pre-prod Worker's secrets by the
// config that deploys it:
//   { "backend/wrangler.jsonc": { "KEY_ENCRYPTION_KEY": "generate", "ADMIN_EMAILS": "allowed-emails", "X": "owner" } }
// "generate" is 32 random bytes, base64; "allowed-emails" is the config's `allowedEmails`,
// comma-separated; "owner" is a value only the owner has, which the tool reports and never
// sets. A value is never copied from the live Worker: its secrets cannot be read back.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createD1,
  createR2Bucket,
  findD1,
  findR2Bucket,
  listAccessApps,
  listAccessPolicies,
  listServiceTokens,
  listWorkerSecretNames,
  putWorkerSecret,
} from "./cloudflare.mjs";
import { inspectHostAccess } from "./check-access.mjs";
import { loadWorkerConfigs } from "./configs.mjs";
import { CONTACTS_FILE, OWNER_EMAIL_SECRET, coverageProblems, declaresColumns, liveDatabases, ownerAddress, readContactColumns } from "./contacts.mjs";
import { PREPROD, PREPROD_DATA, PREPROD_DATA_TOKEN_ACCOUNT, SERVICE_TOKEN_KEYCHAIN, SERVICE_TOKEN_NAME, SERVICE_TOKEN_SECRETS, preprodHost, preprodTokenAccount, twinName } from "./env.mjs";
import {
  DEPLOY_TOKEN_ACCOUNT,
  KEYCHAIN_SERVICE,
  POLICY_NAME,
  cloneRepo,
  ghCreateEnvironment,
  ghEnvironmentExists,
  ghSecretNames,
  ghSetSecret,
  ghSetVariable,
  ghVariables,
  keychainDelete,
  keychainHas,
  keychainRead,
} from "./local.mjs";
import { applyWorker, planWorkers, waitsSummary } from "./workers.mjs";
import { D1_PLACEHOLDERS, parseJsonc, replacePlaceholder } from "./wrangler-config.mjs";

export const SECRETS_FILE = "preprod/secrets.json";
const SECRET_MARKS = ["generate", "allowed-emails", "owner"];
const R2_SCOPE = "Account · Workers R2 Storage · Edit";

const audOf = (app) => (typeof app?.aud === "string" && app.aud !== "" ? app.aud : null);
const distinct = (items) => [...new Set(items.filter((i) => typeof i === "string" && i !== ""))];

/** The whole-host sign-in app must exist and be sound; this command never creates it. */
async function planAccess({ cf }, { config }) {
  const host = preprodHost(config.domain);
  const apps = await listAccessApps(cf);
  const policies = await listAccessPolicies(cf);
  let tokens = null;
  try {
    tokens = await listServiceTokens(cf);
  } catch (err) {
    if (err.status !== 401 && err.status !== 403) throw err;
  }
  const found = inspectHostAccess(apps, policies, { host, policyName: POLICY_NAME, serviceTokens: tokens, tokensComplete: true });
  const line = (kind, state, summary, extra = {}) => ({ step: "access", kind, state, summary, ...extra });
  const actions = found.problems.map((problem) => line("app-problem", "conflict", problem));
  if (found.app && found.problems.length === 0) {
    actions.push(line("app", "ok", `Access app "${found.app.name}" guards the whole of ${host}${audOf(found.app) ? ` (AUD ${audOf(found.app)})` : ""}`, { aud: audOf(found.app), name: found.app.name }));
  }
  for (const note of found.notes) actions.push(line("note", "info", note));
  return actions;
}

/** The pre-prod database of one config: found or to be created, and its id written into `env.preprod` when a placeholder waits for it. */
async function planD1({ cf }, { file, path, config }, known) {
  const line = (kind, state, summary, extra = {}) => ({ step: "d1", kind, state, summary, ...extra });
  const liveNames = distinct((config.d1_databases ?? []).map((e) => e?.database_name));
  if (liveNames.length === 0) return [];
  if (liveNames.length > 1) {
    return [line("d1", "conflict", `${file} binds ${liveNames.length} databases; bootstrap handles one per Worker config`)];
  }
  const twin = twinName(liveNames[0]);
  const actions = [];
  if (!known.has(twin)) {
    const existing = await findD1(cf, twin);
    known.set(twin, existing?.uuid ?? null);
    actions.push(existing
      ? line("d1-database", "ok", `D1 database "${twin}" exists (${existing.uuid})`, { name: twin, databaseId: existing.uuid })
      : line("d1-database", "create", `create D1 database "${twin}"`, { name: twin }));
  }
  const databaseId = known.get(twin);
  const entries = (config.env?.[PREPROD]?.d1_databases ?? []).filter((e) => e?.database_name === twin);
  const strays = (config.env?.[PREPROD]?.d1_databases ?? []).filter((e) => e?.database_name !== twin);
  if (strays.length > 0) {
    actions.push(line("d1-config", "conflict", `${file}: env.${PREPROD}.d1_databases names ${distinct(strays.map((e) => e?.database_name)).map((n) => `"${n}"`).join(", ") || "an entry without a database_name"}; the pre-prod database is "${twin}"`));
  } else if (entries.length === 0) {
    actions.push(line("d1-config", "info", `${file} has no env.${PREPROD}.d1_databases entry yet — the pull request that adds it names "${twin}" with database_id ${databaseId ?? "<printed by --apply, once the database exists>"}`, { name: twin, announce: true }));
  } else if (entries.some((e) => D1_PLACEHOLDERS.includes(e.database_id))) {
    actions.push(line("d1-config", "create", `write the database_id of "${twin}" into env.${PREPROD} of ${path}; commit it through the normal delivery path`, { path, name: twin, databaseId }));
  } else if (databaseId && entries.every((e) => e.database_id === databaseId)) {
    actions.push(line("d1-config", "ok", `${file}: env.${PREPROD} already carries the database_id of "${twin}"`));
  } else {
    actions.push(line("d1-config", "conflict", `${file}: env.${PREPROD} carries a database_id for "${twin}" that is not ${databaseId ? `the id of the database by that name (${databaseId})` : "that of any database: none by that name exists"}`));
  }
  return actions;
}

async function planR2({ cf }, { file, config }, known) {
  const line = (state, summary, extra = {}) => ({ step: "r2", kind: "r2-bucket", state, summary, ...extra });
  const actions = [];
  for (const live of distinct((config.r2_buckets ?? []).map((e) => e?.bucket_name))) {
    const twin = twinName(live);
    if (known.has(twin)) continue;
    known.add(twin);
    if (twin.length > 63) {
      actions.push(line("conflict", `${file}: "${twin}" is ${twin.length} characters, and an R2 bucket name holds 63`));
      continue;
    }
    try {
      actions.push((await findR2Bucket(cf, twin)) ? line("ok", `R2 bucket "${twin}" exists`) : line("create", `create R2 bucket "${twin}"`, { name: twin }));
    } catch (err) {
      if (err.status !== 401 && err.status !== 403) throw err;
      actions.push(line("conflict", `the setup token may not read R2 buckets (${err.message}) — add "${R2_SCOPE}" to it; see the README's keychain table`));
    }
  }
  return actions;
}

/**
 * The secret a seed reads the owner's address from. Planned for an app that declares a
 * column, contact or free text; the plan says where the value comes from and never the value. A repo with a database
 * and no declaration is told that `check-env` and `seed` refuse it, which is theirs to enforce.
 */
function planOwnerEmail({ present, environment, cloneDir, configs, config }, line) {
  const listed = readContactColumns(cloneDir);
  const problems = coverageProblems(listed, liveDatabases(configs));
  // Said once: the same repo is planned for each environment that holds the secret.
  if (problems.length > 0) return environment === PREPROD ? problems.map((problem) => line("gh-secret", "warn", `${problem}. check-env, seed and migrate --env ${PREPROD} refuse until it is there`)) : [];
  if (!declaresColumns(listed)) return [];
  if (present.includes(OWNER_EMAIL_SECRET)) return [line("gh-secret", "ok", `secret ${OWNER_EMAIL_SECRET} is set in ${environment}`, { name: OWNER_EMAIL_SECRET })];
  const owner = ownerAddress(config);
  if (owner.problem) return [line("gh-secret", "conflict", `${OWNER_EMAIL_SECRET} cannot be set (${CONTACTS_FILE} declares columns whose addresses are replaced, so a seed needs the owner's address): ${owner.problem}`)];
  return [line("gh-secret", "create", `set secret ${OWNER_EMAIL_SECRET} in ${environment} from ${owner.source}: the one address a seed leaves as it is`, { name: OWNER_EMAIL_SECRET, ownerEmail: true })];
}

const keychain = (account) => `keychain ${KEYCHAIN_SERVICE}/${account}`;
const addCommand = (account) => `security add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w`;

/**
 * Why the keychain entry `account` must not be sent to GitHub as a pre-prod token, or null:
 * it holds the setup token, the live deploy token, or the token of the other pre-prod kind.
 * The values are compared here and never printed.
 */
function wrongToken(run, account, setupToken) {
  const value = keychainRead(run, account);
  if (value === setupToken) return "the setup token";
  for (const [other, what] of [[DEPLOY_TOKEN_ACCOUNT, "the live deploy token"], [PREPROD_DATA_TOKEN_ACCOUNT, "the data token"]]) {
    if (other !== account && keychainHas(run, other) && keychainRead(run, other) === value) return what;
  }
  return null;
}

/**
 * `preprod`'s CLOUDFLARE_API_TOKEN: the app's own pre-prod deploy token, never the live one.
 * A keychain entry is a token not yet handed over: it is set, also over a secret that is
 * there (GitHub does not show which token a secret holds), and the entry is then deleted, so
 * that a later run cannot put an outdated value back over a renewed one. With no entry the
 * secret is left as it is. A missing token is no conflict: the token names this app's
 * pre-prod Workers, which this same run may be the one to create.
 */
function planDeployToken({ run, setupToken }, { repo, present }, line) {
  const name = "CLOUDFLARE_API_TOKEN";
  const account = preprodTokenAccount(repo);
  const has = present.includes(name);
  if (keychainHas(run, account)) {
    const wrong = wrongToken(run, account, setupToken);
    if (wrong) return line("gh-secret", "conflict", `${keychain(account)} holds ${wrong}; only this app's own pre-prod token goes into ${PREPROD}`, { name });
    return line("gh-secret", "create", `set secret ${name} from ${keychain(account)} (this app's pre-prod deploy token)${has ? ", replacing the one that is set" : ""}, then delete that keychain entry`, { name, keychainAccount: account, consume: true });
  }
  if (has) return line("gh-secret", "ok", `secret ${name} is set and is left as it is (${keychain(account)} holds no new token; a secret cannot be read back, and one set by an earlier version of the tool is the live deploy token)`, { name });
  return line("gh-secret", "warn", `${PREPROD} gets no ${name}: ${keychain(account)} does not exist, and the live deploy token is never set here. Create this app's pre-prod token in the Cloudflare dashboard, run ${addCommand(account)}, then this command again`, { name });
}

/**
 * `preprod-data`'s CLOUDFLARE_API_TOKEN: the one data token all apps share. A keychain entry is
 * set, also over a secret that is there, and is kept for the next app; so an outdated entry
 * would be set over a newer secret.
 */
function planDataToken({ run, setupToken }, { present }, line) {
  const name = "CLOUDFLARE_API_TOKEN";
  const account = PREPROD_DATA_TOKEN_ACCOUNT;
  const has = present.includes(name);
  if (!keychainHas(run, account)) {
    if (has) return line("gh-secret", "ok", `secret ${name} is set in ${PREPROD_DATA} and is left as it is (${keychain(account)} does not exist)`, { name });
    return line("gh-secret", "warn", `${PREPROD_DATA} gets no ${name}: ${keychain(account)} does not exist. Create the data token (D1 Edit and Account Analytics Read, nothing else), run ${addCommand(account)}, then this command again`, { name });
  }
  const wrong = wrongToken(run, account, setupToken);
  if (wrong) return line("gh-secret", "conflict", `${keychain(account)} holds ${wrong}; only the data token goes into ${PREPROD_DATA}`, { name });
  return line("gh-secret", "create", `set secret ${name} in ${PREPROD_DATA} from ${keychain(account)} (the data token)${has ? ", replacing the one that is set" : ""}; the keychain entry is kept`, { name, keychainAccount: account });
}

function planGithub({ run, cf }, { repo, accessVars, config, cloneDir }, accessActions, configs) {
  const actions = [];
  const environment = (name) => {
    const line = (kind, state, summary, extra = {}) => ({ step: "github", kind, state, summary, environment: name, ...extra });
    const exists = ghEnvironmentExists(run, repo, name);
    actions.push(exists ? line("gh-environment", "ok", `environment ${name} exists`) : line("gh-environment", "create", `create environment ${name}`));
    const present = exists ? ghSecretNames(run, repo, name) : [];
    const secret = (secretName, source, keychainAccount) => {
      if (present.includes(secretName)) return line("gh-secret", "ok", `secret ${secretName} is set`, { name: secretName });
      return line("gh-secret", "create", `set secret ${secretName} from ${source}`, { name: secretName, keychainAccount });
    };
    return { line, exists, present, secret };
  };
  const tokens = { run, setupToken: cf.token };

  const preprod = environment(PREPROD);
  actions.push(planDeployToken(tokens, { repo, present: preprod.present }, preprod.line));
  actions.push(preprod.secret("CLOUDFLARE_ACCOUNT_ID", "config accountId", null));
  if (keychainHas(run, SERVICE_TOKEN_KEYCHAIN.id) && keychainHas(run, SERVICE_TOKEN_KEYCHAIN.secret)) {
    actions.push(preprod.secret(SERVICE_TOKEN_SECRETS.id, `${keychain(SERVICE_TOKEN_KEYCHAIN.id)} (the service token "${SERVICE_TOKEN_NAME}")`, SERVICE_TOKEN_KEYCHAIN.id));
    actions.push(preprod.secret(SERVICE_TOKEN_SECRETS.secret, keychain(SERVICE_TOKEN_KEYCHAIN.secret), SERVICE_TOKEN_KEYCHAIN.secret));
  } else {
    actions.push(preprod.line("gh-secret", "info", `the keychain holds no service token "${SERVICE_TOKEN_NAME}" (bootstrap-site --env ${PREPROD} makes it), so ${SERVICE_TOKEN_SECRETS.id} and ${SERVICE_TOKEN_SECRETS.secret} are not set: the repo's hosted checks of pre-prod are skipped until they are`));
  }
  if (configs) actions.push(...planOwnerEmail({ present: preprod.present, environment: PREPROD, cloneDir, configs, config }, preprod.line));
  if (accessVars) {
    const app = accessActions.find((a) => a.kind === "app");
    const vars = preprod.exists ? ghVariables(run, repo, PREPROD) : {};
    const variable = (name, value) => (value === null
      ? preprod.line("gh-variable", "conflict", `${name} cannot be set: ${app ? `Cloudflare's answer for "${app.name}" had no AUD tag; read it from the app in the Zero Trust dashboard` : "there is no whole-host sign-in app to take it from"}`)
      : vars[name] === value ? preprod.line("gh-variable", "ok", `variable ${name} is already ${value}`)
        : preprod.line("gh-variable", "create", `set variable ${name} to ${value}${name in vars ? ` (now ${vars[name]})` : ""}`, { name, value }));
    actions.push(variable("ACCESS_AUD", app?.aud ?? null));
    actions.push(variable("ACCESS_TEAM_DOMAIN", `${config.team}.cloudflareaccess.com`));
  }
  // The job that makes pre-prod's copy of the data has an environment of its own: only an app with a database has one.
  if (configs && liveDatabases(configs).length > 0) {
    const data = environment(PREPROD_DATA);
    actions.push(planDataToken(tokens, { present: data.present }, data.line));
    actions.push(data.secret("CLOUDFLARE_ACCOUNT_ID", "config accountId", null));
    actions.push(...planOwnerEmail({ present: data.present, environment: PREPROD_DATA, cloneDir, configs, config }, data.line));
  }
  return actions;
}

/** `preprod/secrets.json` parsed and checked: `{ value }` (null when the file is absent) or `{ problem }`. */
export function readSecretsList(cloneDir) {
  const path = join(cloneDir, SECRETS_FILE);
  if (!existsSync(path)) return { value: null };
  let raw;
  try {
    raw = parseJsonc(readFileSync(path, "utf8"));
  } catch (err) {
    return { problem: `${SECRETS_FILE}: ${err.message}` };
  }
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObject(raw) || !Object.values(raw).every(isObject)) return { problem: `${SECRETS_FILE} must map each Worker config path to an object of secret names` };
  for (const [file, secrets] of Object.entries(raw)) {
    for (const [name, mark] of Object.entries(secrets)) {
      if (!SECRET_MARKS.includes(mark)) return { problem: `${SECRETS_FILE}: ${file} marks ${name} as "${mark}"; use ${SECRET_MARKS.map((m) => `"${m}"`).join(", ")}` };
    }
  }
  return { value: raw };
}

/** The Worker secrets the app lists, each against what the pre-prod Worker already has. Names only: a value is never read. */
async function planSecrets({ deployCf }, { cloneDir }, configs, workers = []) {
  const line = (state, summary, extra = {}) => ({ step: "secrets", kind: "worker-secret", state, summary, ...extra });
  const listed = readSecretsList(cloneDir);
  if (listed.problem) return [line("conflict", listed.problem)];
  if (!listed.value || Object.keys(listed.value).length === 0) return [];
  const cfDeploy = deployCf();
  const actions = [];
  for (const [file, secrets] of Object.entries(listed.value)) {
    const found = configs.find((c) => c.file === file);
    if (!found?.config) {
      actions.push(line("conflict", `${SECRETS_FILE} lists secrets for ${file}, which is not one of this run's Worker configs (${configs.map((c) => c.file).join(", ")})`));
      continue;
    }
    const worker = twinName(found.config.name);
    const present = await listWorkerSecretNames(cfDeploy, worker);
    // A Worker this run creates exists by the time the secrets are set: they come after it. It has no secret yet.
    // One that exists but is not reported everywhere is another matter: its secrets cannot be listed, so none is set.
    const made = workers.some((w) => w.name === worker && w.state === "create");
    for (const [name, mark] of Object.entries(secrets)) {
      if (present?.includes(name)) actions.push(line("ok", `Worker "${worker}" has secret ${name}`));
      else if (mark === "owner") actions.push(line("warn", `Worker "${worker}" needs secret ${name}, a value only the owner has: set it with wrangler secret put ${name} --env ${PREPROD} (the tool does not set it)`));
      else if (present === null && !made) actions.push(line("info", `the secrets of Worker "${worker}" cannot be listed yet (Cloudflare does not report the Worker there), and one that may be set is never set again — re-run once the Workers step above shows it as existing to set ${name}`, { later: true }));
      else actions.push(line("create", `set secret ${name} on Worker "${worker}" ${mark === "generate" ? "to 32 new random bytes (base64)" : "to the config's allowedEmails"}${present === null ? " (once the Workers step above has created it)" : ""}`, { worker, name, mark, onNewWorker: present === null }));
    }
  }
  return actions;
}

/**
 * Read-only. `deps = { cf, deployCf, run }`: `cf` carries the setup token; `deployCf()`
 * gives the same with the narrow deploy token, the one that may read and set a Worker's
 * secrets and that every deploy reads and uploads its Workers with. It is called once the
 * clone's Worker configs are read, to ask Cloudflare whether each pre-prod Worker exists.
 * `opts = { repo, cloneDir, wranglers, accessVars, config }`.
 */
export async function planPreprodBootstrap(deps, opts) {
  const { run } = deps;
  const { repo, cloneDir, wranglers = [] } = opts;
  const access = await planAccess(deps, opts);
  const cloned = cloneRepo(run, cloneDir);
  const d1 = [];
  const r2 = [];
  let secrets = [];
  let workers = [];
  // The Worker configs of the clone, once it is known to be a clone of this repo and they load.
  let readable = null;
  if (cloned?.toLowerCase() !== repo.toLowerCase()) {
    d1.push({ step: "d1", kind: "d1", state: "conflict", summary: `${cloneDir} is a clone of ${cloned ?? "nothing GitHub knows"}, not ${repo}; pass --clone <path to a clone of ${repo}>` });
  } else {
    let configs;
    try {
      configs = loadWorkerConfigs(run, cloneDir, wranglers);
    } catch (err) {
      configs = [{ file: "(none)", problem: err.message }];
    }
    const databases = new Map();
    const buckets = new Set();
    for (const loaded of configs) {
      if (loaded.problem) d1.push({ step: "d1", kind: "d1", state: "conflict", summary: loaded.problem });
      else if (typeof loaded.config.name !== "string" || loaded.config.name === "") d1.push({ step: "d1", kind: "d1", state: "conflict", summary: `${loaded.file} has no "name"` });
      else {
        d1.push(...(await planD1(deps, loaded, databases)));
        r2.push(...(await planR2(deps, loaded, buckets)));
      }
    }
    if (d1.length === 0) d1.push({ step: "d1", kind: "d1", state: "info", summary: "no d1_databases binding — nothing to do" });
    if (r2.length === 0) r2.push({ step: "r2", kind: "r2-bucket", state: "info", summary: "no r2_buckets binding — nothing to do" });
    readable = configs.filter((c) => c.config);
    workers = await planWorkers(deps, readable.filter((c) => typeof c.config.name === "string" && c.config.name !== "").map((c) => twinName(c.config.name)));
    // A deploy token that is missing or refused cannot list a Worker's secrets either; the Workers step has said so.
    secrets = workers.some((w) => w.unread) ? [] : await planSecrets(deps, opts, readable, workers);
  }
  return [...access, ...d1, ...r2, ...workers, ...planGithub(deps, opts, access, readable), ...secrets];
}

const MARK = { ok: "✓", create: "+", warn: "!", conflict: "✗", info: "·" };
const HEADING = { access: "Cloudflare Access", d1: "D1", r2: "R2", workers: "Workers", github: "GitHub", secrets: "Worker secrets" };

export function formatPreprodPlan(actions, { repo, apply }) {
  const lines = [`portfolio-app bootstrap ${repo} --env ${PREPROD} — ${apply ? "applying" : "plan only; nothing changes without --apply"}`];
  for (const [step, heading] of Object.entries(HEADING)) {
    const stepActions = actions.filter((a) => a.step === step);
    if (stepActions.length === 0) continue;
    lines.push(step === "github" ? `${heading} ${repo}` : heading);
    for (const a of stepActions) lines.push(`  ${MARK[a.state]} ${a.summary}`);
  }
  const creates = actions.filter((a) => a.state === "create").length;
  const conflicts = actions.filter((a) => a.state === "conflict").length;
  const waits = actions.filter((a) => a.wait).length;
  const later = actions.some((a) => a.later);
  lines.push(conflicts > 0 ? `${conflicts} conflict(s) — resolve them before --apply`
    : creates > 0 ? `${creates} change(s) planned`
    : waits > 0 ? waitsSummary(waits)
    : later ? "nothing to create until the Worker exists — then re-run"
    : "nothing to create — already bootstrapped");
  return lines.join("\n");
}

/**
 * Carries out the "create" actions in plan order. Refuses while any conflict stands.
 * `restrict(environment)` limits a GitHub environment to its branch; it is called for each
 * environment, new or not, before anything is set in it.
 */
export async function applyPreprodBootstrap({ cf, deployCf, run, restrict, randomBytes, sleep, now, log }, actions, { repo, config }) {
  const conflicts = actions.filter((a) => a.state === "conflict");
  if (conflicts.length > 0) throw new Error(`refusing to apply: ${conflicts.length} conflict(s) in the plan`);
  const ids = new Map(actions.filter((a) => a.kind === "d1-database" && a.databaseId).map((a) => [a.name, a.databaseId]));
  // The Workers this run uploaded the placeholder for: the only ones known to hold no secret.
  const createdWorkers = new Set();

  for (const action of actions) {
    if (action.kind === "d1-config" && action.announce && action.state === "info" && ids.has(action.name)) {
      log(`  · database_id of "${action.name}" for env.${PREPROD}: ${ids.get(action.name)}`);
    }
    if (action.kind === "worker" && (action.state === "create" || action.wait)) {
      if ((await applyWorker({ cf: deployCf(), sleep, now, log }, action)).created) createdWorkers.add(action.name);
      continue;
    }
    if (action.kind === "gh-environment") {
      if (action.state === "create") {
        ghCreateEnvironment(run, repo, action.environment);
        log(`  + created environment ${action.environment} on ${repo}`);
      }
      restrict(action.environment);
      continue;
    }
    if (action.state !== "create") continue;
    if (action.kind === "d1-database") {
      const created = await createD1(cf, action.name);
      ids.set(action.name, created.uuid);
      log(`  + created D1 database "${action.name}" (${created.uuid})`);
    } else if (action.kind === "d1-config") {
      writeFileSync(action.path, replacePlaceholder(readFileSync(action.path, "utf8"), ids.get(action.name), PREPROD));
      log(`  + wrote the database_id of "${action.name}" into env.${PREPROD} of ${action.path} — commit it through the normal delivery path`);
    } else if (action.kind === "r2-bucket") {
      await createR2Bucket(cf, action.name);
      log(`  + created R2 bucket "${action.name}"`);
    } else if (action.kind === "gh-secret") {
      const value = action.ownerEmail ? ownerAddress(config).value : action.keychainAccount ? keychainRead(run, action.keychainAccount) : config.accountId;
      ghSetSecret(run, repo, action.name, value, action.environment);
      log(`  + set secret ${action.name} on ${repo}/${action.environment}`);
      if (action.consume) {
        try {
          keychainDelete(run, action.keychainAccount);
          log(`  + deleted ${keychain(action.keychainAccount)}: GitHub has the token`);
        } catch (err) {
          log(`  ! ${err.message}. Delete it by hand: a later run would set it again, over whatever token is set by then`);
        }
      }
    } else if (action.kind === "gh-variable") {
      ghSetVariable(run, repo, action.name, action.value, PREPROD);
      log(`  + set variable ${action.name} on ${repo}/${PREPROD} to ${action.value}`);
    } else if (action.kind === "worker-secret") {
      if (action.onNewWorker && !createdWorkers.has(action.worker)) {
        // Planned for a Worker that did not exist, and this run did not create it: someone else did, and it may hold this secret.
        const present = await listWorkerSecretNames(deployCf(), action.worker);
        if (present === null || present.includes(action.name)) {
          log(`  · secret ${action.name} on Worker "${action.worker}" is left alone: the Worker was not created by this run${present === null ? ", and its secrets cannot be listed yet — re-run to set it" : " and already has it"}`);
          continue;
        }
      }
      const value = action.mark === "generate" ? randomBytes(32).toString("base64") : config.allowedEmails.join(",");
      await putWorkerSecret(deployCf(), action.worker, action.name, value);
      log(`  + set secret ${action.name} on Worker "${action.worker}"`);
    }
  }
}
