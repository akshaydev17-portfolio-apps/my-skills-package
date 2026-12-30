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
//     does not come back by itself. And each has a recorded check: pre-prod passed its checks
//     on the commit live is running, with that switch on (flags-checks.mjs).
//   - live, off: the owner's words, or, for something broken, what broke and what showed
//     it. The emergency switches off everything that depends on it in the same write, and
//     prints the report the owner is owed.
//   - A rollback of a broken live release switches off, in the same command, every switch that
//     was not on when the version it returns to was last live, and prints the same report.
//   - A restore from a backup snapshot (restore.mjs) brings back every switch as it was then, with
//     no recorded check asked for. Its plan names each one that goes on or off; live needs the
//     owner's words.
//   - Every flip, release, rollback, restore, recorded or withdrawn note and recorded check writes one log entry that is never changed afterwards.
//   - The tool removes no switch. It lists the candidates; the owner decides.

import { compareVersions, publicReleaseNotes, resolveFlags, retiredOn } from "../../reader/flags-provider.mjs";
import { notRunning, runningVersion } from "./deploys.mjs";
import { PREPROD, PRODUCTION } from "./env.mjs";
import { bindingsOf } from "./configs.mjs";
import { checkWith } from "./flags-checks.mjs";
import { FLAGS_FILE, FLAG_NAME, dependantsOf, dependenciesOf, emptyDeclaration, parseFlagsFile } from "./flags-file.mjs";
import { FLAGS_BINDING, LOG_PREFIX, NOTES_KEY, RELEASES_KEY, STATE_KEY, listKeys, listStores, permissionError, readKey, storeName, writeKeys } from "./flags-store.mjs";
import { beforeLines, firstVersion, liveVersion, noteLines, servedVersions } from "./release-record.mjs";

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

const missingStore = (repo, environment) => `no switch store "${storeName(repo, environment)}" exists — create it with: portfolio-app bootstrap ${environment === PREPROD ? "--env preprod " : ""}--flags-only --repo ${repo}`;

/**
 * The store of `repo` in `environment`: `{ id, title, bound }`. `bound` counts the Worker
 * configs that bind it. Refuses when the store does not exist, and when a config binds
 * FLAGS in that environment to any other store.
 */
export async function findStore(cf, { repo, environment, configs = [] }) {
  const store = await lookupStore(cf, { repo, environment, configs });
  if (!store) throw new Error(missingStore(repo, environment));
  return store;
}

/** As findStore, but null when the store does not exist and no config binds FLAGS in that environment: an app with no switches. */
export async function lookupStore(cf, { repo, environment, configs = [] }) {
  const title = storeName(repo, environment);
  let stores;
  try {
    stores = await listStores(cf);
  } catch (err) {
    throw permissionError(err, { token: DEPLOY_TOKEN, doing: "read the account's key-value stores" });
  }
  const store = stores.find((s) => s.title === title);
  let bound = 0;
  for (const { file, config } of configs) {
    for (const entry of bindingsOf(config, environment).kv_namespaces ?? []) {
      if (entry?.binding !== FLAGS_BINDING) continue;
      if (!store) throw new Error(`${missingStore(repo, environment)}. But ${file} binds ${FLAGS_BINDING} in ${environment}, so its Workers may read a store of another name: if the repo was renamed or --repo is wrong, pass the --repo that store was made for`);
      if (entry.id !== store.id) throw new Error(`${file} binds ${FLAGS_BINDING} in ${environment} to a store that is not "${title}"; the tool will not turn a switch the Workers do not read (check-env says what is wrong)`);
      bound += 1;
    }
  }
  return store ? { ...store, bound } : null;
}

export const emptyState = () => ({ version: 1, flags: {}, updated: null });

/** The state document of the store `docs` (flags-docs.mjs), or the empty one when nothing was ever written. `lenient` is for a command that only shows it. */
export async function readState(docs, { lenient = false } = {}) {
  const value = await docs.read(STATE_KEY, { lenient });
  if (value === null) return emptyState();
  if (!isObject(value) || !isObject(value.flags)) throw new Error(`the store's "${STATE_KEY}" is not a state document; it was changed outside this tool`);
  return { version: 1, flags: value.flags, updated: value.updated ?? null };
}

/**
 * The release-notes document of the store `docs`, or null. It is worked out again from the
 * states and the release record at every write, so two writes of it that did not see each other
 * stop nothing: `docs` says so, and the next write answers it.
 */
export const readNotes = (docs) => docs.read(NOTES_KEY, { lenient: true });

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
 * `to` is "on" (a release too), "off", "rolled-back", "withdraw", "before" (lines from before versions), "restore" or "check".
 */
export function flipRequestProblems({ environment, to, word, broken, seen, reason, checked, run, by }) {
  const undoes = to === "off" || to === "rolled-back";
  const problems = [];
  if (!by) problems.push(`say who is running this: --by <name> (or PORTFOLIO_APP_OPERATOR)`);
  else if (/@/.test(by) || /[\u0000-\u001f]/.test(by) || by.length > 80) problems.push(`--by is a name on one line, not an email address`);
  for (const [flag, value] of [["--word", word], ["--broken", broken], ["--seen", seen], ["--reason", reason], ["--checked", checked], ["--run", run]]) {
    if (value !== undefined && (value.trim() === "" || /[\u0000-\u001f]/.test(value) || value.length > 500)) problems.push(`${flag} must be one line of at most 500 characters`);
  }
  if (to === "check") {
    if (word !== undefined || broken !== undefined || seen !== undefined) problems.push(`a recorded check takes no --word, --broken or --seen: it turns nothing`);
    if (checked === undefined) problems.push(`say which checks passed: --checked "<which checks passed>"`);
    return problems;
  }
  if (!undoes && (broken !== undefined || seen !== undefined)) problems.push(`--broken and --seen are for switching off something broken; nothing is turned on by them`);
  if (undoes && word !== undefined && (broken !== undefined || seen !== undefined)) problems.push(`give the owner's words (--word) or what broke (--broken and --seen), not both`);
  if (undoes && (broken === undefined) !== (seen === undefined)) problems.push(`${to === "off" ? "an emergency switch-off" : "a rollback of something broken"} needs both --broken "<what broke>" and --seen <the address or check output that showed it>`);
  if (to === "withdraw" && reason === undefined) problems.push(`say why the note is withdrawn: --reason "<why>"`);
  if (environment === PRODUCTION) {
    if (to === "restore" && word === undefined) problems.push(`restoring live's store from a snapshot needs the owner's words for it: --word "<what the owner said>"`);
    if (to === "on" && word === undefined) problems.push(`turning a switch on in live needs the owner's words for it: --word "<what the owner said>"`);
    if (to === "before" && word === undefined) problems.push(`a line on live's release-notes page needs the owner's words for it: --word "<what the owner said>"`);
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
 *     serves: a withdrawn one is not in the document at all;
 *   - `before`, once the record holds a first version: that version, and the lines recorded for
 *     what came before it. Until then those lines are in the record and not in this document.
 * A line is placed under a version by `version` and `released`, the day that version was
 * recorded. A release's notes are under its version. A feature's line is under the version of
 * the release recorded as live when the line was written: when its switch was turned on, or
 * when a release brought it on. It moves to the version now live when the one it was under is
 * rolled back past. A line with no version is shown under its own date while there is no
 * `before`, and in the block from before the first version once there is.
 * `declaration` is the flags.json of the commit the environment runs, or null when that could
 * not be read or is not sound: then, of the features, only the lines of switches that are off go.
 * `before` is headed by the first version live recorded. In pre-prod, where a version is a preview
 * label, it is the lowest one the page has a line under, or the one now live: an abandoned label
 * names nothing.
 * `refresh` re-reads each feature line's words from the declaration (a release does that).
 */
export function nextNotes(notes, { environment = PRODUCTION, declaration, state, changes = [], record, at, refresh = false }) {
  const date = at.slice(0, 10);
  const flags = declaration?.flags ?? {};
  const kept = retiredOn(declaration);
  const scratched = new Set((declaration?.retired ?? []).filter((r) => r.settled === "scratched").map((r) => r.name));
  const resolved = resolveFlags(flags, state.flags);
  const changedNames = new Set(changes.filter((c) => !c.by_release).map((c) => c.name));
  const broughtOn = new Set(changes.filter((c) => c.to === "on").map((c) => c.name));
  const keepsLine = (name) => {
    if (changedNames.has(name) || scratched.has(name)) return false;
    if (resolved.has(name)) return resolved.get(name).on;
    return kept.has(name) || isStoredOn(state, name);
  };
  const stored = (isObject(notes) && Array.isArray(notes.entries) ? notes.entries : [])
    .filter((e) => isObject(e) && typeof e.note === "string" && typeof e.date === "string" && (e.kind === "change" || (e.kind === "feature" && typeof e.flag === "string")));

  const served = servedVersions(record);
  const current = liveVersion(record) ?? undefined;
  /** `line` under `version`, or with no version when that one is not served. */
  const under = ({ version: _was, released: _then, ...line }, version) => (served.has(version) ? { ...line, version, released: served.get(version) } : line);
  const lines = stored.filter((e) => e.kind === "feature" && keepsLine(e.flag))
    .map((e) => (refresh && flags[e.flag] ? { ...e, note: flags[e.flag].release_note } : e))
    .map((e) => under(e, broughtOn.has(e.flag) || (e.version !== undefined && !served.has(e.version)) ? current : e.version));
  const listed = new Set(lines.map((e) => e.flag));
  const features = [...resolved].filter(([name, flag]) => flag.on && !listed.has(name))
    .map(([name]) => under({ date: typeof state.flags[name].since === "string" ? state.flags[name].since.slice(0, 10) : date, kind: "feature", flag: name, note: flags[name].release_note }, current));
  // Newest first; lines of one day keep the order they were written in.
  const entries = [...noteLines(record), ...features, ...lines].map((e, i) => [e, i]).sort(([a, i], [b, j]) => b.date.localeCompare(a.date) || i - j).map(([e]) => e);
  const shown = environment === PREPROD ? [...entries.map((e) => e.version), current].filter(Boolean).sort(compareVersions) : [];
  const first = shown[0] ?? firstVersion(record);
  const before = first ? { version: first, notes: beforeLines(record) } : null;
  const changed = !isObject(notes) || JSON.stringify([entries, before]) !== JSON.stringify([stored, notes.before ?? null]);
  return { doc: { version: 1, updated: changed ? at : notes.updated ?? at, entries, ...(before ? { before } : {}) }, changed };
}

/** What a release-notes page serves from `notes`: `{ entries: [{ version, date, note }], before, updated }`, with no switch named. */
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
export const describeChange = (c) => `${c.name}: ${c.from} → ${c.to}${c.because ? ` (it depends on ${c.because})` : c.by_release ? " (by the code that went live)" : c.not_on_then ? " (it was not on when that version was last live)" : ""}`;

/** One log entry as lines a person reads. */
export function formatEntry(entry) {
  if (entry.unreadable) return [`${entry.id}  (this entry could not be read)`];
  const lines = [`${entry.id}  ${entry.kind}  by ${entry.by}`];
  const as = entry.release_version ? ` (${entry.release_version})` : "";
  if (entry.kind === "release") lines.push(`    released ${entry.released}${as}`);
  if (entry.kind === "rollback") lines.push(`    rolled back to ${entry.released}${as}${entry.rolled_back_from ? ` from ${entry.rolled_back_from}` : ""}`);
  if (entry.kind === "restore") lines.push(`    restored from the snapshot ${entry.snapshot}: ${entry.restored_keys} key(s) written`);
  if (entry.kind === "check") {
    lines.push(`    checked ${entry.commit}: "${entry.checked}"${entry.run ? ` (${entry.run})` : ""}`);
    lines.push(`    switches on in pre-prod then: ${(entry.on_after ?? []).join(", ") || "none"}`);
  }
  for (const change of entry.changes ?? []) lines.push(`    ${describeChange(change)}`);
  for (const check of entry.checks ?? []) lines.push(`    ${check.flag}: relied on the pre-prod check ${check.entry}`);
  for (const note of entry.notes ?? []) lines.push(`    note: ${note}`);
  for (const note of entry.before ?? []) lines.push(`    from before the first version: ${note}`);
  for (const note of entry.withdrawn ?? []) lines.push(`    withdrawn note: ${note}`);
  for (const note of entry.restored ?? []) lines.push(`    note served again: ${note}`);
  for (const id of entry.lost ?? []) lines.push(`    went on without what ${id} wrote`);
  for (const id of entry.unsure ?? []) lines.push(`    went on not knowing whether what ${id} wrote is in the store`);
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

/** The report the owner is owed after an emergency switch-off or a rollback of a broken release, from its log entry alone. */
export function formatAfterReport(entry, { repo }) {
  if (entry.kind === "rollback") return formatRollbackReport(entry, { repo });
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

/**
 * The report the owner is owed after a broken live release was rolled back, from its entry
 * alone. An entry the store did not take, or that has no store, is not in any log: `unsaved`
 * says why. `switches_unread` is why the store could not be read, and `finish_with` the command
 * that then switches off what is left; `already_back` marks a run that found the Workers back.
 */
function formatRollbackReport(entry, { repo }) {
  const off = entry.changes.filter((c) => c.to === "off" && !c.by_release).map((c) => c.name);
  const sha = entry.released;
  const lines = [
    `AFTER-REPORT: ${repo}, live. The owner is owed this now.`,
    `1. ${entry.already_back ? `Finished at ${utc(entry.at)}: an earlier run had already rolled live back to ${sha}.` : `Rolled back at ${utc(entry.at)}: live went from ${entry.rolled_back_from ?? "the release that broke"} back to ${sha}.`}${(entry.withdrawn ?? []).length > 0 ? ` Release notes no longer served: ${entry.withdrawn.join(" | ")}` : ""}`,
    `2. What was seen: "${entry.broken}" (${entry.seen})`,
    entry.switches_unread ? `3. Switched off with it: nothing yet. Which switches are on is unknown, because the switch store could not be read: ${entry.switches_unread}. Once it can be read, run: ${entry.finish_with}`
      : `3. Switched off with it, because it was not on when ${sha.slice(0, 7)} was last live: ${off.length > 0 ? off.join(", ") : "nothing"}${entry.switches_note ? ` (${entry.switches_note})` : ""}`,
    `4. Live now: commit ${entry.commit ?? `unknown (${entry.commit_problem})`}; ${entry.no_store ? "the app has no switch store, so no switch is on" : entry.switches_unread ? "which switches are on is unknown" : describeOn(entry)}`,
    `5. Not touched: the app's data (a database change the release made stays), every other switch, pre-prod.`,
    `6. To put it back, which needs the owner's word: a new release (release.yml) of a commit that fixes it${off.length > 0 ? `; then each switch by name: portfolio-app flags on --env ${PRODUCTION} ${off.map((n) => `--flag ${n}`).join(" ")} --by <name> --word "<the owner's words>"` : ""}`,
    `7. Next: the fix goes to main, then to pre-prod, then back to the owner.`,
  ];
  if (entry.unsaved) lines.push(`(${entry.unsaved})`);
  return lines;
}

/**
 * Which switches live's log says were stored as on when `sha` was last live:
 * `{ on: [<name>], entry }`, from the newest log entry written while live ran `sha`; `entry` is
 * null, and `on` empty, when the newest `limit` entries hold none. Every write to the store adds
 * an entry that names the commit live ran then and what was stored as on after it, so the
 * newest one for `sha` is the state at the end of its time live. A newer entry whose commit is
 * not known may be from that time too. Nothing is turned on while the commit is unknown, so such
 * an entry can only take switches away: `on` holds what is on in it as well. Throws when an entry on the
 * way there cannot be read: it may be that newest one.
 */
export async function lastLiveState(cf, storeId, sha, { limit = 200 } = {}) {
  const keys = (await listKeys(cf, storeId, LOG_PREFIX)).sort().slice(-limit).reverse();
  const unplaced = [];
  for (const key of keys) {
    const entry = await readKey(cf, storeId, key);
    if (!isObject(entry) || entry.commit === undefined || !Array.isArray(entry.stored_on_after)) throw new Error(`the store's "${key}" could not be read as a log entry, and it may be the one that says which switches were on when ${sha.slice(0, 7)} was last live`);
    if (entry.commit === null) unplaced.push(entry.stored_on_after);
    if (entry.commit === sha) return { on: entry.stored_on_after.filter((name) => unplaced.every((on) => on.includes(name))), entry: entry.id ?? key.slice(LOG_PREFIX.length), read: keys.length };
  }
  return { on: [], entry: null, read: keys.length };
}

/**
 * What a rollback of a broken release to `sha` switches off: every switch stored as on now
 * that was not stored as on when `sha` was last live. It turns nothing on. `shown` names the
 * switches known to be served before the rollback.
 */
export function rollbackSwitchOffs(state, then, shown = new Set()) {
  const keep = new Set(then.on);
  const on = storedOn(state);
  return {
    changes: on.filter((name) => !keep.has(name)).map((name) => ({ name, from: shown.has(name) ? "on" : "stored on", to: "off", not_on_then: true })),
    kept: on.filter((name) => keep.has(name)),
  };
}

// ------------------------------------------------------------------------------------------
// Writing: one flip, release, rollback, withdrawn note or recorded check, as one request to the store.

/**
 * Writes one log entry of `kind` and what goes with it: the state after `changes`, the release
 * record and the release notes, in one request. Each document goes to its key and, as a copy
 * written once, under `versions/` (flags-docs.mjs): `docs` is the store, and every document
 * written must have been read through it by this command (`state`, `notes` and `record` are
 * those reads). Returns `{ entry, state, notes, wrote }`, `wrote` the keys of the documents,
 * which `docs.confirm` then waits for. `declaration` is the
 * running commit's, or null when it could not be read or is not sound. `nextRecord`, given when
 * and by which entry, returns the record after this entry and the notes it withdrew and restored
 * (goLive, withdrawNote, addBefore). `logged` is what else the entry holds. `owed` marks a rollback whose
 * report the owner is owed. `also`, given the finished entry, returns further `{ key, value }`
 * pairs for the same request. `withNotes: false` leaves the release notes unread and unwritten
 * (a recorded check changes nothing a page serves). A document the store does not show whole,
 * or that was read past a `--lost` entry or a gap in its copies, is written along whether or not it changes. The kind
 * `rewrite` is an entry that does that alone.
 */
export async function writeEntry({ cf, docs, randomBytes, now }, { store, environment, kind, state, notes, record, declaration, changes = [], request, commit, nextRecord = null, logged = {}, owed = false, also = null, withNotes = true }) {
  const entry = draftEntry({ randomBytes, now }, { environment, kind, state, declaration, changes, request, commit, logged, owed });
  const { id, at } = entry;
  const after = nextState(state, changes, { at, entry: id });
  const recorded = nextRecord?.({ at, entry: id });
  if (recorded) Object.assign(entry, { withdrawn: recorded.withdrawn, restored: recorded.restored });
  const written = [];
  if (changes.some((c) => !c.by_release)) written.push({ key: STATE_KEY, value: after });
  if (recorded) written.push({ key: RELEASES_KEY, value: recorded.record });
  let noted = null;
  if (withNotes) {
    noted = nextNotes(notes, { environment, declaration, state: after, changes, record: recorded?.record ?? record, at, refresh: kind === "release" || kind === "rollback" });
    if (noted.changed) written.push({ key: NOTES_KEY, value: noted.doc });
  }
  if (also) written.push(...also(entry));
  written.push(...docs.owed().filter((doc) => !written.some((w) => w.key === doc.key)));
  const wrote = written.map((w) => w.key);
  const past = [...new Set(wrote.flatMap((key) => docs.pastOf(key)))];
  const unsure = [...new Set(wrote.flatMap((key) => docs.unsureOf(key)))];
  Object.assign(entry, { wrote }, past.length > 0 ? { lost: past } : {}, unsure.length > 0 ? { unsure } : {});
  try {
    await writeKeys(cf, store.id, [{ key: entryKey(id), value: entry }, ...written.flatMap((w) => docs.pairs(w.key, w.value, id))]);
  } catch (err) {
    throw permissionError(err, { token: DEPLOY_TOKEN, doing: `write to the switch store "${store.title}"` });
  }
  return { entry, state: after, notes: noted?.doc ?? null, wrote };
}

/** A log entry as writeEntry would write it, not written: what a command prints when the store cannot take it. */
export function draftEntry({ randomBytes, now }, { environment, kind, state, declaration, changes = [], request, commit, logged = {}, owed = false }) {
  const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const id = entryId(at, randomBytes);
  const after = nextState(state, changes, { at, entry: id });
  return {
    version: 1, id, at, environment, kind, changes,
    by: request.by,
    word: request.word ?? null,
    broken: request.broken ?? null,
    seen: request.seen ?? null,
    ...((kind === "emergency-off" || owed) && environment === PRODUCTION ? { report_owed: true } : {}),
    commit: commit.sha,
    ...(commit.sha ? {} : { commit_problem: commit.problem }),
    ...logged,
    on_after: declaration ? servedOn(declaration, after) : null,
    stored_on_after: storedOn(after),
  };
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

/** How `git log` is asked for the merged changes, and how its answer is read: `[{ subject, body }]`, newest first. */
export const MERGED_FORMAT = "%x1e%s%x1f%b";
export const parseMerged = (stdout) => stdout.split("\x1e").slice(1).map((record) => {
  const [subject = "", body = ""] = record.split("\x1f");
  return { subject: subject.trim(), body };
}).filter((c) => c.subject !== "");

/**
 * What one commit message says the change is behind: `{ stated, names, none, unread }`. A line
 * `Flag: <name>` names one switch; `Flag: none (<why>)` says it is behind none. `unread` holds
 * what any other line starting with `Flag:` says.
 */
export function flagLines(message) {
  const found = { stated: false, names: [], none: false, unread: [] };
  for (const [, value] of message.matchAll(/^Flag:(.*)$/gm)) {
    found.stated = true;
    const name = value.slice(1);
    if (/^ none \(.+\)$/.test(value)) found.none = true;
    else if (value.startsWith(" ") && name !== "none" && FLAG_NAME.test(name)) {
      if (!found.names.includes(name)) found.names.push(name);
    } else found.unread.push(value.trim());
  }
  return found;
}

/** The messages in a commit body: each `* ` entry of the list GitHub writes for a squash of several commits, else the body itself. */
const messagesOf = (body) => (/^\s*\* /.test(body) ? body.trimStart().split(/^(?=\* )/m) : [body]);

/**
 * The merged changes of a release, split: `{ behind: [line], notBehind: [line], unstated }`.
 * A change is behind a switch only when every commit message in it says so, every line of
 * them names a switch, and the commit to be released declares each one. Anything else is
 * counted as not behind a switch, which is the side that goes live with the release: a missing
 * or wrong line can overstate what a release shows, never understate it.
 */
export function splitMerged(merged, { declared, onAfter }) {
  const behind = [];
  const notBehind = [];
  let unstated = 0;
  for (const { subject, body } of merged) {
    const said = messagesOf(body).map(flagLines);
    const names = [...new Set(said.flatMap((m) => m.names))];
    const unread = said.flatMap((m) => m.unread);
    const undeclared = names.filter((n) => !(n in declared));
    if (said.every((m) => !m.stated)) {
      unstated += 1;
      notBehind.push(`${subject}   (no "Flag:" line)`);
    } else if (unread.length > 0) notBehind.push(`${subject}   (its "Flag:" line could not be read: ${unread.join("; ")})`);
    else if (undeclared.length > 0) notBehind.push(`${subject}   (says "Flag: ${undeclared.join(", ")}", which the commit to be released does not declare)`);
    else if (said.some((m) => m.none)) notBehind.push(`${subject}${names.length > 0 ? `   (one part is behind ${names.join(", ")}, another says "Flag: none")` : ""}`);
    else if (said.some((m) => !m.stated)) notBehind.push(`${subject}   (one part is behind ${names.join(", ")}, another has no "Flag:" line)`);
    else {
      const showing = names.filter((n) => onAfter(n));
      behind.push(`${subject}   [${names.join(", ")}]${showing.length > 0 ? `   ${showing.join(", ")} ${showing.length > 1 ? "are" : "is"} ON in live after this release, so this shows with it` : ""}`);
    }
  }
  return { behind, notBehind, unstated };
}

/**
 * `flags report`: what a release of pre-prod's commit would do to live, as plain text for a
 * message. `preprod` and `live` are `{ commit: { sha, problem, deployedAt }, declaration, state }`;
 * `merged` the commits between them as `[{ subject, body }]` (null when git could not say);
 * `gate` is `{ ok, as, unrecorded, reasons }` or null: `as` is the version it passes under or null,
 * `unrecorded` whether pre-prod's record holds versions but none for its commit;
 * `sinceRelease` counts live's log since its last release;
 * `checks` the checks recorded for pre-prod's commit (null when they could not be read).
 */
export function formatReport({ repo, preprod, live, merged, gate, sinceRelease, host, now, checks = null }) {
  const lines = [`${repo}: what a release would do. Read ${utc(new Date(now).toISOString())}.`, ""];
  const running = (side) => (side.commit.sha ? `${side.commit.sha.slice(0, 7)}${side.commit.deployedAt ? `   deployed ${utc(side.commit.deployedAt)}` : ""}` : `unknown: ${side.commit.problem}`);
  lines.push(`Pre-prod is running   ${running(preprod)}`);
  if (gate) {
    const passes = gate.unrecorded
      ? `passes only without a version. This commit is not recorded under a version on pre-prod yet, and a release under a version will be refused until it is recorded there: portfolio-app flags release --env preprod --sha ${preprod.commit.sha} --version vX.Y.Z --by <name> --note "<one line>"`
      : `passes${gate.as ? ` as ${gate.as}` : ""}`;
    lines.push(`                      release gate: ${gate.ok ? passes : `REFUSES (${gate.reasons.join("; ")}). This commit cannot be released yet.`}`);
  }
  lines.push(`Live is running       ${running(live)}`, "");
  if (!preprod.commit.sha || !live.commit.sha) {
    lines.push(`A release cannot be described until both commits can be read, each with a sound ${FLAGS_FILE}.`);
    return lines;
  }
  const next = preprod.declaration;
  const liveKept = retiredOn(live.declaration);
  const arrivesOn = [...retiredOn(next)].filter((name) => !liveKept.has(name));
  const names = [...new Set([...Object.keys(next.flags), ...Object.keys(live.declaration.flags), ...arrivesOn])].sort();
  const inPreprod = resolveFlags(next.flags, preprod.state.flags);
  const liveNow = resolveFlags(live.declaration.flags, live.state.flags);
  const liveAfter = resolveFlags(next.flags, live.state.flags);

  const same = preprod.commit.sha === live.commit.sha;
  if (same) lines.push(`Pre-prod and live run the same commit: there is nothing to release.`);
  else {
    lines.push(`A release would move live from ${live.commit.sha.slice(0, 7)} to ${preprod.commit.sha.slice(0, 7)}.${merged ? ` ${merged.length} merged change${merged.length === 1 ? "" : "s"}:` : " (The merged changes could not be listed from the clone.)"}`);
    if (merged) {
      const split = splitMerged(merged, { declared: next.flags, onAfter: (name) => liveAfter.get(name)?.on === true });
      const list = (title, items) => {
        lines.push(`  ${title}: ${items.length === 0 ? "none" : items.length}`);
        for (const item of items.slice(0, 30)) lines.push(`    - ${item}`);
        if (items.length > 30) lines.push(`    … and ${items.length - 30} more`);
      };
      list("not behind a switch (goes live with the release)", split.notBehind);
      list("behind a switch (shows only where its switch is on)", split.behind);
      if (split.unstated > 0) lines.push(`  A change counts as behind a switch only when its commit message says so, on a line "Flag: <name>". One with no such line is counted as not behind a switch.`);
    }
  }
  lines.push("");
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
          const unchecked = checks === null ? ["whether a check is recorded for it at this commit could not be read"]
            : checkWith(checks, name) ? [] : [`no check is recorded with it on at this commit: flags record-check first`];
          const conditions = [...(needs.length > 0 ? [`only together with, or after, ${needs.join(", ")}`] : []), ...(brings.length > 0 ? [`${brings.join(", ")} would come back on with it and must be named too`] : []), ...unchecked];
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
    // A feature that goes on with the release is turned on in live all the same: it needs its recorded check too.
    const unchecked = goesOn.filter((name) => name in next.flags && !(checks && checkWith(checks, name)));
    if (unchecked.length > 0) lines.push(`  ${checks === null ? `Whether a check is recorded on pre-prod at this commit could not be read for ${unchecked.join(", ")}` : `No check is recorded on pre-prod at this commit with ${unchecked.join(", ")} on`}: record one before the release (flags record-check), or switch ${unchecked.length > 1 ? "them" : "it"} off in live first.`);
    lines.push(`To turn any other feature on in live, name it.`);
  } else lines.push(`The release turns nothing on. To turn a feature on in live, name it.`);
  lines.push(`  Can be turned on after this release:   ${turnable.length > 0 ? turnable.join("; ") : "none"}`);
  lines.push(`  Cannot be turned on yet:               ${notYet.length > 0 ? notYet.join("; ") : "none"}`);
  const emergencies = sinceRelease?.emergencies ?? [];
  const rollbacks = sinceRelease?.rollbacks ?? [];
  lines.push(`Since the last release:                  ${sinceRelease === null ? "live's log could not be read" : [
    emergencies.length === 0 ? "no emergency switch-off" : `${emergencies.length} emergency switch-off${emergencies.length === 1 ? "" : "s"} (${emergencies.map((e) => `${e.changes.map((c) => c.name).join(", ")} on ${e.at.slice(0, 10)}`).join("; ")})`,
    rollbacks.length === 0 ? "no rollback" : `${rollbacks.length} rollback${rollbacks.length === 1 ? "" : "s"} (${rollbacks.map((e) => `to ${String(e.released).slice(0, 7)} on ${e.at.slice(0, 10)}`).join("; ")})`,
  ].join(", ")}`);
  const candidates = removalCandidates({ declaration: next, live: live.state, preprod: preprod.state, now });
  lines.push(`Candidates for removal (the owner decides; the tool removes nothing): ${candidates.length === 0 ? "none" : ""}`);
  for (const c of candidates) lines.push(`    - ${c.name}: ${c.why}`);
  const look = names.filter((n) => next.flags[n]?.look_at && inPreprod.get(n)?.on).map((n) => `${n}: ${host ? `https://${host}` : ""}${next.flags[n].look_at}`);
  if (look.length > 0) lines.push(`Look here (pre-prod):`, ...look.map((l) => `    ${l}`));
  return lines;
}

/** What live's log holds since its newest release: `{ emergencies: [entry], rollbacks: [entry] }`. */
export function sinceLastRelease(entries) {
  const emergencies = [];
  const rollbacks = [];
  for (const entry of entries) {
    if (entry.kind === "release") break;
    if (entry.kind === "emergency-off") emergencies.push(entry);
    if (entry.kind === "rollback") rollbacks.push(entry);
  }
  return { emergencies, rollbacks };
}

export { DEPLOY_TOKEN, NOTES_KEY, envName };
