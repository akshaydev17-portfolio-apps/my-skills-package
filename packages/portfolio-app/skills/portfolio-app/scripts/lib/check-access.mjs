// check-access: is the sign-in layout what it should be, asked of the Cloudflare API.
//
// A deploy job runs it before its first deploy step. It reads the account's Access apps and
// policies with the token of the job's environment ("Access: Apps and Policies Read") instead of
// requesting pages: Cloudflare has answered GitHub's runners with a bare 403 on gated paths,
// so a request from CI cannot tell "behind sign-in" from "refused".
//
// Everything here is a judgement over the two lists as plain data, so the same functions
// serve `bootstrap --env preprod`, `bootstrap-site` and the tests.
//
// Pre-prod: one app holds the whole pre-prod hostname and nothing else does. Access lets
// the app with the most specific destination decide, so any second app on that host,
// whatever its policy, would decide who gets in on its own paths. The whole-host app may
// carry exactly two things: the reusable sign-in policy, and a Service Auth policy that
// admits the one named service token. The deploy token cannot see the account's service
// tokens (Cloudflare answers it with an empty list, not a refusal), so a deploy job checks
// that such a policy names one single token and nothing else; which token it is,
// `bootstrap-site --env preprod` checks with the setup token.
//
// Production: an app keeps the layout it has. Three rules, the ones each app's own
// access_check.py applied by hand: every protected path resolves to an app that asks for
// sign-in; every public path resolves to an app at all; and an app that lets anyone in holds
// nothing under the app's path but the public destinations the app names.

import { appPolicies, appUris } from "./cloudflare.mjs";
import { PREPROD, SERVICE_TOKEN_NAME } from "./env.mjs";

const hostOf = (uri) => uri.replace(/^https?:\/\//, "").split("/")[0];
const pathOf = (uri) => {
  const bare = uri.replace(/^https?:\/\//, "");
  const slash = bare.indexOf("/");
  return slash === -1 ? "" : bare.slice(slash);
};
const decisions = (app, policies) => appPolicies(app, policies).map((p) => p.decision);

/** Whether a wildcard host such as `*.example.com` covers `host`. */
const wildcardCovers = (pattern, host) => pattern.startsWith("*") && pattern !== host && host.endsWith(pattern.slice(1));

/**
 * The pre-prod service token is made never to expire. Null for such a token; for one that
 * has an expiry all the same (made by hand with a duration), the sentence saying when.
 */
export function tokenExpiry(token) {
  if (token?.duration === "forever" || !token?.expires_at) return null;
  return `it EXPIRES at ${token.expires_at} (duration ${token.duration ?? "unknown"}), though it was meant never to: set its duration to "forever" in the Zero Trust dashboard`;
}

/** Whether `policy` is a Service Auth policy that admits exactly the tokens in `tokenIds` and nothing else. */
export function admitsOnlyTokens(policy, tokenIds) {
  const include = policy.include ?? [];
  return policy.decision === "non_identity" && include.length > 0 &&
    include.every((rule) => Object.keys(rule).length === 1 && tokenIds.includes(rule.service_token?.token_id)) &&
    (policy.require ?? []).length === 0 && (policy.exclude ?? []).length === 0;
}

/**
 * Whether `policy` is a Service Auth policy whose whole include is one rule naming one
 * service token by id: no second rule, nothing for everyone or for any valid token, no
 * require or exclude. It says nothing about which token that is.
 */
export function admitsOneNamedToken(policy) {
  const id = (policy.include ?? [])[0]?.service_token?.token_id;
  return (policy.include ?? []).length === 1 && typeof id === "string" && id !== "" && admitsOnlyTokens(policy, [id]);
}

/**
 * Judges the Access layout of one hostname that is meant to sit behind a single sign-in app.
 * `serviceTokens` is the account's service-token list, or null when it could not be read.
 * `tokensComplete` says the list came from a credential that sees every service token (the
 * setup token), so a token missing from it does not exist. Without it, a list that lacks the
 * named token leaves the token's identity unknown, and only the policy's shape is judged.
 * Returns `{ app, serviceAuth, problems, notes }`: `app` is the whole-host app (or null),
 * `serviceAuth` the Service Auth policy on it (or null). The host is behind its gate when
 * `problems` is empty.
 */
export function inspectHostAccess(apps, policies, { host, policyName, serviceTokens = null, tokensComplete = false }) {
  const problems = [];
  const notes = [];
  const whole = apps.filter((app) => appUris(app).includes(host));
  const others = apps.filter((app) => !whole.includes(app));

  for (const app of others) {
    const uris = appUris(app);
    const onHost = uris.filter((uri) => hostOf(uri) === host);
    if (onHost.length > 0) {
      problems.push(`Access app "${app.name}" holds ${onHost.join(" + ")}: a more specific destination decides who gets in on its own paths, so the whole-host app would no longer cover them`);
    } else if (uris.some((uri) => wildcardCovers(hostOf(uri), host))) {
      if (decisions(app, policies).includes("bypass")) problems.push(`Access app "${app.name}" lets anyone into [${uris.join(", ")}], a wildcard that covers ${host}`);
      else notes.push(`Access app "${app.name}" [${uris.join(", ")}] covers ${host} by wildcard; the exact host is more specific and decides`);
    }
  }
  if (whole.length === 0) {
    problems.push(`no Access app guards the whole of ${host} (a destination that is the bare hostname); bootstrap-site --env preprod plans it`);
    return { app: null, serviceAuth: null, problems, notes };
  }
  if (whole.length > 1) {
    problems.push(`${whole.length} Access apps hold ${host}: ${whole.map((a) => `"${a.name}"`).join(", ")}; there must be one`);
    return { app: null, serviceAuth: null, problems, notes };
  }

  const app = whole[0];
  const uris = appUris(app);
  if ((app.type ?? "self_hosted") !== "self_hosted") problems.push(`Access app "${app.name}" is a ${app.type} app, not self-hosted`);
  if (uris.length !== 1) problems.push(`Access app "${app.name}" holds [${uris.join(", ")}]; the whole-host app holds ${host} and nothing else`);

  const tokenIds = (serviceTokens ?? []).filter((t) => t.name === SERVICE_TOKEN_NAME).map((t) => t.id);
  let signIn = false;
  let serviceAuth = null;
  for (const policy of appPolicies(app, policies)) {
    if (policy.decision === "allow" && policy.name === policyName && policy.reusable !== false) {
      signIn = true;
    } else if (policy.decision === "bypass") {
      problems.push(`Access app "${app.name}" has the Bypass policy "${policy.name}": it would let people into ${host} without signing in`);
    } else if (policy.decision === "allow") {
      problems.push(`Access app "${app.name}" has a second Allow policy, "${policy.name}": only "${policyName}" decides who may sign in to ${host}`);
    } else if (policy.decision === "non_identity") {
      const unseen = serviceTokens === null ? "the service tokens could not be read" : `this credential's list of service tokens does not show "${SERVICE_TOKEN_NAME}"`;
      if (serviceTokens === null || (tokenIds.length === 0 && !tokensComplete)) {
        if (admitsOneNamedToken(policy)) notes.push(`Access app "${app.name}" has the Service Auth policy "${policy.name}", which admits one single service token and nothing else; ${unseen}, so which token it admits was not checked with this credential: bootstrap-site --env ${PREPROD} checks it`);
        else problems.push(`Service Auth policy "${policy.name}" on "${app.name}" does not admit one single service token and nothing else (its include must be one rule naming one token, with no require or exclude); ${unseen}, so only its shape was checked`);
      } else if (!admitsOnlyTokens(policy, tokenIds)) problems.push(`Service Auth policy "${policy.name}" on "${app.name}" admits something other than the service token "${SERVICE_TOKEN_NAME}"`);
      if (serviceAuth) problems.push(`Access app "${app.name}" has more than one Service Auth policy`);
      serviceAuth = policy;
    } else if (policy.decision !== "deny") {
      problems.push(`Access app "${app.name}" has policy "${policy.name}" with the decision "${policy.decision}", which this check does not know`);
    }
  }
  if (!signIn) problems.push(`Access app "${app.name}" is not attached to the reusable Allow policy "${policyName}"`);
  return { app, serviceAuth, problems, notes };
}

// --- Production: resolve a path the way Access does -------------------------------------

/**
 * Whether an Access destination covers `target` (`host/path`): a bare host covers all of
 * it; `…/*` everything under it but not the parent itself; an exact destination itself and,
 * because a sub-path with no rule of its own inherits its parent's (seen on the live
 * account, 2026-11-15), everything under it. A `*` elsewhere matches any run of characters.
 */
export function destinationCovers(uri, target) {
  if (!uri.includes("/")) return target.split("/")[0] === uri || wildcardCovers(uri, target.split("/")[0]);
  const escaped = uri.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  if (uri.includes("*")) return new RegExp(`^${escaped}$`).test(target);
  return target === uri || target.startsWith(uri.endsWith("/") ? uri : `${uri}/`);
}

/** The app that decides for `target`: an exact destination wins, then the longest covering one. */
export function resolveApp(apps, target) {
  let best = null;
  for (const app of apps) {
    if ((app.type ?? "self_hosted") !== "self_hosted") continue;
    for (const uri of appUris(app)) {
      if (!destinationCovers(uri, target)) continue;
      const rank = uri === target ? Infinity : uri.length;
      if (!best || rank > best.rank) best = { app, uri, rank };
    }
  }
  return best;
}

/** Whether destination `uri` reaches the app's own path `scope` (`host/path`): covers it, or sits at or under it. */
function touches(uri, scope) {
  return destinationCovers(uri, scope) || destinationCovers(uri, `${scope}/x`) || uri === scope || uri.startsWith(`${scope}/`);
}

/**
 * The three production rules. `scope` is the app's path (`/quiz`); `protectedPaths` are
 * paths that must ask for sign-in; `publicDestinations` are the only destinations an app
 * that lets anyone in may hold under the scope (`/quiz/view`, `/quiz/_next/*`).
 * `isPublic` is an app meant for everyone: no Access app may reach its path at all.
 */
export function checkProductionAccess(apps, policies, { domain, scope, protectedPaths = [], publicDestinations = [], isPublic = false }) {
  const problems = [];
  const lines = [];
  const at = (path) => `${domain}${path}`;
  if (isPublic) {
    for (const app of apps) {
      const reaching = appUris(app).filter((uri) => touches(uri, at(scope)));
      if (reaching.length > 0) problems.push(`Access app "${app.name}" holds ${reaching.join(" + ")}, which reaches ${scope}: an app for everyone has no Access app on its path`);
    }
    if (problems.length === 0) lines.push(`no Access app reaches ${at(scope)}: it is open to everyone, as meant`);
    return { ok: problems.length === 0, problems, lines };
  }

  for (const path of protectedPaths) {
    const found = resolveApp(apps, at(path));
    const made = found ? decisions(found.app, policies) : [];
    if (!found) problems.push(`${at(path)} is covered by no Access app: anyone can reach it`);
    else if (made.includes("bypass")) problems.push(`${at(path)} resolves to "${found.app.name}" (by ${found.uri}), which has a Bypass policy: anyone can reach it`);
    else if (!made.includes("allow")) problems.push(`${at(path)} resolves to "${found.app.name}" (by ${found.uri}), which has no Allow policy`);
    else lines.push(`${at(path)} → "${found.app.name}" (by ${found.uri}): asks for sign-in`);
  }
  const allowed = publicDestinations.map(at);
  for (const destination of publicDestinations) {
    const sample = destination.endsWith("/*") ? `${destination.slice(0, -1)}portfolio-app-verify` : destination;
    const found = resolveApp(apps, at(sample));
    if (!found) problems.push(`public path ${at(sample)} is covered by no Access app, so nothing states that it is meant to be public`);
    else lines.push(`${at(sample)} → "${found.app.name}" (by ${found.uri}): ${decisions(found.app, policies).includes("bypass") ? "anyone" : "asks for sign-in"}`);
  }
  for (const app of apps) {
    if (!decisions(app, policies).includes("bypass")) continue;
    const uris = appUris(app);
    if (!uris.some((uri) => touches(uri, at(scope)))) continue;
    const beyond = uris.filter((uri) => !allowed.includes(uri));
    if (beyond.length > 0) problems.push(`Bypass app "${app.name}" reaches ${scope} and holds ${beyond.join(" + ")}, outside the public destinations named for it (${allowed.join(", ") || "none"})`);
  }
  return { ok: problems.length === 0, problems, lines };
}
