// Feature switches: showing, turning, the release view, the release record and the release
// notes. Every function takes what it needs as arguments; the wiring is in portfolio-app.mjs.
//
// The rules, in one place:
//   - A switch is on only where an environment's store says so. Nothing stored is off.
//   - A switch cannot be on unless every switch it depends on is on. That is held three
//     times: at merge (flags check), at a flip (here) and at every read (the provider).
//   - pre-prod: on and off need nothing but the operator's name.
//   - live, on: the owner's words for it, quoted. Every switch that goes on is named: a
//     dependency that is off is never turned on for the caller, and one that was held off
//     does not come back by itself.
//   - live, off: the owner's words, or, for something broken, what broke and what showed
//     it. The emergency switches off everything that depends on it in the same write, and
//     prints the report the owner is owed.
//   - Every flip, release, recorded rollback and withdrawn note writes one log entry that is never changed afterwards.
//   - The tool removes no switch. It lists the candidates; the owner decides.

import { publicReleaseNotes, resolveFlags, retiredOn } from "../../reader/flags-provider.mjs";
import { notRunning, runningVersion } from "./deploys.mjs";
import { PREPROD, PRODUCTION } from "./env.mjs";
import { bindingsOf } from "./configs.mjs";
import { FLAGS_FILE, dependantsOf, dependenciesOf, emptyDeclaration, parseFlagsFile } from "./flags-file.mjs";
import { FLAGS_BINDING, LOG_PREFIX, NOTES_KEY, RELEASES_KEY, STATE_KEY, listKeys, listStores, permissionError, readKey, storeName, writeKeys } from "./flags-store.mjs";
import { noteLines } from "./release-record.mjs";

/** Days a switch has been on in live before it is listed as a candidate for removal; days off everywhere before the same. */
export const SETTLED_ON_DAYS = 14;
export const UNUSED_OFF_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEPLOY_TOKEN = "deploy token (keychain account cloudflare-deploy-token, or CLOUDFLARE_API_TOKEN)";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const quote = (names) => names.map((n) => `"${n}"`).join(", ");
const utc = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const envName = (environment) => (environment === PREPROD ? "pre-prod" : "live");

// ------------------------------------------------------------------------------------------
// Reading: the declaration at a commit, the store, what an environment runs.

/**
 * flags.json as committed at `sha` in the clone: `{ declaration, problems, missing }`.
 * `missing` is true when that commit has no flags.json (an app with no switches). Throws
 * when the clone does not have the commit.
 */
export function declarationAt(run, cloneDir, sha) {
  const shown = run("git", ["-C", cloneDir, "show", `${sha}:${FLAGS_FILE}`]);
  if (shown.code === 0) return { ...parseFlagsFile(shown.stdout), missing: false };
  if (/does not exist in|exists on disk, but not in/.test(shown.stderr)) return { declaration: emptyDeclaration(), problems: [], missing: true };
  throw new Error(`the clone at ${cloneDir} does not have commit ${sha} (git fetch, then run again)`);
}

/**
 * The store of `repo` in `environment`: `{ id, title, bound }`. `bound` counts the Worker
 * configs that bind it. Refuses when the store does not exist, and when a config binds
 * FLAGS in that environment to any other store.
 */
export async function findStore(cf, { repo, environment, configs = [] }) {
  const title = storeName(repo, environment);
  let stores;
  try {
    stores = await listStores(cf);
  } catch (err) {
    throw permissionError(err, { token: DEPLOY_TOKEN, doing: "read the account's key-value stores" });
  }
  const store = stores.find((s) => s.title === title);
  if (!store) throw new Error(`no switch store "${title}" exists — create it with: portfolio-app bootstrap ${environment === PREPROD ? "--env preprod " : ""}--flags-only --repo ${repo}`);
  let bound = 0;
  for (const { file, config } of configs) {
    for (const entry of bindingsOf(config, environment).kv_namespaces ?? []) {
      if (entry?.binding !== FLAGS_BINDING) continue;
      if (entry.id !== store.id) throw new Error(`${file} binds ${FLAGS_BINDING} in ${environment} to a store that is not "${title}"; the tool will not turn a switch the Workers do not read (check-env says what is wrong)`);
      bound += 1;
    }
  }
  return { ...store, bound };
}

export const emptyState = () => ({ version: 1, flags: {}, updated: null });

/** The store's state document, or the empty one when nothing was ever written. */
export async function readState(cf, storeId) {
  const value = await readKey(cf, storeId, STATE_KEY);
  if (value === null) return emptyState();
  if (!isObject(value) || !isObject(value.flags)) throw new Error(`the store's "${STATE_KEY}" is not a state document; it was changed outside this tool`);
  return { version: 1, flags: value.flags, updated: value.updated ?? null };
}

const isStoredOn = (state, name) => isObject(state.flags[name]) && state.flags[name].on === true;
/** The names stored as on, sorted. */
export const storedOn = (state) => Object.keys(state.flags).filter((n) => isStoredOn(state, n)).sort();
/** The switches a build with this declaration serves as on, sorted. */
export const servedOn = (declaration, state) => [...resolveFlags(declaration.flags, state.flags)].filter(([, f]) => f.on).map(([n]) => n).sort();
/** Every name whose feature that build shows: its switch is served as on, or was removed with the feature kept. */
export const shownBy = (declaration, state) => new Set([...servedOn(declaration, state), ...retiredOn(declaration)]);

/**
 * The one commit every Worker in `workers` is running: `{ sha, problem, deployedAt }`. `sha`
 * is null, and `problem` says why, when a Worker is not deployed, is mid-rollout, carries no
 * commit tag, or the Workers disagree.
 */
export async function runningCommit(cf, workers) {
  const runnings = [];
  for (const worker of workers) runnings.push(await runningVersion(cf, worker));
  const first = runnings[0];
  if (!first) return { sha: null, problem: "no Worker config names a Worker", deployedAt: null };
  for (const running of runnings) {
    if (!running.deployed) return { sha: null, problem: `Worker "${running.worker}" is not deployed`, deployedAt: null };
    const problem = running.tag ? notRunning(running, running.tag) : notRunning(running, "a tagged commit");
    if (problem) return { sha: null, problem, deployedAt: null };
    if (running.tag !== first.tag) return { sha: null, problem: `the Workers run different commits (${first.worker}: ${first.tag}, ${running.worker}: ${running.tag})`, deployedAt: null };
  }
  return { sha: first.tag, problem: null, deployedAt: runnings.map((r) => r.deployedAt).filter(Boolean).sort().at(-1) ?? null };
}

// ------------------------------------------------------------------------------------------
// A flip.

/**
 * What a request to write must carry, by environment and by what it does: a list of problems.
 * `to` is "on" (a release too), "off", "rolled-back" or "withdraw".
 */
export function flipRequestProblems({ environment, to, word, broken, seen, reason, by }) {
  const undoes = to === "off" || to === "rolled-back";
  const problems = [];
  if (!by) problems.push(`say who is running this: --by <name> (or PORTFOLIO_APP_OPERATOR)`);
  else if (/@/.test(by) || /[\u0000-\u001f]/.test(by) || by.length > 80) problems.push(`--by is a name on one line, not an email address`);
  for (const [flag, value] of [["--word", word], ["--broken", broken], ["--seen", seen], ["--reason", reason]]) {
    if (value !== undefined && (value.trim() === "" || /[\u0000-\u001f]/.test(value) || value.length > 500)) problems.push(`${flag} must be one line of at most 500 characters`);
  }
  if (!undoes && (broken !== undefined || seen !== undefined)) problems.push(`--broken and --seen are for switching off something broken; nothing is turned on by them`);
  if (undoes && word !== undefined && (broken !== undefined || seen !== undefined)) problems.push(`give the owner's words (--word) or what broke (--broken and --seen), not both`);
  if (undoes && (broken === undefined) !== (seen === undefined)) problems.push(`${to === "off" ? "an emergency switch-off" : "a rollback of something broken"} needs both --broken "<what broke>" and --seen <the address or check output that showed it>`);
  if (to === "withdraw" && reason === undefined) problems.push(`say why the note is withdrawn: --reason "<why>"`);
  if (environment === PRODUCTION) {
    if (to === "on" && word === undefined) problems.push(`turning a switch on in live needs the owner's words for it: --word "<what the owner said>"`);
    if (undoes && word === undefined && broken === undefined) problems.push(`${to === "off" ? "switching off in live" : "recording a rollback of live"} needs the owner's words (--word "<what the owner said>"), or, if it is broken, --broken "<what broke>" --seen <what showed it>`);
  }
  return problems;
}

/**
 * What turning `names` `to` on or off would change: `{ changes, already, problems }`.
 * `changes` is `[{ name, from, to, because?, by_release? }]`, one for each switch whose served
 * state changes. `because` names the switch it follows; `by_release` marks a change made by the
 * code that went live and not by the store, which stays as it is. A switch turned off that was
 * not known to be served is `from` "stored on".
 * `declaration` is the flags.json of the commit the environment runs (null when that could not
 * be read, which stops a turn-on and not a switch-off). `before` is what was shown until now:
 * by the same commit, unless a release or a rollback is being recorded.
 */
export function planFlip({ declaration, state, names, to, environment, emergency = false, withDependants = false, before = declaration ? shownBy(declaration, state) : new Set() }) {
  const problems = [];
  const changes = [];
  const already = [];
  const where = envName(environment);
  const flags = declaration?.flags ?? {};
  const wanted = [...new Set(names)];

  if (to === "on") {
    if (!declaration) return { changes, already, problems: [`cannot tell which switches ${where} has: its commit could not be read`] };
    const served = servedOn(declaration, state);
    const kept = retiredOn(declaration);
    for (const name of wanted) {
      if (!(name in flags)) {
        const retired = declaration.retired.find((r) => r.name === name);
        if (kept.has(name) && !before.has(name)) changes.push({ name, from: "off", to: "on", by_release: true });
        else problems.push(retired ? `"${name}" was retired; a retired switch is never turned on again` : `the commit ${where} is running does not declare "${name}" in ${FLAGS_FILE}`);
        continue;
      }
      const missing = dependenciesOf(flags, name).filter((d) => !wanted.includes(d) && !served.includes(d));
      if (missing.length > 0) {
        problems.push(`"${name}" needs ${quote(missing)}, which ${missing.length > 1 ? "are" : "is"} off in ${where}: name ${missing.length > 1 ? "them" : "it"} in the same command (--flag ${missing[0]} --flag ${name}), or turn ${missing.length > 1 ? "them" : "it"} on first`);
        continue;
      }
      if (before.has(name) && served.includes(name)) already.push(name);
      else changes.push({ name, from: "off", to: "on" });
    }
    const after = shownBy(declaration, nextState(state, changes, {}));
    const unnamed = [...after].filter((name) => !before.has(name) && !wanted.includes(name));
    if (environment === PRODUCTION && unnamed.length > 0) {
      problems.push(`${quote(unnamed)} ${unnamed.length > 1 ? "were" : "was"} off in ${where} and would be on after this: every switch that goes on in ${where} is named, on the owner's word for it. Add ${unnamed.map((n) => `--flag ${n}`).join(" ")}, or ${unnamed.every((n) => n in flags) ? `switch ${unnamed.length > 1 ? "them" : "it"} off first` : "roll back: a feature whose switch was removed cannot be switched off"}`);
    }
    for (const name of unnamed) {
      const because = dependenciesOf(flags, name).find((d) => changes.some((c) => c.name === d && c.to === "on"));
      changes.push({ name, from: "off", to: "on", ...(because ? { because } : { by_release: true }) });
    }
    for (const name of before) if (!after.has(name)) changes.push({ name, from: "on", to: "off", by_release: true });
    return { changes, already, problems };
  }

  const from = (name) => (before.has(name) ? "on" : "stored on");
  for (const name of wanted) {
    if (!(name in flags) && before.has(name)) {
      problems.push(`"${name}" was removed as a switch and its feature kept: it is always on in the commit ${where} is running, and no switch takes it away. Only a rollback or a new release does`);
      continue;
    }
    if (!(name in flags) && !(name in state.flags)) {
      problems.push(`"${name}" is not a switch of ${where}: neither its ${FLAGS_FILE} nor its store names it`);
      continue;
    }
    if (isStoredOn(state, name)) changes.push({ name, from: from(name), to: "off" });
    else already.push(name);
  }
  // What depends on a switch being turned off, and is stored as on, cannot stay on.
  for (const name of wanted) {
    const dependants = dependantsOf(flags, name).filter((d) => isStoredOn(state, d) && !wanted.includes(d));
    if (dependants.length === 0) continue;
    if (emergency || withDependants) {
      for (const dependant of dependants) if (!changes.some((c) => c.name === dependant)) changes.push({ name: dependant, from: from(dependant), to: "off", because: name });
    } else {
      problems.push(`"${name}" is needed by ${quote(dependants)}, which ${dependants.length > 1 ? "are" : "is"} stored as on in ${where}: name ${dependants.length > 1 ? "them" : "it"} too, or pass --with-dependants to switch ${dependants.length > 1 ? "them" : "it"} off with it`);
    }
  }
  return { changes, already, problems };
}

/** The state after `changes`, each switch changed in the store stamped with when and by which log entry. */
export function nextState(state, changes, { at, entry }) {
  const flags = { ...state.flags };
  const flips = changes.filter((c) => !c.by_release);
  for (const change of flips) flags[change.name] = { on: change.to === "on", since: at, entry };
  return { version: 1, flags, updated: flips.length > 0 ? at : state.updated };
}

// ------------------------------------------------------------------------------------------
// The release notes.

/**
 * The release-notes document after a flip or a release. It holds released features and
 * approved notes only:
 *   - every switch that reads as on has its feature's line (the `release_note` of
 *     flags.json), dated by when it was turned on;
 *   - a switch turned off, for any reason, loses its line;
 *   - a switch the running commit lists as retired keeps its line when the feature stayed
 *     ("settled": "on") and loses it when the feature was scratched;
 *   - a switch the running commit does not know (after a rollback) keeps its line while it is
 *     stored as on. It is not served meanwhile: see publicReleaseNotes;
 *   - the approved notes for changes that have no switch are the ones the release record
 *     serves: a withdrawn one is not in the document at all.
 * `declaration` is the flags.json of the commit the environment runs, or null when that could
 * not be read or is not sound: then, of the features, only the lines of switches that are off go.
 * `refresh` re-reads each feature line's words from the declaration (a release does that).
 */
export function nextNotes(notes, { declaration, state, changes = [], record, at, refresh = false }) {
  const date = at.slice(0, 10);
  const flags = declaration?.flags ?? {};
  const kept = retiredOn(declaration);
  const scratched = new Set((declaration?.retired ?? []).filter((r) => r.settled === "scratched").map((r) => r.name));
  const resolved = resolveFlags(flags, state.flags);
  const changedNames = new Set(changes.filter((c) => !c.by_release).map((c) => c.name));
  const keepsLine = (name) => {
    if (changedNames.has(name) || scratched.has(name)) return false;
    if (resolved.has(name)) return resolved.get(name).on;
    return kept.has(name) || isStoredOn(state, name);
  };
  const stored = (isObject(notes) && Array.isArray(notes.entries) ? notes.entries : [])
    .filter((e) => isObject(e) && typeof e.note === "string" && typeof e.date === "string" && (e.kind === "change" || (e.kind === "feature" && typeof e.flag === "string")));

  const lines = stored.filter((e) => e.kind === "feature" && keepsLine(e.flag))
    .map((e) => (refresh && flags[e.flag] ? { ...e, note: flags[e.flag].release_note } : e));
  const listed = new Set(lines.map((e) => e.flag));
  const features = [...resolved].filter(([name, flag]) => flag.on && !listed.has(name))
    .map(([name]) => ({ date: typeof state.flags[name].since === "string" ? state.flags[name].since.slice(0, 10) : date, kind: "feature", flag: name, note: flags[name].release_note }));
  // Newest first; lines of one day keep the order they were written in.
  const entries = [...noteLines(record), ...features, ...lines].map((e, i) => [e, i]).sort(([a, i], [b, j]) => b.date.localeCompare(a.date) || i - j).map(([e]) => e);
  const changed = !isObject(notes) || JSON.stringify(entries) !== JSON.stringify(stored);
  return { doc: { version: 1, updated: changed ? at : notes.updated ?? at, entries }, changed };
}

/** What a release-notes page serves from `notes`: `{ entries: [{ date, note }], updated }`, with no switch named. */
export function servedNotes(notes, { declaration, state }) {
  const flags = declaration?.flags ?? {};
  return publicReleaseNotes(notes, resolveFlags(flags, state.flags), retiredOn(declaration));
}

// ------------------------------------------------------------------------------------------
// The log.

/** A new entry's id: when, and four random bytes so two entries of one second do not collide. */
export const entryId = (at, randomBytes) => `${at}-${randomBytes(4).toString("hex")}`;
export const entryKey = (id) => `${LOG_PREFIX}${id}`;

/** The newest `limit` log entries, newest first. An entry that cannot be read is given as `{ id, unreadable }`. */
export async function readLog(cf, storeId, { limit = 20 } = {}) {
  const keys = (await listKeys(cf, storeId, LOG_PREFIX)).sort().slice(-limit).reverse();
  const entries = [];
  for (const key of keys) {
    try {
      const entry = await readKey(cf, storeId, key);
      entries.push(isObject(entry) ? entry : { id: key.slice(LOG_PREFIX.length), unreadable: true });
    } catch {
      entries.push({ id: key.slice(LOG_PREFIX.length), unreadable: true });
    }
  }
  return entries;
}

/** One change of a plan or a log entry, as a line. */
export const describeChange = (c) => `${c.name}: ${c.from} → ${c.to}${c.because ? ` (it depends on ${c.because})` : c.by_release ? " (by the code that went live)" : ""}`;

/** One log entry as lines a person reads. */
export function formatEntry(entry) {
  if (entry.unreadable) return [`${entry.id}  (this entry could not be read)`];
  const lines = [`${entry.id}  ${entry.kind}  by ${entry.by}`];
  if (entry.kind === "release") lines.push(`    released ${entry.released}`);
  if (entry.kind === "rollback") lines.push(`    rolled back to ${entry.released}`);
  for (const change of entry.changes ?? []) lines.push(`    ${describeChange(change)}`);
  for (const note of entry.notes ?? []) lines.push(`    note: ${note}`);
  for (const note of entry.withdrawn ?? []) lines.push(`    withdrawn note: ${note}`);
  for (const note of entry.restored ?? []) lines.push(`    note served again: ${note}`);
  if (entry.reason) lines.push(`    reason: ${entry.reason}`);
  if (entry.word) lines.push(`    on the owner's word: "${entry.word}"`);
  if (entry.broken) lines.push(`    broken: "${entry.broken}"  seen: ${entry.seen}`);
  lines.push(`    ${envName(entry.environment)} was running ${entry.commit ?? `an unknown commit (${entry.commit_problem})`}`);
  return lines;
}

/** Which switches are on after an entry: what is served, or, when that is not known, what the store holds and that it is only that. */
export const describeOn = (entry) => (entry.on_after
  ? `switches on: ${entry.on_after.join(", ") || "none"}`
  : `switches stored as on: ${entry.stored_on_after.join(", ") || "none"} (which of them it serves could not be read)`);

/** The report the owner is owed after an emergency switch-off, from its log entry alone. */
export function formatAfterReport(entry, { repo }) {
  const named = entry.changes.filter((c) => !c.because).map((c) => c.name);
  const dragged = entry.changes.filter((c) => c.because).map((c) => c.name);
  const back = [...named, ...dragged].sort((a, b) => Number(dragged.includes(a)) - Number(dragged.includes(b)));
  return [
    `AFTER-REPORT: ${repo}, live. The owner is owed this now.`,
    `1. Switched off at ${utc(entry.at)}: ${named.join(", ")}`,
    `2. What was seen: "${entry.broken}" (${entry.seen})`,
    `3. Switched off with it, because it depends on it: ${dragged.length > 0 ? dragged.join(", ") : "nothing"}`,
    `4. Live now: commit ${entry.commit ?? `unknown (${entry.commit_problem})`}; ${describeOn(entry)}`,
    `5. Not touched: the app's data, every other switch, pre-prod, and the release itself (live runs the same commit as before).`,
    `6. To put it back, which needs the owner's word: portfolio-app flags on --env ${PRODUCTION} ${back.map((n) => `--flag ${n}`).join(" ")} --by <name> --word "<the owner's words>"`,
    `7. Next: the fix goes to main, then to pre-prod, then back to the owner.`,
  ];
}

// ------------------------------------------------------------------------------------------
// Writing: one flip, release, rollback or withdrawn note, as one request to the store.

/**
 * Writes one log entry of `kind` and what goes with it: the state after `changes`, the release
 * record and the release notes, in one request. Returns `{ entry, state }`. `declaration` is the
 * running commit's, or null when it could not be read or is not sound. `nextRecord`, given when
 * and by which entry, returns the record after this entry and the notes it withdrew and restored
 * (goLive, withdrawNote). `logged` is what else the entry holds.
 */
export async function writeEntry({ cf, randomBytes, now }, { store, environment, kind, state, notes, record, declaration, changes = [], request, commit, nextRecord = null, logged = {} }) {
  const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const id = entryId(at, randomBytes);
  const after = nextState(state, changes, { at, entry: id });
  const recorded = nextRecord?.({ at, entry: id });
  const entry = {
    version: 1, id, at, environment, kind, changes,
    by: request.by,
    word: request.word ?? null,
    broken: request.broken ?? null,
    seen: request.seen ?? null,
    ...(kind === "emergency-off" && environment === PRODUCTION ? { report_owed: true } : {}),
    commit: commit.sha,
    ...(commit.sha ? {} : { commit_problem: commit.problem }),
    ...logged,
    ...(recorded ? { withdrawn: recorded.withdrawn, restored: recorded.restored } : {}),
    on_after: declaration ? servedOn(declaration, after) : null,
    stored_on_after: storedOn(after),
  };
  const noted = nextNotes(notes, { declaration, state: after, changes, record: recorded?.record ?? record, at, refresh: kind === "release" || kind === "rollback" });
  const pairs = [{ key: entryKey(id), value: entry }];
  if (changes.some((c) => !c.by_release)) pairs.push({ key: STATE_KEY, value: after });
  if (recorded) pairs.push({ key: RELEASES_KEY, value: recorded.record });
  if (noted.changed) pairs.push({ key: NOTES_KEY, value: noted.doc });
  try {
    await writeKeys(cf, store.id, pairs);
  } catch (err) {
    throw permissionError(err, { token: DEPLOY_TOKEN, doing: `write to the switch store "${store.title}"` });
  }
  return { entry, state: after };
}

// ------------------------------------------------------------------------------------------
// Showing.

/** `flags status`: every switch of one environment, as lines. */
export function formatStatus({ repo, environment, store, commit, declaration, declarationFrom, state, now }) {
  const where = envName(environment);
  const flags = declaration.flags;
  const resolved = resolveFlags(flags, state.flags);
  const lines = [
    `${repo}: switches in ${where} (store "${store.title}"${store.bound === 0 ? `; no Worker config binds it as ${FLAGS_BINDING} yet, so nothing reads it` : ""})`,
    `${where} is running ${commit.sha ?? `an unknown commit: ${commit.problem}`}${declarationFrom === "clone" ? `; switches are listed from the ${FLAGS_FILE} in the clone instead` : ""}`,
  ];
  const names = Object.keys(flags).sort();
  if (names.length === 0) lines.push(`  no switch is declared`);
  const width = Math.max(0, ...names.map((n) => n.length));
  for (const name of names) {
    const flag = resolved.get(name);
    const stored = state.flags[name];
    const since = isObject(stored) && typeof stored.since === "string" ? ` since ${utc(stored.since)} (${Math.floor((now - Date.parse(stored.since)) / DAY_MS)} days)` : "";
    const held = flag.cause === "dependency" ? `  STORED ON, HELD OFF: needs ${flag.heldBy.join(", ")}` : flag.cause === "cycle" ? "  HELD OFF: dependency cycle" : "";
    const outside = isObject(stored) && !stored.entry ? "  (no log entry: changed outside the tool)" : "";
    lines.push(`  ${name.padEnd(width)}  ${flag.on ? "ON " : "OFF"}${flag.cause === "dependency" ? "" : since}${held}${outside}`);
    lines.push(`  ${"".padEnd(width)}      ${flags[name].description}`);
  }
  const stray = Object.keys(state.flags).filter((n) => !(n in flags)).sort();
  for (const name of stray) {
    const retired = declaration.retired.find((r) => r.name === name);
    lines.push(`  ${name}  stored ${isStoredOn(state, name) ? "on" : "off"}; ${retired ? `retired (${retired.settled === "on" ? "the feature stayed" : "scratched"})` : `not declared by the commit ${where} runs`}, so nothing reads it`);
  }
  return lines;
}

const age = (iso, now) => Math.floor((now - Date.parse(iso)) / DAY_MS);

/**
 * The switches the owner may want removed, never removed here: on in live for
 * SETTLED_ON_DAYS without having been switched off, or off in both places for UNUSED_OFF_DAYS.
 */
export function removalCandidates({ declaration, live, preprod, now }) {
  const candidates = [];
  const liveOn = resolveFlags(declaration.flags, live.flags);
  const preprodOn = resolveFlags(declaration.flags, preprod.flags);
  for (const name of Object.keys(declaration.flags).sort()) {
    const stored = live.flags[name];
    if (liveOn.get(name).on) {
      const days = typeof stored?.since === "string" ? age(stored.since, now) : null;
      if (days !== null && days >= SETTLED_ON_DAYS) candidates.push({ name, why: `on in live for ${days} days: the switch can go and the feature stay` });
      continue;
    }
    if (preprodOn.get(name).on) continue;
    const offSince = [declaration.flags[name].added && `${declaration.flags[name].added}T00:00:00Z`, live.flags[name]?.since, preprod.flags[name]?.since].filter((v) => typeof v === "string").sort().at(-1);
    const days = offSince ? age(offSince, now) : null;
    if (days !== null && days >= UNUSED_OFF_DAYS) candidates.push({ name, why: `off in both places for ${days} days: finish it or scratch it` });
  }
  return candidates;
}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join("   ")}`.trimEnd());
}

/**
 * `flags report`: what a release of pre-prod's commit would do to live, as plain text for a
 * message. `preprod` and `live` are `{ commit: { sha, problem, deployedAt }, declaration, state }`;
 * `merged` the subjects of the commits between them (null when git could not say); `gate` is
 * `{ ok, reasons }` or null; `sinceRelease` counts live's log since its last release.
 */
export function formatReport({ repo, preprod, live, merged, gate, sinceRelease, host, now }) {
  const lines = [`${repo}: what a release would do. Read ${utc(new Date(now).toISOString())}.`, ""];
  const running = (side) => (side.commit.sha ? `${side.commit.sha.slice(0, 7)}${side.commit.deployedAt ? `   deployed ${utc(side.commit.deployedAt)}` : ""}` : `unknown: ${side.commit.problem}`);
  lines.push(`Pre-prod is running   ${running(preprod)}`);
  if (gate) lines.push(`                      release gate: ${gate.ok ? "passes" : `REFUSES (${gate.reasons.join("; ")}). This commit cannot be released yet.`}`);
  lines.push(`Live is running       ${running(live)}`, "");
  if (!preprod.commit.sha || !live.commit.sha) {
    lines.push(`A release cannot be described until both commits can be read, each with a sound ${FLAGS_FILE}.`);
    return lines;
  }
  const same = preprod.commit.sha === live.commit.sha;
  if (same) lines.push(`Pre-prod and live run the same commit: there is nothing to release.`);
  else {
    lines.push(`A release would move live from ${live.commit.sha.slice(0, 7)} to ${preprod.commit.sha.slice(0, 7)}.${merged ? ` ${merged.length} merged change${merged.length === 1 ? "" : "s"}:` : " (The merged changes could not be listed from the clone.)"}`);
    for (const subject of (merged ?? []).slice(0, 30)) lines.push(`    - ${subject}`);
    if ((merged ?? []).length > 30) lines.push(`    … and ${merged.length - 30} more`);
    lines.push(`  Everything in that list that is not behind a switch below goes live with the release.`);
  }
  lines.push("");

  const next = preprod.declaration;
  const liveKept = retiredOn(live.declaration);
  const arrivesOn = [...retiredOn(next)].filter((name) => !liveKept.has(name));
  const names = [...new Set([...Object.keys(next.flags), ...Object.keys(live.declaration.flags), ...arrivesOn])].sort();
  const inPreprod = resolveFlags(next.flags, preprod.state.flags);
  const liveNow = resolveFlags(live.declaration.flags, live.state.flags);
  const liveAfter = resolveFlags(next.flags, live.state.flags);
  const turnable = [];
  const notYet = [];
  const goesOff = [];
  const goesOn = [];
  if (names.length === 0) lines.push(`Features behind a switch: none.`);
  else {
    const rows = [["Feature", "What a visitor will see", "Pre-prod", "Live now", "After this release", ""]];
    for (const name of names) {
      const flag = next.flags[name] ?? live.declaration.flags[name];
      const here = name in next.flags;
      const there = name in live.declaration.flags;
      const isOn = there ? liveNow.get(name).on : liveKept.has(name);
      const now_ = there ? (isOn ? "ON" : "OFF") : isOn ? "always on" : "-";
      let after = here ? (liveAfter.get(name).on ? "ON" : "OFF") : "-";
      let remark;
      const retired = next.retired.find((r) => r.name === name);
      if (!here) {
        after = retired?.settled === "on" ? "always on" : "gone";
        remark = retired ? (retired.settled === "on" ? "the switch is removed, the feature stays" : "scratched: the feature is removed") : "no longer declared";
      } else if (isOn && after === "OFF") {
        const { cause, heldBy } = liveAfter.get(name);
        remark = `WOULD GO OFF: ${cause === "dependency" ? `it now needs ${heldBy.join(", ")}, off in live` : "its switch is off in live"}`;
        goesOff.push(name);
      } else if (after === "ON") remark = isOn ? "stays on" : "its switch is already on in live's store";
      else remark = there ? "code is already live, switched off" : "code arrives, stays off";
      if (!isOn && (after === "ON" || after === "always on")) {
        remark = `WOULD GO ON: ${remark}`;
        goesOn.push(name);
      }
      rows.push([name, flag?.description ?? `(its switch was removed in ${retired.pr})`, here ? (inPreprod.get(name).on ? "ON" : "OFF") : "-", now_, after, remark]);
      if (here && after === "OFF") {
        if (inPreprod.get(name).on) {
          const needs = dependenciesOf(next.flags, name).filter((d) => !liveAfter.get(d)?.on);
          const together = [name, ...needs];
          const brings = servedOn(next, nextState(live.state, together.map((n) => ({ name: n, to: "on" })), {})).filter((n) => !liveAfter.get(n).on && !together.includes(n));
          const conditions = [...(needs.length > 0 ? [`only together with, or after, ${needs.join(", ")}`] : []), ...(brings.length > 0 ? [`${brings.join(", ")} would come back on with it and must be named too`] : [])];
          turnable.push(`${name}${conditions.length > 0 ? ` (${conditions.join("; ")})` : ""}`);
        } else notYet.push(`${name} (${inPreprod.get(name).cause === "dependency" ? `held off in pre-prod by ${inPreprod.get(name).heldBy.join(", ")}` : "off in pre-prod, so it has not been judged"})`);
      }
    }
    lines.push(`Features behind a switch`, ...table(rows));
  }
  lines.push("");
  if (goesOff.length > 0) lines.push(`WARNING: this release would switch off ${goesOff.join(", ")} in live. Turn on what it needs with the release, or do not release.`);
  if (goesOn.length > 0) {
    lines.push(`WARNING: this release would turn on ${goesOn.join(", ")} in live, with no flip. The owner's word for the release must name ${goesOn.length > 1 ? "them" : "it"}; without that, do not release.`);
    lines.push(`To turn any other feature on in live, name it.`);
  } else lines.push(`The release turns nothing on. To turn a feature on in live, name it.`);
  lines.push(`  Can be turned on after this release:   ${turnable.length > 0 ? turnable.join("; ") : "none"}`);
  lines.push(`  Cannot be turned on yet:               ${notYet.length > 0 ? notYet.join("; ") : "none"}`);
  lines.push(`Since the last release:                  ${sinceRelease === null ? "live's log could not be read" : sinceRelease.emergencies.length === 0 ? "no emergency switch-off" : `${sinceRelease.emergencies.length} emergency switch-off${sinceRelease.emergencies.length === 1 ? "" : "s"} (${sinceRelease.emergencies.map((e) => `${e.changes.map((c) => c.name).join(", ")} on ${e.at.slice(0, 10)}`).join("; ")})`}`);
  const candidates = removalCandidates({ declaration: next, live: live.state, preprod: preprod.state, now });
  lines.push(`Candidates for removal (the owner decides; the tool removes nothing): ${candidates.length === 0 ? "none" : ""}`);
  for (const c of candidates) lines.push(`    - ${c.name}: ${c.why}`);
  const look = names.filter((n) => next.flags[n]?.look_at && inPreprod.get(n)?.on).map((n) => `${n}: ${host ? `https://${host}` : ""}${next.flags[n].look_at}`);
  if (look.length > 0) lines.push(`Look here (pre-prod):`, ...look.map((l) => `    ${l}`));
  return lines;
}

/** What live's log holds since its newest release: `{ emergencies: [entry] }`. */
export function sinceLastRelease(entries) {
  const emergencies = [];
  for (const entry of entries) {
    if (entry.kind === "release") break;
    if (entry.kind === "emergency-off") emergencies.push(entry);
  }
  return { emergencies };
}

export { DEPLOY_TOKEN, NOTES_KEY, envName };
