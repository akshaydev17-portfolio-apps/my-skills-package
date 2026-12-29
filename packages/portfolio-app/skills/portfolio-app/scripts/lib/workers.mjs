// A Worker exists before its first deploy.
//
// Why: Cloudflare's Workers API is not read-after-write consistent for a Worker it has just
// created. `wrangler deploy` creates a missing Worker by uploading it, reads it back within
// a second, and treats "This Worker does not exist on your account" (404, error 10007) as
// fatal, with no retry. On time-track's first pre-prod deploy that answer came half a second
// after Cloudflare had acknowledged the upload, and it came after the database had been
// migrated. So a deploy is never what creates a Worker:
//
//   bootstrap     creates each Worker that Cloudflare does not report, as an inert
//                 placeholder, and waits here, where waiting is safe, until Cloudflare reports
//                 it on every endpoint a deploy asks, several rounds in a row. It prints how
//                 long that took and how many "not found" answers it got on the way.
//   check-workers (a deploy job's step, before anything is migrated) asks the same endpoints
//                 and refuses when a Worker is not reported. It creates nothing.
//
// The three endpoints are the ones wrangler 4.177.0's deploy asks (cloudflare.mjs has the
// shapes): it reads workers/services/<name> before the upload and workers/workers/<name>
// right after it, and it writes workers/scripts/<name>/subdomain after that (and reads it
// only as a fallback on a first deploy). This tool reads all three.
//
// NEVER OVER AN EXISTING WORKER. The upload call replaces a Worker of the same name, and the
// API has no create-only form. So a Worker is uploaded only when none of the three endpoints,
// nor the account's list of Workers, reports it, asked once for the plan and again immediately
// before the upload. A Worker reported anywhere is left exactly as it is: nothing is uploaded
// to it and its workers.dev setting is not touched. What that cannot rule out: a Worker made by
// someone else in the seconds between the last read and the upload, or one so new that no
// read reports it yet.
//
// Every request here is made with the deploy token, the one a deploy asks these endpoints
// with, so the answer is the one the deploy will get.

import { setWorkerSubdomain, uploadWorkerModule, withoutAccount, workerExists, workerReportedOn } from "./cloudflare.mjs";
import { loadWorkerConfigs } from "./configs.mjs";
import { runningVersion } from "./deploys.mjs";
import { DEFAULT_WRANGLER, discoverWranglerFiles, resolveWranglerPath } from "./wrangler-config.mjs";

export const WORKER_ENDPOINTS = ["services", "workers", "subdomain"];
/** How each endpoint is printed: its path under the account, without the account. */
const LABEL = { services: "workers/services/<name>", workers: "workers/workers/<name>", subdomain: "workers/scripts/<name>/subdomain" };
const labels = (endpoints) => endpoints.map((e) => LABEL[e]).join(", ");

/** The token permissions these calls need, as the Cloudflare dashboard names them. Every token that deploys Workers has the second. */
export const WORKERS_READ_PERMISSION = "Account · Workers Scripts · Read";
export const WORKERS_EDIT_PERMISSION = "Account · Workers Scripts · Edit";

/** What marks the placeholder: the message of the version bootstrap uploads. `status` prints it. */
export const PLACEHOLDER_MESSAGE = "portfolio-app placeholder: created by bootstrap, replaced by the app's first deploy";
export const PLACEHOLDER_MODULE = "placeholder.mjs";
/**
 * Inert: it has no binding, no secret and no state, makes no request of its own and answers
 * 404 to everything. Nothing reaches it anyway: bootstrap gives it no route and turns
 * workers.dev and previews off.
 */
export const PLACEHOLDER_SOURCE = `// Created by portfolio-app bootstrap, so that the app's first deploy finds a Worker that
// already exists. It does nothing. The app's first deploy replaces it.
export default {
  fetch() {
    return new Response("Not deployed yet.\\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  },
};
`;
const PLACEHOLDER_COMPATIBILITY_DATE = "2026-12-01";

/**
 * How long bootstrap waits for Cloudflare to report a Worker. A round is the three reads; the
 * Worker counts as reported after `rounds` rounds in a row that all found it, because
 * Cloudflare's answers can alternate between found and not found for a while after a create.
 */
export const WORKER_WAIT = { rounds: 5, intervalMs: 3000, timeoutMs: 5 * 60 * 1000 };

const refused = (err) => err.status === 401 || err.status === 403;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** What each of the three endpoints says of `name` right now: `{ services, workers, subdomain }`, true where Cloudflare reports it. */
export async function readWorker(cf, name) {
  const answers = {};
  for (const endpoint of WORKER_ENDPOINTS) answers[endpoint] = await workerReportedOn(cf, endpoint, name);
  return answers;
}

/**
 * Everything that could show `name` exists: `{ reported, missing, listed }`. The account's
 * list of Workers is asked only when none of the three endpoints reports it: one more witness
 * before anything is uploaded.
 */
async function lookFor(cf, name) {
  const answers = await readWorker(cf, name);
  const reported = WORKER_ENDPOINTS.filter((e) => answers[e]);
  const missing = WORKER_ENDPOINTS.filter((e) => !answers[e]);
  return { reported, missing, listed: reported.length === 0 ? await workerExists(cf, name) : true };
}

/**
 * Read-only. One action for each Worker name, `{ step: "workers", kind: "worker", state, summary, name }`:
 *   ok      reported on all three endpoints: left exactly as it is
 *   create  reported nowhere, the account's list included: `--apply` creates the placeholder and waits
 *   warn    reported in some places only (`wait: true`): it exists and Cloudflare's reads lag
 *           behind; `--apply` uploads nothing and waits
 * A deploy token that cannot be read, or that Cloudflare refuses, is a conflict (`unread: true`).
 * `deployCf()` gives `cf` with the deploy token.
 */
export async function planWorkers({ deployCf }, names) {
  const line = (state, summary, extra = {}) => ({ step: "workers", kind: "worker", state, summary, ...extra });
  const unique = [...new Set(names)];
  if (unique.length === 0) return [];
  let cf;
  try {
    cf = deployCf();
  } catch (err) {
    return [line("conflict", `the Workers cannot be read, so none can be created or waited for: ${withoutAccount(err.message)}`, { unread: true })];
  }
  const actions = [];
  for (const name of unique) {
    let found;
    try {
      found = await lookFor(cf, name);
    } catch (err) {
      if (!refused(err)) throw err;
      actions.push(line("conflict", `the deploy token may not read Worker "${name}" (${withoutAccount(err.message)}) — it needs "${WORKERS_EDIT_PERMISSION}", as every deploy does`, { name, unread: true }));
      continue;
    }
    if (found.missing.length === 0) {
      actions.push(line("ok", `Worker "${name}" exists (Cloudflare reports it on all three endpoints a deploy asks); it is left exactly as it is`, { name }));
    } else if (found.reported.length === 0 && !found.listed) {
      actions.push(line("create", `create Worker "${name}" as an inert placeholder (no route, workers.dev and previews off) and wait until Cloudflare reports it, so that its first deploy does not create it`, { name }));
    } else {
      const where = found.reported.length > 0 ? `it does on ${labels(found.reported)}, not on ${labels(found.missing)}` : `the account's list of Workers names it, ${labels(found.missing)} do not`;
      actions.push(line("warn", `Worker "${name}" exists, but Cloudflare does not report it everywhere yet (${where}) — --apply uploads nothing and waits until it does`, { name, wait: true }));
    }
  }
  return actions;
}

/**
 * Polls the three reads of `name` until `rounds` rounds in a row found it on each, or
 * `timeoutMs` has passed since `since` (or as many rounds were asked as fit in that time, so
 * a clock that stands still cannot make it wait for ever). With `switchOff`, for a Worker
 * this run has just created, workers.dev and previews are turned off: tried at once, and
 * again after each full run of rounds until Cloudflare takes it. A "no such Worker" answer to
 * that write counts as one more not-found answer and the polling goes on.
 *
 * Returns `{ ok, elapsedMs, asked, notFound: { services, workers, subdomain }, notFoundWrites,
 * unanswered, lastNotFoundMs, last, switchedOff }`: `asked` is the number of rounds,
 * `notFound` counts the not-found answers by endpoint, `unanswered` the requests Cloudflare
 * failed to answer (5xx, 429, or a connection that failed), and `lastNotFoundMs` is when the
 * last not-found answer came, counted from `since`. Those are the measurements of the lag.
 * Any other failure (a refused token, a bug) is thrown at once.
 */
export async function waitForWorker({ cf, sleep, now = Date.now }, name, { rounds, intervalMs, timeoutMs, since = now(), switchOff = false }) {
  const notFound = { services: 0, workers: 0, subdomain: 0 };
  const seen = { asked: 0, notFoundWrites: 0, unanswered: 0, lastNotFoundMs: null, last: {}, switchedOff: false };
  // Worth asking again: Cloudflare was busy or failing, or the request never got an answer. Anything else stops the wait.
  const transient = (err) => err.status === 429 || err.status >= 500 || (err.status === undefined && err.name === "TypeError" && /fetch failed/i.test(err.message));
  const result = (ok) => ({ ok, elapsedMs: now() - since, notFound, ...seen });
  const maxRounds = Math.ceil(timeoutMs / intervalMs) + 1;
  /** True once Cloudflare has taken the write; false when it answered "no such Worker", or not at all. */
  const switchOffNow = async () => {
    let set;
    try {
      set = await setWorkerSubdomain(cf, name, { enabled: false, previewsEnabled: false });
    } catch (err) {
      if (err.status === 404) {
        seen.notFoundWrites += 1;
        seen.lastNotFoundMs = now() - since;
      } else if (transient(err)) seen.unanswered += 1;
      else throw err;
      return false;
    }
    if (set.enabled !== false || set.previews_enabled === true) {
      throw new Error(`Worker "${name}" was created, but Cloudflare's answer does not say that workers.dev and previews are off on it (enabled: ${set.enabled}, previews_enabled: ${set.previews_enabled}); look at it in the Cloudflare dashboard before the app's first deploy`);
    }
    return true;
  };
  if (switchOff) seen.switchedOff = await switchOffNow();
  let streak = 0;
  for (;;) {
    seen.asked += 1;
    seen.last = {};
    for (const endpoint of WORKER_ENDPOINTS) {
      try {
        seen.last[endpoint] = await workerReportedOn(cf, endpoint, name);
      } catch (err) {
        if (!transient(err)) throw err;
        seen.last[endpoint] = null;
        seen.unanswered += 1;
      }
      if (seen.last[endpoint] === false) {
        notFound[endpoint] += 1;
        seen.lastNotFoundMs = now() - since;
      }
    }
    streak = WORKER_ENDPOINTS.every((e) => seen.last[e] === true) ? streak + 1 : 0;
    if (streak >= rounds && switchOff && !seen.switchedOff) {
      seen.switchedOff = await switchOffNow();
      // Not taken: Cloudflare is not done with this Worker yet, so the count starts again.
      if (!seen.switchedOff) streak = 0;
    }
    if (streak >= rounds) return result(true);
    if (now() - since >= timeoutMs || seen.asked >= maxRounds) return result(false);
    await sleep(intervalMs);
  }
}

/** "3 (workers/services/<name> 1, …)" or "none". */
function notFoundSummary(found) {
  const total = WORKER_ENDPOINTS.reduce((sum, e) => sum + found.notFound[e], 0) + found.notFoundWrites;
  if (total === 0) return "none";
  const parts = [...WORKER_ENDPOINTS.map((e) => `${LABEL[e]} ${found.notFound[e]}`), ...(found.notFoundWrites > 0 ? [`the write that turns workers.dev off ${found.notFoundWrites}`] : [])];
  return `${total} (${parts.join(", ")}), the last ${seconds(found.lastNotFoundMs)} in`;
}

/**
 * Carries out one planned Worker action: creates the placeholder if the plan said so and
 * Cloudflare still reports no Worker of that name, then waits until Cloudflare reports it. A
 * Worker that has appeared since the plan gets no upload: it is only waited for.
 * Returns `{ created }`: whether this run uploaded the placeholder.
 */
export async function applyWorker({ cf, sleep, now = Date.now, log }, action, wait = WORKER_WAIT) {
  const { name } = action;
  let created = false;
  if (action.state === "create") {
    // Asked again at the last moment: the upload would replace a Worker that has appeared since the plan.
    const again = await lookFor(cf, name);
    if (again.reported.length > 0 || again.listed) {
      log(`  · Worker "${name}" is reported by Cloudflare now, so nothing is uploaded and it is left as it is`);
    } else {
      await uploadWorkerModule(cf, name, { module: PLACEHOLDER_MODULE, source: PLACEHOLDER_SOURCE, compatibilityDate: PLACEHOLDER_COMPATIBILITY_DATE, message: PLACEHOLDER_MESSAGE });
      created = true;
      log(`  + created Worker "${name}" as an inert placeholder; waiting until Cloudflare reports it`);
    }
  }
  const found = await waitForWorker({ cf, sleep, now }, name, { ...wait, switchOff: created });
  const from = created ? "after the upload was acknowledged" : "after this run began to wait";
  const answers = WORKER_ENDPOINTS.map((e) => `${LABEL[e]} ${found.last[e] === true ? "found" : found.last[e] === false ? "not found" : "no answer"}`).join(", ");
  const unanswered = found.unanswered > 0 ? `; ${found.unanswered} request(s) got no answer or a server error` : "";
  if (!found.ok) {
    throw new Error(`Cloudflare did not report Worker "${name}" on every endpoint a deploy asks, ${wait.rounds} rounds in a row, within ${seconds(found.elapsedMs)} (${found.asked} rounds asked; last answers: ${answers}; not-found answers: ${notFoundSummary(found)}${unanswered}). ` +
      `${created ? `The Worker was created by this run${found.switchedOff ? "" : ", and Cloudflare has not yet taken the write that turns workers.dev and previews off on it: look at it in the Cloudflare dashboard"}` : "Nothing was uploaded"}. ` +
      `Do not deploy the app yet. Run the same command again: it uploads nothing to a Worker Cloudflare reports anywhere, and waits again`);
  }
  log(`  ✓ Cloudflare reports Worker "${name}" on all three endpoints a deploy asks: ${wait.rounds} rounds in a row, ${seconds(found.elapsedMs)} ${from} (${found.asked} rounds asked); not-found answers on the way: ${notFoundSummary(found)}${unanswered}`);
  if (found.switchedOff) log(`  + workers.dev and previews are off on Worker "${name}"`);
  return { created };
}

/** Carries out every planned Worker action, in plan order. */
export async function applyWorkers({ deployCf, sleep, now, log }, actions) {
  for (const action of actions.filter((a) => a.kind === "worker" && (a.state === "create" || a.wait))) {
    await applyWorker({ cf: deployCf(), sleep, now, log }, action);
  }
}

/**
 * The guard a deploy job runs before it migrates or deploys anything: each Worker must be
 * reported on all three endpoints, asked once. Reads only.
 * `{ ok, results: [{ worker, ok, reason }] }`.
 */
export async function checkWorkers(cf, names) {
  const results = [];
  for (const name of [...new Set(names)]) {
    try {
      const answers = await readWorker(cf, name);
      const missing = WORKER_ENDPOINTS.filter((e) => !answers[e]);
      const reported = WORKER_ENDPOINTS.filter((e) => answers[e]);
      results.push(missing.length === 0
        ? { worker: name, ok: true, reason: `Worker "${name}" exists: Cloudflare reports it on all three endpoints a deploy asks` }
        : { worker: name, ok: false, reason: `Worker "${name}" is not reported by Cloudflare on ${labels(missing)}${reported.length > 0 ? ` (it is on ${labels(reported)}: Cloudflare's reads have not caught up with a Worker made moments ago)` : ""}` });
    } catch (err) {
      if (!refused(err)) throw err;
      results.push({ worker: name, ok: false, reason: `Worker "${name}" could not be read: Cloudflare refused the deploy token (${withoutAccount(err.message)}). The reads need "${WORKERS_READ_PERMISSION}", which "${WORKERS_EDIT_PERMISSION}" includes` });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

/**
 * Whether the version `name` serves is the placeholder: its message says so. False for a
 * Worker that has been deployed, and possibly for a placeholder whose secrets were set since
 * (setting a secret makes a new version; whether that version keeps the message was not seen).
 */
export async function servesPlaceholder(cf, name) {
  return (await runningVersion(cf, name)).message === PLACEHOLDER_MESSAGE;
}

/**
 * The live Workers of a clone, for `bootstrap` without `--env`: the Worker of the config that
 * bootstrap was given (`backend/wrangler.jsonc` or `--wrangler`) and of every other tracked
 * Worker config, which is the set `check-workers` asks about in a deploy job.
 * `{ names, notes }`: a config that cannot be read, or has no name, is a note and not a name.
 */
export function liveWorkerNames(run, cloneDir, wranglerFile = DEFAULT_WRANGLER) {
  const names = [];
  const notes = [];
  let tracked = [];
  try {
    tracked = discoverWranglerFiles(run, cloneDir);
  } catch (err) {
    notes.push(`${err.message.split(";")[0]} — only the Worker of ${wranglerFile} is looked for`);
  }
  const own = resolveWranglerPath(cloneDir, wranglerFile);
  const others = tracked.filter((file) => {
    try {
      return resolveWranglerPath(cloneDir, file) !== own;
    } catch {
      return false;
    }
  });
  for (const loaded of loadWorkerConfigs(run, cloneDir, [wranglerFile, ...others])) {
    if (loaded.problem) notes.push(`${loaded.file} was not read (${loaded.problem}), so its Worker is neither looked for nor created`);
    else if (typeof loaded.config.name !== "string" || loaded.config.name === "") notes.push(`${loaded.file} has no "name", so its Worker is neither looked for nor created`);
    else names.push(loaded.config.name);
  }
  return { names, notes };
}

const MARK = { ok: "✓", create: "+", warn: "!", conflict: "✗", info: "·" };

/** The live bootstrap's Workers block: a heading and one line for each action. */
export function formatWorkersPlan(actions, { environment }) {
  return [`Workers (${environment})`, ...actions.map((a) => `  ${MARK[a.state]} ${a.summary}`)].join("\n");
}
