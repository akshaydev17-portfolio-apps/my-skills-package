// bootstrap-site: the two things pre-prod needs once for the whole site. (The same command also
// sets up the backup of the switch stores: backup.mjs.)
//
// It plans, and with --apply creates, the one sign-in app that covers the whole pre-prod
// hostname and the service token machines use to pass it. Apply creates the sign-in app
// first and by itself, so the gate exists before anything can be deployed behind it and a
// failure further down leaves the gate in place; a re-run finishes the rest.
//
// The service token never expires (duration "forever"), so nothing here recurs. It is
// attached to the pre-prod sign-in app only, through a Service Auth policy that admits that
// one token. It uses the broad setup token, as `bootstrap` and `flags restore` do, read from
// the keychain on the owner's machine. Cloudflare shows the token's
// secret once, in the answer to the create; it goes straight to the keychain and is never
// printed. `bootstrap --env preprod` copies it from there into a repo's `preprod` GitHub
// environment.

import {
  createReusablePolicy,
  createSelfHostedApp,
  createServiceToken,
  deleteServiceToken,
  getAccessApp,
  listAccessApps,
  listAccessPolicies,
  listServiceTokens,
  pickReusablePolicy,
  updateAccessApp,
  withAddedPolicy,
} from "./cloudflare.mjs";
import { admitsOnlyTokens, inspectHostAccess, tokenExpiry } from "./check-access.mjs";
import {
  PREPROD,
  PREPROD_APP_NAME,
  SERVICE_POLICY_NAME,
  SERVICE_TOKEN_KEYCHAIN,
  SERVICE_TOKEN_NAME,
  preprodHost,
} from "./env.mjs";
import { POLICY_NAME, keychainHas, keychainWrite } from "./local.mjs";
import { verifyHost } from "./verify.mjs";

/** Cloudflare's value for a service token that does not expire. */
export const SERVICE_TOKEN_DURATION = "forever";
export const SERVICE_TOKEN_SCOPE = "Account · Access: Service Tokens · Edit";

const audOf = (app) => (typeof app?.aud === "string" && app.aud !== "" ? app.aud : null);
const tokenInclude = (tokenId) => [{ service_token: { token_id: tokenId } }];

/** The account's service tokens, or the sentence naming the permission the setup token lacks. */
async function readServiceTokens(cf) {
  try {
    return { value: await listServiceTokens(cf) };
  } catch (err) {
    if (err.status !== 401 && err.status !== 403) throw err;
    return { denied: `the setup token may not read service tokens (${err.message}) — add "${SERVICE_TOKEN_SCOPE}" to it; see the README's keychain table` };
  }
}

/**
 * Read-only. `deps = { cf, run, fetch }`, `opts = { config }`. Each action is
 * `{ step: "access" | "token", kind, state, summary, … }`, as in bootstrap's plan.
 */
export async function planSite({ cf, run, fetch }, { config }) {
  const host = preprodHost(config.domain);
  const actions = [];
  const access = (kind, state, summary, extra = {}) => actions.push({ step: "access", kind, state, summary, ...extra });
  const token = (kind, state, summary, extra = {}) => actions.push({ step: "token", kind, state, summary, ...extra });

  const policies = await listAccessPolicies(cf);
  const apps = await listAccessApps(cf);
  const tokens = await readServiceTokens(cf);

  const signIn = pickReusablePolicy(policies, POLICY_NAME);
  if (signIn) access("policy", "ok", `reusable policy "${signIn.name}" exists`, { policyId: signIn.id });
  else access("policy", "conflict", `no reusable policy "${POLICY_NAME}": the pre-prod sign-in app reuses the one the live apps use, and it does not exist`);

  const found = inspectHostAccess(apps, policies, { host, policyName: POLICY_NAME, serviceTokens: tokens.value ?? null, tokensComplete: true });
  const missing = !found.app && found.problems.length === 1 && apps.every((a) => !a.destinations?.some((d) => d.uri === host));
  if (missing) {
    access("app", signIn ? "create" : "info",
      `create self-hosted Access app "${PREPROD_APP_NAME}" — destination ${host} (the whole host, every path), session 24h, policy "${POLICY_NAME}"`,
      { name: PREPROD_APP_NAME, uris: [host] });
  } else {
    if (found.app) access("app", found.problems.length > 0 ? "info" : "ok", `Access app "${found.app.name}" guards the whole of ${host}${audOf(found.app) ? ` (AUD ${audOf(found.app)})` : ""}`, { appId: found.app.id, name: found.app.name });
    for (const problem of found.problems) access("app-problem", "conflict", problem);
  }
  for (const note of found.notes) access("note", "info", note);

  if (tokens.denied) {
    token("token", "conflict", tokens.denied);
    return actions;
  }
  const existing = tokens.value.find((t) => t.name === SERVICE_TOKEN_NAME) ?? null;
  if (existing) {
    const expiry = tokenExpiry(existing);
    token("token", expiry ? "warn" : "ok", `service token "${SERVICE_TOKEN_NAME}" exists; ${expiry ?? "it never expires"}`, { tokenId: existing.id });
    if (!keychainHas(run, SERVICE_TOKEN_KEYCHAIN.id) || !keychainHas(run, SERVICE_TOKEN_KEYCHAIN.secret)) {
      token("keychain", "warn", `the keychain does not hold its client id and secret, and Cloudflare shows a secret only once: rotate the token in the Zero Trust dashboard and store the two values under service "portfolio-app", accounts ${SERVICE_TOKEN_KEYCHAIN.id} and ${SERVICE_TOKEN_KEYCHAIN.secret}`);
    }
  } else {
    token("token", "create", `create service token "${SERVICE_TOKEN_NAME}" (it never expires; its client id and secret go to the keychain and are not printed)`, { name: SERVICE_TOKEN_NAME });
  }

  const service = pickReusablePolicy(policies, SERVICE_POLICY_NAME);
  if (service && existing && admitsOnlyTokens(service, [existing.id])) {
    token("service-policy", "ok", `reusable policy "${service.name}" exists (Service Auth: the token "${SERVICE_TOKEN_NAME}" only)`, { policyId: service.id });
  } else if (service) {
    token("service-policy", "conflict", `reusable policy "${service.name}" exists and does not admit exactly the service token "${SERVICE_TOKEN_NAME}": delete the policy "${service.name}" in the Zero Trust dashboard (taking it off any app that carries it), then re-run; the tool creates it afresh`);
  } else {
    token("service-policy", "create", `create reusable policy "${SERVICE_POLICY_NAME}" (Service Auth: the token "${SERVICE_TOKEN_NAME}" only)`, { name: SERVICE_POLICY_NAME });
  }
  const attached = found.app && service && (found.app.policies ?? []).some((p) => p.id === service.id);
  if (attached) token("app-policy", "ok", `Access app "${found.app.name}" carries "${service.name}"`);
  else if (missing || found.app) {
    token("app-policy", "create", `add policy "${SERVICE_POLICY_NAME}" to Access app "${found.app?.name ?? PREPROD_APP_NAME}" — that app only, never a live one`,
      { appId: found.app?.id ?? null, name: found.app?.name ?? PREPROD_APP_NAME });
  }

  const now_ = await verifyHost({ fetch, host, team: config.team });
  actions.push({ step: "access", kind: "check", state: now_.ok ? "ok" : "info",
    summary: now_.ok ? `${host} already redirects to ${config.team}.cloudflareaccess.com`
      : `now: ${now_.results.map((r) => `${r.url} ${r.reason}`).join("; ")} — the hostname answers only once ${host} exists (the pre-prod shell's first deploy); run verify --env preprod then` });
  return actions;
}

const MARK = { ok: "✓", create: "+", warn: "!", conflict: "✗", info: "·" };

function formatSteps(title, headings, actions, apply) {
  const lines = [`${title} — ${apply ? "applying" : "plan only; nothing changes without --apply"}`];
  for (const [step, heading] of Object.entries(headings)) {
    const stepActions = actions.filter((a) => a.step === step);
    if (stepActions.length === 0) continue;
    lines.push(heading);
    for (const a of stepActions) lines.push(`  ${MARK[a.state]} ${a.summary}`);
  }
  const creates = actions.filter((a) => a.state === "create").length;
  const conflicts = actions.filter((a) => a.state === "conflict").length;
  lines.push(conflicts > 0 ? `${conflicts} conflict(s) — resolve them before --apply` : creates > 0 ? `${creates} change(s) planned` : "nothing to change");
  return lines.join("\n");
}

export function formatSitePlan(actions, { config, apply }) {
  return formatSteps(`portfolio-app bootstrap-site --env ${PREPROD} (${preprodHost(config.domain)})`,
    { access: "Cloudflare Access", token: "Service token for machine checks", backup: "Backup of the switch stores" }, actions, apply);
}

/** Stores a token's two values in the keychain; they are never logged. */
function storeToken(run, { clientId, clientSecret }) {
  keychainWrite(run, SERVICE_TOKEN_KEYCHAIN.id, clientId);
  keychainWrite(run, SERVICE_TOKEN_KEYCHAIN.secret, clientSecret);
}

/** Carries out the "create" actions of a site plan, the sign-in app first. Refuses while a conflict stands. */
export async function applySite({ cf, run, log }, actions) {
  const conflicts = actions.filter((a) => a.state === "conflict");
  if (conflicts.length > 0) throw new Error(`refusing to apply: ${conflicts.length} conflict(s) in the plan`);
  const signInId = actions.find((a) => a.kind === "policy")?.policyId;
  let appId = actions.find((a) => a.kind === "app")?.appId ?? null;
  let tokenId = actions.find((a) => a.kind === "token")?.tokenId ?? null;
  let servicePolicyId = actions.find((a) => a.kind === "service-policy")?.policyId ?? null;

  for (const action of actions.filter((a) => a.state === "create")) {
    if (action.kind === "app") {
      const created = await createSelfHostedApp(cf, { name: action.name, uris: action.uris, policyId: signInId });
      appId = created.id;
      log(`  + created Access app "${action.name}"${audOf(created) ? ` (AUD ${audOf(created)})` : ""}`);
    } else if (action.kind === "token") {
      const created = await createServiceToken(cf, { name: action.name, duration: SERVICE_TOKEN_DURATION });
      tokenId = created.id;
      try {
        storeToken(run, { clientId: created.client_id, clientSecret: created.client_secret });
      } catch (err) {
        // Cloudflare will not show the secret again, and nothing refers to this token yet.
        await deleteServiceToken(cf, created.id).catch((gone) => {
          throw new Error(`service token "${action.name}" was created, its secret could not be stored (${err.message}), and deleting it again failed (${gone.message}); delete it in the Zero Trust dashboard, then re-run`);
        });
        throw new Error(`service token "${action.name}" was created, but its secret could not be stored (${err.message}); the token was deleted again, so a re-run starts clean`);
      }
      log(`  + created service token "${action.name}" and stored its client id and secret in the keychain`);
    } else if (action.kind === "service-policy") {
      servicePolicyId = (await createReusablePolicy(cf, { name: action.name, decision: "non_identity", include: tokenInclude(tokenId) })).id;
      log(`  + created reusable policy "${action.name}" for the token "${SERVICE_TOKEN_NAME}"`);
    } else if (action.kind === "app-policy") {
      const current = await getAccessApp(cf, appId);
      if (!(current.policies ?? []).some((p) => p.id === servicePolicyId)) await updateAccessApp(cf, appId, withAddedPolicy(current, servicePolicyId));
      log(`  + added policy "${SERVICE_POLICY_NAME}" to Access app "${action.name}"`);
    }
  }
}
