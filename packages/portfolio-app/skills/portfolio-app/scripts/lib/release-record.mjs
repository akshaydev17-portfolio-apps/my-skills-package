// The release record of one environment: every release in the order it was first recorded,
// its version, the plain notes approved with each, and which release is live. The public
// release-notes document takes its plain notes from here. The record is not public, and nothing
// leaves it: a note that is no longer served stays, marked withdrawn with when and why.
//
//   { version: 1, live: "<commit>",
//     releases: [{ sha, at, version, version_at, notes: [{ note, at, withdrawn }] }],
//     before: [{ note, at, withdrawn }] }
//   withdrawn: null, or { at, why, entry, with: "rollback" | "note" }
//
// The first `version` is the document's format. A release's `version` is its own, "v1.0.0", with
// `version_at`, when this environment first recorded it; a release recorded before the app had
// versions has neither, and so has a pre-prod release whose version moved to a newer commit.
// `before` holds the lines that belong to no release and no date: what changed before the first
// version. It is absent until one is recorded.
//
// "Earlier" and "later" are this list's order, never git's.

import { compareVersions, isVersion } from "../../reader/flags-provider.mjs";
import { RELEASES_KEY, readKey } from "./flags-store.mjs";

export const emptyRecord = () => ({ version: 1, live: null, releases: [] });

export async function readRecord(cf, storeId) {
  const value = await readKey(cf, storeId, RELEASES_KEY);
  if (value === null) return emptyRecord();
  if (!Array.isArray(value.releases) || (value.before !== undefined && !Array.isArray(value.before))) throw new Error(`the store's "${RELEASES_KEY}" is not a release record; it was changed outside this tool`);
  return value;
}

const positionOf = (record, sha) => record.releases.findIndex((r) => r.sha === sha);
const versionsOf = (record) => record.releases.map((r) => r.version).filter(isVersion).sort(compareVersions);

/** The version `sha` was recorded with, or null. */
export const versionOf = (record, sha) => record.releases.find((r) => r.sha === sha)?.version ?? null;
/** The commit recorded with `version`, or null. */
export const holderOf = (record, version) => record.releases.find((r) => r.version === version)?.sha ?? null;
/** The highest version the record holds, live or rolled back, or null. */
export const lastVersion = (record) => versionsOf(record).at(-1) ?? null;
/** The first version this environment ever recorded, or null while it has none. The lines from before versions are headed with it. */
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
 * Why a release of `sha` cannot be recorded under `version` (undefined when none was given), or
 * null when it can:
 *   - a release keeps the version it was first recorded with;
 *   - a new version is higher than every version the record holds, the rolled-back ones included;
 *   - once the record holds a version, every release recorded has one.
 * The one exception to the second is a preview that moves: see movesFrom.
 */
export function versionProblem(record, { sha, version, where }) {
  const own = versionOf(record, sha);
  const last = lastVersion(record);
  if (version === undefined) {
    if (!own && last) return `${where} has recorded its releases by version since ${firstVersion(record)}, so a release needs one: --version vX.Y.Z, higher than ${last}`;
    return null;
  }
  if (own) return own === version ? null : `${sha} is recorded in ${where} as ${own}, and a release keeps the version it was recorded with`;
  if (last && compareVersions(version, last) <= 0) return `${version} is not higher than ${last}, the last version recorded in ${where}: a version is given once, and its tag cannot be moved`;
  return null;
}

/**
 * The commit pre-prod's newest version would move from if `sha` were recorded under it, or null
 * when that is not what recording it does. Pre-prod's page is a preview: until live records the
 * version, a newer commit may take it over. Whether live has is for the caller to ask.
 */
export function movesFrom(record, { sha, version }) {
  if (version === undefined || version !== lastVersion(record) || versionOf(record, sha)) return null;
  const from = holderOf(record, version);
  const position = positionOf(record, sha);
  return position === -1 || position > positionOf(record, from) ? from : null;
}

/**
 * `release` without its version. The notes recorded under it are withdrawn for good, those a
 * rollback had withdrawn included; notes from before it had the version stay. Each note that was
 * served until now is added to `withdrawn`.
 */
function withoutVersion({ version: _version, version_at: since, ...release }, { withdrawn, ...how }) {
  return { ...release, notes: release.notes.map((n) => {
    if (n.at < since || n.withdrawn?.with === "note") return n;
    if (!n.withdrawn) withdrawn.push(n.note);
    return { ...n, withdrawn: { ...how, with: "note" } };
  }) };
}

/**
 * The record once `sha` is live: `{ record, withdrawn, restored }`, the last two the notes that
 * stop and start being served. The notes of every later release are withdrawn. `sha`'s own notes
 * are served again if a rollback had withdrawn them, and `notes` are added to them. `version` is
 * given to a release that has none yet (versionProblem and movesFrom say when it may be), and
 * taken from the release that held it.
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
    return { ...rest, ...(version && !release.version ? { version, version_at: at } : {}), notes: [...fresh.map((note) => ({ note, at, withdrawn: null })), ...own] };
  });
  return { record: { version: 1, live: sha, releases: next, ...(record.before ? { before: record.before } : {}) }, withdrawn, restored };
}

const isWithdrawable = (n, note) => n.note === note && n.withdrawn?.with !== "note";

/** Whether the record holds `note`, under a release or among the lines from before versions, and it was not withdrawn by itself already. */
export const holdsNote = (record, note) => [...record.releases.flatMap((r) => r.notes), ...(record.before ?? [])].some((n) => isWithdrawable(n, note));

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
 * The versions a line may be placed under: a Map of version to the day this environment first
 * recorded it, for the release recorded as live and those before it. A release that was rolled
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
