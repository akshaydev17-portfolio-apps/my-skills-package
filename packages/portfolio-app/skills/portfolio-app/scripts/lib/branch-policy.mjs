// The GitHub environments "preprod", "production" and, for an app with a database,
// "preprod-data" hold Cloudflare credentials, so a job may use them only from the main branch: the owner's rule since 2026-12-29. Without the
// restriction, a workflow file on any branch could name the environment and run with the
// token that deploys to live.
//
// As GitHub's API gives it (read from two app repos on 2026-12-29):
//   GET repos/{repo}/environments/{env}
//       deployment_branch_policy: null (any branch), or
//       { protected_branches: false, custom_branch_policies: true } (the listed ones), or
//       { protected_branches: true, custom_branch_policies: false } (the protected ones)
//       protection_rules: [{ type: "branch_policy" | "required_reviewers" | "wait_timer", … }]
//   GET repos/{repo}/environments/{env}/deployment-branch-policies
//       { total_count, branch_policies: [{ id, name, type: "branch" | "tag" }] }
// The restriction this tool sets and checks: custom branch policies, with exactly one entry,
// the branch `main`.
//
// Setting it is PUT repos/{repo}/environments/{env} with the policy, then POST …/deployment-
// branch-policies with the name. The API page does not say what PUT does to an environment's
// reviewers or wait timer when the body leaves them out, so bootstrap does not send it to an
// environment that has either: it says so and leaves that one to be set by hand.

import { PREPROD, PREPROD_DATA, PRODUCTION } from "./env.mjs";
import { ghApi } from "./local.mjs";

export const RELEASE_BRANCH = "main";
/** The environments that must take jobs from main only; `preprod-data` is there for a repo with a database. */
export const restrictedEnvironments = ({ database }) => (database ? [PREPROD, PREPROD_DATA, PRODUCTION] : [PREPROD, PRODUCTION]);
const BY_HAND = "in the repo's Settings → Environments";

/**
 * How `environment` of `repo` is restricted:
 * `{ exists, state: "missing" | "open" | "protected" | "listed", entries, otherRules }`.
 * `entries` are the listed branch and tag patterns, as `"branch main"`.
 */
export function readBranchRestriction(run, repo, environment) {
  let env;
  try {
    env = ghApi(run, `repos/${repo}/environments/${environment}`);
  } catch (err) {
    if (err.notFound) return { exists: false, state: "missing", entries: [], otherRules: [] };
    throw err;
  }
  const otherRules = (env?.protection_rules ?? []).map((r) => r.type).filter((t) => t && t !== "branch_policy");
  const policy = env?.deployment_branch_policy ?? null;
  if (!policy) return { exists: true, state: "open", entries: [], otherRules };
  if (!policy.custom_branch_policies) return { exists: true, state: "protected", entries: [], otherRules };
  const listed = ghApi(run, `repos/${repo}/environments/${environment}/deployment-branch-policies`);
  const entries = (listed?.branch_policies ?? []).map((p) => `${p.type ?? "branch"} ${p.name}`);
  return { exists: true, state: "listed", entries, otherRules };
}

const WANTED = `branch ${RELEASE_BRANCH}`;
const isRestricted = (found) => found.state === "listed" && found.entries.length === 1 && found.entries[0] === WANTED;

/** Why `environment` is not restricted to main, or null when it is. */
export function restrictionProblem(found, environment) {
  if (isRestricted(found)) return null;
  if (found.state === "missing") return `GitHub environment "${environment}" does not exist`;
  if (found.state === "open") return `GitHub environment "${environment}" accepts jobs from any branch`;
  if (found.state === "protected") return `GitHub environment "${environment}" accepts jobs from every protected branch, not from ${RELEASE_BRANCH} alone`;
  return `GitHub environment "${environment}" accepts jobs from ${found.entries.length === 0 ? "no branch at all" : found.entries.join(", ")}, not from ${WANTED} alone`;
}

/**
 * check-env's reading: `{ ok, lines: [{ ok, reason }] }` for each of the environments. A read that
 * GitHub refuses is a failure: an environment that cannot be read cannot be called restricted.
 */
export function checkBranchRestriction(run, repo, environments) {
  const lines = [];
  for (const environment of environments) {
    try {
      const problem = restrictionProblem(readBranchRestriction(run, repo, environment), environment);
      lines.push(problem
        ? { ok: false, reason: `${problem}: a workflow on any other branch could use its deploy credentials. Restrict it to ${RELEASE_BRANCH} (portfolio-app bootstrap --env ${PREPROD} --repo ${repo} --apply, or ${BY_HAND})` }
        : { ok: true, reason: `GitHub environment "${environment}" accepts jobs from ${RELEASE_BRANCH} only` });
    } catch (err) {
      lines.push({ ok: false, reason: `GitHub environment "${environment}" could not be read, so it is not known to be restricted to ${RELEASE_BRANCH} (the job's token must be able to read the repository's environments): ${err.message}` });
    }
  }
  return { ok: lines.every((l) => l.ok), lines };
}

/**
 * bootstrap's actions for the restriction: `[{ step: "branches", environment, state, summary, put?, post? }]`.
 * `creating` names the environments the same run creates before this step applies.
 * `environments` are the ones this bootstrap answers for: all for `bootstrap --env preprod`,
 * "production" alone for the live `bootstrap`, which must not need pre-prod to exist.
 */
export function planBranchRestriction(run, repo, { creating = [], environments }) {
  const actions = [];
  for (const environment of environments) {
    const line = (state, summary, extra = {}) => actions.push({ step: "branches", environment, state, summary, ...extra });
    const found = readBranchRestriction(run, repo, environment);
    if (isRestricted(found)) line("ok", `environment "${environment}" accepts jobs from ${RELEASE_BRANCH} only`);
    else if (found.state === "missing" && creating.includes(environment)) line("create", `restrict environment "${environment}" to jobs from ${RELEASE_BRANCH}`, { put: true, post: true });
    else if (found.state === "missing") line("warn", `environment "${environment}" does not exist yet; its bootstrap creates it — then run this again to restrict it to ${RELEASE_BRANCH}`);
    else if (found.state === "listed" && found.entries.length === 0) line("create", `restrict environment "${environment}" to jobs from ${RELEASE_BRANCH} (it lists no branch yet)`, { post: true });
    else if (found.state === "open" && found.otherRules.length === 0) line("create", `restrict environment "${environment}" to jobs from ${RELEASE_BRANCH} (it accepts any branch now)`, { put: true, post: true });
    else if (found.state === "open") line("warn", `environment "${environment}" accepts jobs from any branch, and it has other protection rules (${found.otherRules.join(", ")}) this tool will not risk resetting: restrict it to ${RELEASE_BRANCH} ${BY_HAND}`);
    else line("warn", `${restrictionProblem(found, environment)}; this tool removes no entry: set it to ${WANTED} alone ${BY_HAND}`);
  }
  return actions;
}

export function applyBranchRestriction({ run, log }, actions, repo) {
  for (const action of actions) {
    if (action.state !== "create") continue;
    const base = `repos/${repo}/environments/${action.environment}`;
    const send = (method, path, body) => {
      const { code, stderr } = run("gh", ["api", "-X", method, path, "--input", "-"], { input: JSON.stringify(body) });
      if (code !== 0) throw new Error(`gh: could not restrict environment ${action.environment} of ${repo} to ${RELEASE_BRANCH}: ${stderr.trim()}`);
    };
    if (action.put) send("PUT", base, { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
    if (action.post) send("POST", `${base}/deployment-branch-policies`, { name: RELEASE_BRANCH, type: "branch" });
    log(`  + environment "${action.environment}" now accepts jobs from ${RELEASE_BRANCH} only`);
  }
}
