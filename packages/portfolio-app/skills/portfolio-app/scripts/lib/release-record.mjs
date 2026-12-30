// The release record of one environment: every release in the order it was first recorded,
// its version, the plain notes approved with each, and which release is live. The public
// release-notes document takes its plain notes from here. The record is not public: the only
// thing the app's reader gives out from it is one version number (liveVersion). A note that is
// no longer served stays, marked withdrawn with when and why.
//
//   { version: 1, live: "<commit>",
//     releases: [{ sha, at, version, version_at, notes: [{ note, at, withdrawn, versioned }] }],
//     before: [{ note, at, withdrawn }] }
//   withdrawn: null, or { at, why, entry, with: "rollback" | "note" }
//
// The first `version` is the document's format. A release's `version` is its own, "v1.0.0", with
// `version_at`, when it was recorded under it. In live that happens once. In pre-prod a version
// is a preview label: `version_at` is its newest recording, and a release whose label went to
// another commit has neither, like one recorded before the app had versions. `versioned` marks a
// note that was recorded while its release had a version.
// `before` holds the lines that belong to no release and no date: what changed before the first
// version. It is absent until one is recorded.
//
// "Earlier" and "later" are this list's order, never git's.

import { compareVersions, isVersion } from "../../reader/flags-provider.mjs";
import { RELEASES_KEY } from "./flags-store.mjs";

export const emptyRecord = () => ({ version: 1, live: null, releases: [] });

/** The release record of the store `docs` (flags-docs.mjs), or the empty one when nothing was ever recorded. `lenient` is for a command that does not decide from it. */
export async function readRecord(docs, { lenient = false } = {}) {
  const record = (await docs.read(RELEASES_KEY, { lenient })) ?? emptyRecord();
  if (!Array.isArray(record.releases) || (record.before !== undefined && !Array.isArray(record.before))) throw new Error(`the store's "${RELEASES_KEY}" is not a release record; it was changed outside this tool`);
  return record;
}

const positionOf = (record, sha) => record.releases.findIndex((r) => r.sha === sha);
const versionsOf = (record) => record.releases.map((r) => r.version).filter(isVersion).sort(compareVersions);

/** The version `sha` was recorded with, or null. */
export const versionOf = (record, sha) => record.releases.find((r) => r.sha === sha)?.version ?? null;
/** The commit recorded with `version`, or null. */
export const holderOf = (record, version) => record.releases.find((r) => r.version === version)?.sha ?? null;
/** The highest version the record holds, live or rolled back, or null. */
export const lastVersion = (record) => versionsOf(record).at(-1) ?? null;
/** The lowest version the record holds, or null while it has none. In live that is the first one it recorded, and the lines from before versions are headed with it; nextNotes has the rule for pre-prod. */
export const firstVersion = (record) => versionsOf(record)[0] ?? null;

/** Why `sha` cannot be recorded as live by a release, or by a rollback, or null when it can. */
export function recordProblem(record, { sha, rollback, where }) {
  const position = positionOf(record, sha);
  const live = positionOf(record, record.live);
  if (rollback && position === -1) return `the release record of ${where} has never seen ${sha}, so which notes were recorded after it is not known. Withdraw the notes of the release that was rolled back one by one: flags withdraw-note`;
  if (rollback && position > live) return `${sha} is a later release than ${record.live}, the one recorded as live in ${where}: record it with flags release`;
  if (!rollback && position !== -1 && position < live) return `${sha} is an earlier release than ${record.live}, the one recorded as live in ${where}: record a rollback with flags rolled-back`;
  return null;
}

/**
 * Why live's record could not hold `sha` as `version`, or null when it does or could. Live's
 * record is the only authority on versions: a release keeps the version it was recorded with,
 * and a new one is higher than every version live recorded, the rolled-back ones included.
 */
export function versionProblem(live, { sha, version }) {
  const own = versionOf(live, sha);
  if (own) return own === version ? null : `${sha} is recorded in live as ${own}, and a release keeps the version it was recorded with`;
  const last = lastVersion(live);
  return last && compareVersions(version, last) <= 0 ? `${version} is not higher than ${last}, the last version recorded in live: a version is given once, and its tag cannot be moved` : null;
}

/**
 * `release` without its version. The notes recorded while it had one are withdrawn for good,
 * those a rollback had withdrawn included; its notes from before versions stay. Each note that
 * was served until now is added to `withdrawn`.
 */
function withoutVersion({ version: _version, version_at: _at, ...release }, { withdrawn, ...how }) {
  return { ...release, notes: release.notes.map((n) => {
    if (!n.versioned || n.withdrawn?.with === "note") return n;
    if (!n.withdrawn) withdrawn.push(n.note);
    return { ...n, withdrawn: { ...how, with: "note" } };
  }) };
}

/**
 * The record once `sha` is live: `{ record, withdrawn, restored }`, the last two the notes that
 * stop and start being served. The notes of every later release are withdrawn. `sha`'s own notes
 * are served again if a rollback had withdrawn them, and `notes` are added to them. `version` is
 * the one it is recorded under now, from this moment on: it takes the place of the one `sha` had
 * and is taken from any other release that held it. Without it `sha` keeps what it has.
 */
export function goLive(record, { sha, notes = [], version, why, at, entry }) {
  const withdrawn = [];
  const restored = [];
  const held = record.releases.map((r) => (version && r.version === version && r.sha !== sha ? withoutVersion(r, { withdrawn, at, why: `${version} moved to ${sha}`, entry }) : r));
  const releases = positionOf(record, sha) === -1 ? [...held, { sha, at, notes: [] }] : held;
  const position = releases.findIndex((r) => r.sha === sha);
  const next = releases.map((release, i) => {
    if (i < position) return release;
    if (i > position) {
      return { ...release, notes: release.notes.map((n) => {
        if (n.withdrawn) return n;
        withdrawn.push(n.note);
        return { ...n, withdrawn: { at, why, entry, with: "rollback" } };
      }) };
    }
    const own = release.notes.map((n) => {
      if (n.withdrawn?.with !== "rollback") return n;
      restored.push(n.note);
      return { ...n, withdrawn: null };
    });
    const fresh = notes.filter((note) => !own.some((n) => n.note === note && !n.withdrawn));
    const { notes: _held, ...rest } = release;
    return { ...rest, ...(version ? { version, version_at: at } : {}), notes: [...fresh.map((note) => ({ note, at, withdrawn: null, ...(version || release.version ? { versioned: true } : {}) })), ...own] };
  });
  return { record: { version: 1, live: sha, releases: next, ...(record.before ? { before: record.before } : {}) }, withdrawn, restored };
}

const isWithdrawable = (n, note) => n.note === note && n.withdrawn?.with !== "note";

/** Whether the record holds `note`, under a release or among the lines from before versions, and it was not withdrawn by itself already. */
export const holdsNote = (record, note) => [...record.releases.flatMap((r) => r.notes), ...(record.before ?? [])].some((n) => isWithdrawable(n, note));

/** Whether the record holds `note` as withdrawn by itself, and nowhere as one that still can be. */
export const withdrewNote = (record, note) => !holdsNote(record, note) && [...record.releases.flatMap((r) => r.notes), ...(record.before ?? [])].some((n) => n.note === note);

/** The record without `note` among what is served: `{ record, withdrawn, restored }`. Recording its release again does not bring it back. */
export function withdrawNote(record, { note, why, at, entry }) {
  const without = (notes) => notes.map((n) => (isWithdrawable(n, note) ? { ...n, withdrawn: { at, why, entry, with: "note" } } : n));
  const releases = record.releases.map((release) => ({ ...release, notes: without(release.notes) }));
  return { record: { ...record, releases, ...(record.before ? { before: without(record.before) } : {}) }, withdrawn: [note], restored: [] };
}

/** The lines from before versions that are served, in the order they were recorded. */
export const beforeLines = (record) => (record.before ?? []).filter((n) => !n.withdrawn).map((n) => n.note);

/** The record with `notes` added after the lines from before versions it already serves: `{ record, withdrawn, restored }`. */
export function addBefore(record, { notes, at }) {
  const served = beforeLines(record);
  const fresh = [...new Set(notes)].filter((note) => !served.includes(note));
  return { record: { ...record, before: [...(record.before ?? []), ...fresh.map((note) => ({ note, at, withdrawn: null }))] }, withdrawn: [], restored: [] };
}

const day = (iso) => iso.slice(0, 10);

/**
 * The versions a line may be placed under: a Map of version to the day of its `version_at`
 * (see the top of this file), for the release recorded as live and those before it. A release that was rolled
 * back past is not among them.
 */
export function servedVersions(record) {
  const live = positionOf(record, record.live);
  return new Map(record.releases.slice(0, live + 1).filter((r) => isVersion(r.version)).map((r) => [r.version, day(r.version_at ?? r.at)]));
}

/** The version of the release recorded as live, or null. */
export const liveVersion = (record) => (record.live ? versionOf(record, record.live) : null);

/**
 * The plain-change lines of the public document, newest release first. A line of a release that
 * has a version carries it, with `released`, the day the version was recorded; `date` is always
 * the day the line itself was recorded.
 */
export const noteLines = (record) => [...record.releases].reverse().flatMap((release) => release.notes
  .filter((n) => !n.withdrawn).map((n) => ({ date: day(n.at), kind: "change", note: n.note, commit: release.sha,
    ...(isVersion(release.version) ? { version: release.version, released: day(release.version_at ?? release.at) } : {}) })));
