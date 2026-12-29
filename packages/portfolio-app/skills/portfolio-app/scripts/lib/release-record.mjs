// The release record of one environment: every release in the order it was first recorded,
// the plain notes approved with each, and which release is live. The public release-notes
// document takes its plain notes from here. The record is not public, and nothing leaves it: a
// note that is no longer served stays, marked withdrawn with when and why.
//
//   { version: 1, live: "<commit>", releases: [{ sha, at, notes: [{ note, at, withdrawn }] }] }
//   withdrawn: null, or { at, why, entry, with: "rollback" | "note" }
//
// "Earlier" and "later" are this list's order, never git's.

import { RELEASES_KEY, readKey } from "./flags-store.mjs";

export const emptyRecord = () => ({ version: 1, live: null, releases: [] });

export async function readRecord(cf, storeId) {
  const value = await readKey(cf, storeId, RELEASES_KEY);
  if (value === null) return emptyRecord();
  if (!Array.isArray(value.releases)) throw new Error(`the store's "${RELEASES_KEY}" is not a release record; it was changed outside this tool`);
  return value;
}

const positionOf = (record, sha) => record.releases.findIndex((r) => r.sha === sha);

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
 * The record once `sha` is live: `{ record, withdrawn, restored }`, the last two the notes that
 * stop and start being served. The notes of every later release are withdrawn. `sha`'s own notes
 * are served again if a rollback had withdrawn them, and `notes` are added to them.
 */
export function goLive(record, { sha, notes = [], why, at, entry }) {
  const withdrawn = [];
  const restored = [];
  const releases = positionOf(record, sha) === -1 ? [...record.releases, { sha, at, notes: [] }] : record.releases;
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
    return { ...release, notes: [...fresh.map((note) => ({ note, at, withdrawn: null })), ...own] };
  });
  return { record: { version: 1, live: sha, releases: next }, withdrawn, restored };
}

const isWithdrawable = (n, note) => n.note === note && n.withdrawn?.with !== "note";

/** Whether the record holds `note` and it was not withdrawn by itself already. */
export const holdsNote = (record, note) => record.releases.some((r) => r.notes.some((n) => isWithdrawable(n, note)));

/** The record without `note` among what is served: `{ record, withdrawn, restored }`. Recording its release again does not bring it back. */
export function withdrawNote(record, { note, why, at, entry }) {
  const releases = record.releases.map((release) => ({ ...release,
    notes: release.notes.map((n) => (isWithdrawable(n, note) ? { ...n, withdrawn: { at, why, entry, with: "note" } } : n)) }));
  return { record: { ...record, releases }, withdrawn: [note], restored: [] };
}

/** The plain-change lines of the public document, newest release first. */
export const noteLines = (record) => [...record.releases].reverse().flatMap((release) => release.notes
  .filter((n) => !n.withdrawn).map((n) => ({ date: n.at.slice(0, 10), kind: "change", note: n.note, commit: release.sha })));
