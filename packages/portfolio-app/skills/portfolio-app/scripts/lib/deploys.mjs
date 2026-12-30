// Which commit is each Worker running? verify-deploy, status, release-gate and rollback
// all answer from the same reading.
//
// Every deploy stamps its Worker version with the commit: `wrangler deploy --tag <sha>`
// stores it as the version annotation `workers/tag` (at most 100 bytes; a full sha is 40).
// Cloudflare's deployments list names the version serving traffic, first in the list. So
// "what is running" is read back from Cloudflare, not taken from a job that says it deployed.
//
// A version made any other way carries no tag: a deploy without --tag, and a secret set
// through the API, which by the API reference creates a new version (whether that version is
// also deployed at once was not observed). A Worker serving an untagged version reads as
// "no commit tag", and the gate refuses it until the next tagged deploy.
//
// The release gate's rules about the commit; it goes to prod only if all three hold, each read fresh:
//   1. the commit is on the repo's default branch (GitHub compare)
//   2. GitHub's newest `preprod` deployment record for that commit ended in success
//   3. every pre-prod Worker of the app is running that commit right now
// Rule 2 reads the newest record only, so it expects a deploy's jobs to run one after
// another (`needs:`): then a failed job is the newest record, or stops the later ones.
// `release-gate` and `flags report` add two: that no pre-prod Worker is wired beyond pre-prod
// (check-bindings.mjs), and one about the version of the release; that one reads the
// release records and is written beside the rule it shares with `flags release`
// (portfolio-app.mjs, askReleaseGate and versionGate).

import { activeDeployment, deployWorkerVersion, getWorkerVersion, listWorkerVersions } from "./cloudflare.mjs";
import { PREPROD } from "./env.mjs";
import { ghApi } from "./local.mjs";

const TAG = "workers/tag";
const SHA = /^[0-9a-f]{40}$/;

/** A full commit sha, lower case, or throws: a short sha could name two commits. */
export function fullSha(raw) {
  const sha = String(raw ?? "").trim().toLowerCase();
  if (!SHA.test(sha)) throw new Error(`"${raw}" is not a full 40-character commit sha`);
  return sha;
}

/**
 * What `worker` is running: `{ worker, deployed, versionId, tag, message, deployedAt, split }`.
 * `split` is a gradual deployment (more than one version serving); `tag` is then the first's.
 */
export async function runningVersion(cf, worker) {
  const deployment = await activeDeployment(cf, worker);
  if (!deployment) return { worker, deployed: false };
  const versions = deployment.versions ?? [];
  const versionId = versions[0]?.version_id ?? null;
  const version = versionId ? await getWorkerVersion(cf, worker, versionId) : null;
  return {
    worker,
    deployed: true,
    versionId,
    tag: version?.annotations?.[TAG] ?? null,
    message: version?.annotations?.["workers/message"] ?? deployment.annotations?.["workers/message"] ?? null,
    deployedAt: deployment.created_on ?? null,
    split: versions.length > 1,
  };
}

/** Why `running` is not "this Worker serves `sha` and nothing else", or null if it is. */
export function notRunning(running, sha) {
  if (!running.deployed) return `Worker "${running.worker}" is not deployed`;
  if (running.split) return `Worker "${running.worker}" is serving more than one version (a gradual deployment)`;
  if (!running.tag) return `Worker "${running.worker}" is running a version with no commit tag (deployed without --tag, or changed since by a secret)`;
  if (running.tag !== sha) return `Worker "${running.worker}" is running ${running.tag}, not ${sha}`;
  return null;
}

/** `{ ok, results: [{ worker, ok, reason }] }` for `workers` (names) against `sha`. */
export async function verifyDeploy(cf, workers, sha) {
  const results = [];
  for (const worker of workers) {
    const reason = notRunning(await runningVersion(cf, worker), sha);
    results.push({ worker, ok: reason === null, reason: reason ?? `Worker "${worker}" is running ${sha}` });
  }
  return { ok: results.every((r) => r.ok), results };
}

export function formatStatus(runnings) {
  return runnings.map((r) => (!r.deployed ? `· ${r.worker}: not deployed`
    : `${r.tag ? "✓" : "!"} ${r.worker}: ${r.tag ?? "no commit tag"}${r.split ? " (gradual deployment: more than one version)" : ""}${r.deployedAt ? `, deployed ${r.deployedAt}` : ""}${r.message ? ` — ${r.message}` : ""}`));
}

/** GitHub's side of the gate: `[{ ok, reason }]` for "on the default branch" and "pre-prod deployment succeeded". */
export function githubGate(run, repo, sha) {
  const checks = [];
  const branch = ghApi(run, `repos/${repo}`).default_branch;
  let compare = null;
  try {
    compare = ghApi(run, `repos/${repo}/compare/${sha}...${branch}`);
  } catch (err) {
    if (!err.notFound) throw err;
  }
  // Compared from the commit to the branch: "behind by 0" means the branch contains it.
  const onBranch = compare !== null && compare.behind_by === 0 && ["ahead", "identical"].includes(compare.status);
  checks.push({ ok: onBranch, reason: onBranch ? `${sha} is on ${branch}` : `${sha} is not on ${branch} of ${repo}` });

  const records = ghApi(run, `repos/${repo}/deployments?sha=${sha}&environment=${PREPROD}&per_page=100`) ?? [];
  if (records.length === 0) {
    checks.push({ ok: false, reason: `GitHub has no ${PREPROD} deployment record for ${sha}` });
    return checks;
  }
  const newest = [...records].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  const statuses = ghApi(run, `repos/${repo}/deployments/${newest.id}/statuses?per_page=100`) ?? [];
  const state = [...statuses].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0]?.state ?? "none";
  checks.push({ ok: state === "success",
    reason: state === "success" ? `GitHub's newest ${PREPROD} deployment of ${sha} succeeded (1 of ${records.length} record(s) read)`
      : `GitHub's newest ${PREPROD} deployment of ${sha} is "${state}", not success` });
  return checks;
}

/** The gate's three rules about the commit, not the one about the version: `{ ok, checks: [{ ok, reason }] }`. `workers` are the pre-prod Worker names. */
export async function releaseGate({ cf, run }, { repo, sha, workers }) {
  const checks = githubGate(run, repo, sha);
  const cloudflare = await verifyDeploy(cf, workers, sha);
  checks.push(...cloudflare.results.map((r) => ({ ok: r.ok, reason: r.reason })));
  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * Read-only: for each Worker, the newest version tagged `sha` among those a rollback can
 * reach. Actions are `{ worker, state: "ok" | "create" | "conflict", summary, versionId }`.
 */
export async function planRollback(cf, workers, sha) {
  const actions = [];
  for (const worker of workers) {
    const versions = await listWorkerVersions(cf, worker);
    if (versions === null) {
      actions.push({ worker, state: "conflict", summary: `Worker "${worker}" does not exist` });
      continue;
    }
    const target = versions.find((v) => v.annotations?.[TAG] === sha);
    const running = await runningVersion(cf, worker);
    if (!target) {
      actions.push({ worker, state: "conflict", summary: `Worker "${worker}" has no version tagged ${sha} among its ${versions.length} newest; a rollback reaches the 100 newest` });
    } else if (running.versionId === target.id && !running.split) {
      actions.push({ worker, state: "ok", summary: `Worker "${worker}" is already running ${sha} (version ${target.id})` });
    } else {
      actions.push({ worker, state: "create", versionId: target.id,
        summary: `roll Worker "${worker}" back to version ${target.id} (${sha}); it is running ${running.tag ?? "a version with no commit tag"}` });
    }
  }
  return actions;
}

/**
 * Makes each planned version the one serving traffic, in the order planned. Bindings, data and
 * secrets are not changed by a rollback. When a Worker refuses, the error names the ones that
 * are back already and the ones that are not.
 */
export async function applyRollback({ cf, log }, actions, sha) {
  if (actions.some((a) => a.state === "conflict")) throw new Error("refusing to roll back: a Worker has no version for that commit, so the app would end up on two commits");
  const planned = actions.filter((a) => a.state === "create");
  for (const [i, action] of planned.entries()) {
    try {
      await deployWorkerVersion(cf, action.worker, action.versionId, `rollback to ${sha}`);
    } catch (err) {
      const names = (list) => list.map((a) => `"${a.worker}"`).join(", ") || "none";
      throw new Error(`the rollback stopped at Worker "${action.worker}": ${err.message}. Rolled back so far: ${names(planned.slice(0, i))}. NOT rolled back: ${names(planned.slice(i))}. Run the same command again: it rolls back the ones that are left`);
    }
    log(`  + Worker "${action.worker}" now serves version ${action.versionId} (${sha})`);
  }
}
