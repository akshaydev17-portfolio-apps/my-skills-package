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
//   check-workers (a deploy job's step, before the deploy, and in production before migrate) asks the same endpoints
//                 as many rounds in a row, and refuses at the first round in which a Worker is
//                 not reported. It creates nothing.
//
// The three endpoints are the ones wrangler 4.177.0's deploy asks (cloudflare.mjs has the
// shapes): it reads workers/services/<name> before the upload and workers/workers/<name>
// right after it, and it writes workers/scripts/<name>/subdomain after that (and reads it
// only as a fallback on a first deploy). This tool reads all three.
//
// NEVER OVER AN EXISTING WORKER. The upload call replaces a Worker of the same name, and the
// API has no create-only form. So a Worker is uploaded only when none of the three endpoints,
// nor the account's list of Workers, reports it, asked once for the plan and again immediately
// before the upload. Nothing is uploaded to a Worker reported anywhere. What that cannot rule
// out: a Worker made by someone else in the seconds between the last read and the upload, or
// one so new that no read reports it yet.
//
// PLACEHOLDER OR REAL DEPLOY. One rule, `workerServes`, tells them apart everywhere. A Worker
// that serves a real deploy is left exactly as it is. One that still serves the placeholder is
// waited for by every --apply, because an earlier run may have stopped during its wait, and
// its workers.dev and previews are turned off when they are not. When the tool cannot tell, it
// writes nothing. If Cloudflare's reads may only be lagging, it waits. If the serving version is
// older than the 100 Cloudflare lists and cannot be read by its id, it says so at once, in the
// plan: waiting would not change that answer.
//
// NO WAIT WITHOUT END. Every bound is in `WORKER_WAIT`, and bootstrap's wait and the guard
// both stop at the first of them:
//   time      `timeoutMs` on the clock since the wait began, looked at after every round
//   rounds    as many rounds as fit in that time plus one, so a clock that stands still, or
//             answers that alternate for ever, cannot keep it going
//   request   `requestTimeoutMs` for each request of this file (`uploadTimeoutMs` for the
//             upload), until its whole answer is read, body included: a request Cloudflare never
//             answers, or whose answer stalls or breaks off half way, is given up and, in the
//             wait, counted as not answered. A round is at most nine requests, so even if every
//             one of them hangs the wait ends within `timeoutMs` plus one round
// An answer that is an error is either worth asking again (429, 5xx, a dropped or unanswered
// connection: counted, and the bounds above still hold) or stops the run at once.
//
// Every request here is made with the deploy token, the one a deploy asks these endpoints
// with, so the answer is the one the deploy will get.

import { activeDeployment, getWorkerSubdomain, getWorkerVersion, listWorkerVersions, setWorkerSubdomain, uploadWorkerModule, withoutAccount, workerExists, workerReportedOn } from "./cloudflare.mjs";
import { loadWorkerConfigs } from "./configs.mjs";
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
export const WORKER_WAIT = { rounds: 5, intervalMs: 3000, timeoutMs: 5 * 60 * 1000, requestTimeoutMs: 10 * 1000, uploadTimeoutMs: 30 * 1000 };

const refused = (err) => err.status === 401 || err.status === 403;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
/** Worth asking again: Cloudflare was busy or failing, or the request never got an answer. */
const transient = (err) => err.status === 429 || err.status >= 500 || err.unanswered === true ||
  (err.status === undefined && err.name === "TypeError" && /fetch failed/i.test(err.message));

/**
 * `cf` whose every request is given up after `ms`, counted until the whole answer is read: the
 * request is aborted and fails with an error marked `unanswered`. So does one whose connection
 * drops while the body is read. Without it a request Cloudflare never answers, or answers only
 * in part, would hold a wait for as long as the connection stays open. The response it gives
 * has the parts `cfRequest` uses: `ok`, `status` and `json()`, which holds the body already read.
 */
export function withRequestTimeout(cf, ms) {
  if (!(ms > 0)) return cf;
  const fetch = (url, init = {}) => new Promise((resolve, reject) => {
    const abort = new AbortController();
    const path = withoutAccount(String(url).replace(/^https?:\/\/[^/]+(?:\/client\/v4)?/, "").split("?")[0]);
    const unanswered = (what) => Object.assign(new Error(`Cloudflare did not answer ${init.method ?? "GET"} ${path} ${what}`), { unanswered: true });
    const timer = setTimeout(() => {
      abort.abort();
      reject(unanswered(`within ${seconds(ms)}`));
    }, ms);
    const answer = async () => {
      const res = await cf.fetch(url, { ...init, signal: abort.signal });
      let json;
      try {
        const body = await res.json();
        json = async () => body;
      } catch (err) {
        // A whole body that is not JSON is an answer, which `cfRequest` reports by its status; any other failure is a body that did not arrive.
        if (err.name !== "SyntaxError") throw unanswered(`in full: the connection failed while its answer was read (${err.message})`);
        json = async () => { throw err; };
      }
      return { ok: res.ok, status: res.status, json };
    };
    answer().then(resolve, reject).finally(() => clearTimeout(timer));
  });
  return { ...cf, fetch };
}

/** Why a Worker whose serving version cannot be found is not waited for, and what to do: one text for the plan and for a run. */
const unlistedReason = (name) => `Worker "${name}" exists, but the version it serves is not among the versions Cloudflare lists for it (the ${VERSIONS_LISTED} newest) and could not be read by its id, ` +
  `so the tool cannot tell a placeholder from a real deploy. Waiting would not change that, so it does not wait, and it writes nothing to this Worker. ` +
  `If the app is deployed there, deploy it again (its newest version then serves and is listed) and run this command again; ` +
  `if you do not know what it serves, look at the Worker's deployments in the Cloudflare dashboard first`;
const VERSIONS_LISTED = 100;
/** Why a Worker that is "unread" (see `workerServes`) is waited for: one text for the plan and for a wait that ran out. */
const UNREAD_REASON = "Cloudflare reports no deployment of the Worker yet, or its list of versions does not yet hold the version the Worker serves (for one made by a secret change, the version before it too), so the tool cannot tell a placeholder from a real deploy";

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
 * What `name` serves:
 *   "placeholder"  the version bootstrap uploaded
 *   "deploy"       a version the app deployed
 *   "unread"       Cloudflare's answers do not say yet: it reports no deployment, or answers
 *                  the list of versions with "no such Worker", or lists fewer than 100 versions
 *                  (so all there are) without the serving one, or without the one a secret
 *                  change was made on. That can be its reads lagging behind a create, so it is
 *                  worth waiting for
 *   "unlisted"     Cloudflare lists 100 versions, so there may be older ones it does not show,
 *                  and the serving version cannot be told apart: it is not among them and
 *                  cannot be read by its id, or it was made by a secret change and the versions
 *                  before it are beyond the list. Waiting does not change this answer
 *
 * The placeholder is known by its version's message. Setting a secret makes a new version,
 * which may not keep that message, so a version made by a secret change (`workers/triggered_by`
 * is "secret") counts as what the version before it was. In a gradual deployment one deployed
 * version is enough for "deploy". A serving version a full list does not hold (a Worker rolled
 * back a long way) is read by its id.
 */
export async function workerServes(cf, name) {
  const serving = (await activeDeployment(cf, name))?.versions ?? [];
  if (serving.length === 0) return "unread";
  const versions = await listWorkerVersions(cf, name);
  if (versions === null) return "unread";
  const full = versions.length >= VERSIONS_LISTED;
  const unsettled = full ? "unlisted" : "unread";
  const isPlaceholder = (v) => v.annotations?.["workers/message"] === PLACEHOLDER_MESSAGE;
  const bySecret = (v) => v.annotations?.["workers/triggered_by"] === "secret";
  const kinds = [];
  for (const { version_id } of serving) {
    const at = versions.findIndex((v) => v.id === version_id);
    // From the serving version back to the first one that is not a secret change: that is what it is.
    let origin = at === -1 ? undefined : versions.slice(at).find((v) => isPlaceholder(v) || !bySecret(v));
    if (at === -1 && full) {
      let version = null;
      try {
        version = await getWorkerVersion(cf, name, version_id);
      } catch (err) {
        if (err.status !== 404) throw err;
      }
      // A secret change this far back cannot be traced to the version before it.
      if (version && (isPlaceholder(version) || !bySecret(version))) origin = version;
    }
    kinds.push(!origin ? unsettled : isPlaceholder(origin) ? "placeholder" : "deploy");
  }
  if (kinds.includes("deploy")) return "deploy";
  return kinds.includes(unsettled) ? unsettled : "placeholder";
}

/**
 * Read-only. One action for each Worker name, `{ step: "workers", kind: "worker", state, summary, name }`,
 * with `serves` (see `workerServes`) for a Worker that exists:
 *   ok      reported on all three endpoints. A real deploy is left exactly as it is. The
 *           placeholder is waited for (`wait: true`), and has workers.dev and previews turned off
 *           if they are not: one round of answers does not show that Cloudflare is done with it
 *   create  reported nowhere, the account's list included: `--apply` creates the placeholder and waits
 *   warn    reported in some places only, or Cloudflare does not say yet what it serves
 *           (`wait: true`): its reads lag behind; `--apply` uploads nothing and waits
 * A deploy token that cannot be read, or that Cloudflare refuses, is a conflict (`unread: true`).
 * So is a Worker whose serving version cannot be found (`unlisted: true`): nothing is waited
 * for and nothing is written, because no wait changes that answer.
 * `deployCf()` gives `cf` with the deploy token.
 */
export async function planWorkers({ deployCf }, names, { requestTimeoutMs } = WORKER_WAIT) {
  const line = (state, summary, extra = {}) => ({ step: "workers", kind: "worker", state, summary, ...extra });
  const unique = [...new Set(names)];
  if (unique.length === 0) return [];
  let cf;
  try {
    cf = withRequestTimeout(deployCf(), requestTimeoutMs);
  } catch (err) {
    return [line("conflict", `the Workers cannot be read, so none can be created or waited for: ${withoutAccount(err.message)}`, { unread: true })];
  }
  const actions = [];
  for (const name of unique) {
    let found;
    let serves;
    try {
      found = await lookFor(cf, name);
      if (found.listed) serves = await workerServes(cf, name);
    } catch (err) {
      if (!refused(err)) throw err;
      actions.push(line("conflict", `the deploy token may not read Worker "${name}" (${withoutAccount(err.message)}) — it needs "${WORKERS_EDIT_PERMISSION}", as every deploy does`, { name, unread: true }));
      continue;
    }
    if (serves === "unlisted") {
      actions.push(line("conflict", unlistedReason(name), { name, serves, unlisted: true }));
    } else if (found.missing.length === 0 && serves === "placeholder") {
      actions.push(line("ok", `Worker "${name}" exists and still serves the placeholder — --apply uploads nothing, waits until Cloudflare reports it ${WORKER_WAIT.rounds} rounds in a row, and turns workers.dev and previews off if they are not`, { name, serves, wait: true }));
    } else if (found.missing.length === 0 && serves === "unread") {
      actions.push(line("warn", `Worker "${name}" exists, but ${UNREAD_REASON} — --apply uploads nothing and waits, for at most ${seconds(WORKER_WAIT.timeoutMs)}, until it can`, { name, serves, wait: true }));
    } else if (found.missing.length === 0) {
      actions.push(line("ok", `Worker "${name}" exists (Cloudflare reports it on all three endpoints a deploy asks); it is left exactly as it is`, { name, serves }));
    } else if (found.reported.length === 0 && !found.listed) {
      actions.push(line("create", `create Worker "${name}" as an inert placeholder (no route, workers.dev and previews off) and wait until Cloudflare reports it, so that its first deploy does not create it`, { name }));
    } else {
      const where = found.reported.length > 0 ? `it does on ${labels(found.reported)}, not on ${labels(found.missing)}` : `the account's list of Workers names it, ${labels(found.missing)} do not`;
      actions.push(line("warn", `Worker "${name}" exists, but Cloudflare does not report it everywhere yet (${where}) — --apply uploads nothing and waits until it does`, { name, serves, wait: true }));
    }
  }
  return actions;
}

/**
 * Polls the three reads of `name` until `rounds` rounds in a row found it on each, or
 * `timeoutMs` has passed since `since` (or as many rounds were asked as fit in that time, so
 * a clock that stands still cannot make it wait for ever). After a full run of rounds it asks
 * what the Worker serves: if that is the placeholder, workers.dev and previews are turned off
 * unless they are off already; a real deploy is sent nothing. With `created`, for a Worker this
 * run has just created, that write is also tried at once. When Cloudflare answers "no such
 * Worker" there, or does not say yet what the Worker serves, the count of rounds starts again. A
 * Worker whose serving version is beyond what Cloudflare lists and cannot be read stops the wait at once, with the reason: no
 * later answer would differ.
 *
 * It always ends (the bounds are at the top of this file): `timeoutMs` on the clock, as many
 * rounds as fit in it plus one, and `requestTimeoutMs` for each request.
 *
 * Returns `{ ok, elapsedMs, asked, notFound: { services, workers, subdomain }, notFoundWrites,
 * unanswered, lastNotFoundMs, last, serves, switchedOff }`: `asked` is the number of rounds,
 * `notFound` counts the not-found answers by endpoint, `unanswered` the requests Cloudflare
 * failed to answer (5xx, 429, a connection that failed, or no answer in time), and `lastNotFoundMs` is when the
 * last not-found answer came, counted from `since`. Those are the measurements of the lag.
 * Any other failure (a refused token, a bug) is thrown at once.
 */
export async function waitForWorker({ cf: given, sleep, now = Date.now }, name, { rounds, intervalMs, timeoutMs, requestTimeoutMs, since = now(), created = false }) {
  const cf = withRequestTimeout(given, requestTimeoutMs);
  const notFound = { services: 0, workers: 0, subdomain: 0 };
  const seen = { asked: 0, notFoundWrites: 0, unanswered: 0, lastNotFoundMs: null, last: {}, serves: null, switchedOff: false };
  const result = (ok) => ({ ok, elapsedMs: now() - since, notFound, ...seen });
  const maxRounds = Math.ceil(timeoutMs / intervalMs) + 1;
  const isOff = (set) => set.enabled === false && set.previews_enabled !== true;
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
    if (!isOff(set)) {
      throw new Error(`Worker "${name}" still serves the placeholder, but Cloudflare's answer does not say that workers.dev and previews are off on it (enabled: ${set.enabled}, previews_enabled: ${set.previews_enabled}); look at it in the Cloudflare dashboard before the app's first deploy`);
    }
    return true;
  };
  /** True when nothing is left to do: a real deploy, or a placeholder with workers.dev and previews off. */
  const settle = async () => {
    let set;
    try {
      seen.serves = await workerServes(cf, name);
      if (seen.serves === "unlisted") throw Object.assign(new Error(unlistedReason(name)), { unlisted: true });
      if (seen.serves !== "placeholder") return seen.serves === "deploy";
      set = await getWorkerSubdomain(cf, name);
    } catch (err) {
      if (err.unlisted || !transient(err)) throw err;
      seen.unanswered += 1;
      return false;
    }
    if (set === null) {
      notFound.subdomain += 1;
      seen.lastNotFoundMs = now() - since;
      return false;
    }
    if (isOff(set)) return true;
    seen.switchedOff = await switchOffNow();
    return seen.switchedOff;
  };
  if (created) seen.switchedOff = await switchOffNow();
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
    if (streak >= rounds && !seen.switchedOff && !(await settle())) streak = 0;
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
 * Worker that has appeared since the plan gets no upload: it is waited for like any other.
 * Returns `{ created }`: whether this run uploaded the placeholder.
 */
export async function applyWorker({ cf, sleep, now = Date.now, log }, action, wait = WORKER_WAIT) {
  const { name } = action;
  let created = false;
  if (action.state === "create") {
    // Asked again at the last moment: the upload would replace a Worker that has appeared since the plan.
    const again = await lookFor(withRequestTimeout(cf, wait.requestTimeoutMs), name);
    if (again.reported.length > 0 || again.listed) {
      log(`  · Worker "${name}" is reported by Cloudflare now, so nothing is uploaded to it`);
    } else {
      await uploadWorkerModule(withRequestTimeout(cf, wait.uploadTimeoutMs), name, { module: PLACEHOLDER_MODULE, source: PLACEHOLDER_SOURCE, compatibilityDate: PLACEHOLDER_COMPATIBILITY_DATE, message: PLACEHOLDER_MESSAGE });
      created = true;
      log(`  + created Worker "${name}" as an inert placeholder; waiting until Cloudflare reports it`);
    }
  }
  const found = await waitForWorker({ cf, sleep, now }, name, { ...wait, created });
  const from = created ? "after the upload was acknowledged" : "after this run began to wait";
  const answers = WORKER_ENDPOINTS.map((e) => `${LABEL[e]} ${found.last[e] === true ? "found" : found.last[e] === false ? "not found" : "no answer"}`).join(", ");
  const unanswered = found.unanswered > 0 ? `; ${found.unanswered} request(s) got no answer or a server error` : "";
  const unsaid = found.serves === "unread" ? `; ${UNREAD_REASON}, and it wrote no setting of the Worker` : "";
  if (!found.ok) {
    throw new Error(`Cloudflare did not report Worker "${name}" on every endpoint a deploy asks, ${wait.rounds} rounds in a row${found.serves === "unread" ? ", and what it serves" : ""}, within ${seconds(found.elapsedMs)} (${found.asked} rounds asked; last answers: ${answers}; not-found answers: ${notFoundSummary(found)}${unanswered}${unsaid}). ` +
      `${created ? `The Worker was created by this run${found.switchedOff ? "" : ", and Cloudflare has not yet taken the write that turns workers.dev and previews off on it: look at it in the Cloudflare dashboard"}` : "Nothing was uploaded"}. ` +
      `Do not deploy the app yet. Run the same command again: it uploads nothing to a Worker Cloudflare reports anywhere, waits for the same ${wait.rounds} rounds in a row again as long as the Worker is not deployed, and turns workers.dev and previews off if they are not`);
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
 * The guard a deploy job runs before it deploys anything, and in production before it migrates: each Worker must be
 * reported on all three endpoints, `rounds` rounds in a row, as bootstrap's wait asks. The first
 * round that misses one refuses that Worker: a deploy must not start then. Reads only.
 * It ends after `rounds` rounds for each Worker, and a request Cloudflare does not answer in full
 * within `requestTimeoutMs` fails the step: a deploy does not start on no answer.
 * `{ ok, results: [{ worker, ok, reason }] }`.
 */
export async function checkWorkers({ cf: given, sleep }, names, { rounds, intervalMs, requestTimeoutMs } = WORKER_WAIT) {
  const cf = withRequestTimeout(given, requestTimeoutMs);
  const results = [];
  for (const name of [...new Set(names)]) {
    try {
      let round = 0;
      let missing = [];
      while (round < rounds && missing.length === 0) {
        if (round > 0) await sleep(intervalMs);
        round += 1;
        const answers = await readWorker(cf, name);
        missing = WORKER_ENDPOINTS.filter((e) => !answers[e]);
      }
      const reported = WORKER_ENDPOINTS.filter((e) => !missing.includes(e));
      results.push(missing.length === 0
        ? { worker: name, ok: true, reason: `Worker "${name}" exists: Cloudflare reports it on all three endpoints a deploy asks, ${rounds} rounds in a row` }
        : { worker: name, ok: false, reason: `Worker "${name}" is not reported by Cloudflare on ${labels(missing)}${round > 1 ? ` in round ${round} of ${rounds}, after it was in the round before` : ""}${reported.length > 0 ? ` (it is on ${labels(reported)}: Cloudflare's reads have not caught up with a Worker made moments ago)` : ""}` });
    } catch (err) {
      if (!refused(err)) throw err;
      results.push({ worker: name, ok: false, reason: `Worker "${name}" could not be read: Cloudflare refused the deploy token (${withoutAccount(err.message)}). The reads need "${WORKERS_READ_PERMISSION}", which "${WORKERS_EDIT_PERMISSION}" includes` });
    }
  }
  return { ok: results.every((r) => r.ok), results };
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

/** The last line of a plan that creates nothing and has `waits` Workers to wait for. */
export const waitsSummary = (waits) => `nothing to create; --apply waits until Cloudflare reports ${waits} Worker(s) that no deploy has reached yet, or that it does not report everywhere`;
