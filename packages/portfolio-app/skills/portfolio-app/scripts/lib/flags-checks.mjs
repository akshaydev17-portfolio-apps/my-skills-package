// The recorded checks of pre-prod: that a commit passed its hosted checks there, and which
// switches pre-prod served as on when it did. A switch goes on in live only when such a record
// exists for the commit live is running, made with that switch on.
//
//   checks/<commit>   { version: 1, sha, records: [{ entry, at, by, run, checked, on: [<name>] }] }
//
// in the PRE-PROD store, oldest record first. A record is added by `flags record-check` and
// never changed; the same write adds a log entry of kind "check" with the same id.
//
// What a record is, and is not. The tool reads for itself which commit pre-prod runs and which
// switches it serves as on, at the moment of recording. That the checks ran, and passed, is the
// caller's statement (`checked`, `by`, `run`), as the owner's words are at a flip: the tool
// cannot see a check run.

import { CHECKS_PREFIX } from "./flags-store.mjs";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const checksKey = (sha) => `${CHECKS_PREFIX}${sha}`;

/** The checks recorded for `sha`, oldest first; none when nothing was recorded for it. `docs` is the pre-prod store (flags-docs.mjs). */
export async function readChecks(docs, sha) {
  const value = await docs.read(checksKey(sha));
  if (value === null) return [];
  const sound = isObject(value) && Array.isArray(value.records)
    && value.records.every((r) => isObject(r) && typeof r.entry === "string" && typeof r.at === "string" && Array.isArray(r.on) && r.on.every((n) => typeof n === "string"));
  if (!sound) throw new Error(`the store's "${checksKey(sha)}" is not a list of recorded checks; it was changed outside this tool`);
  return value.records;
}

/** The document under `checks/<sha>` once `record` is added to `records`. */
export const withCheck = (sha, records, record) => ({ version: 1, sha, records: [...records, record] });

/** The newest record made with `name` on, or null. */
export const checkWith = (records, name) => [...records].reverse().find((r) => r.on.includes(name)) ?? null;

/**
 * The record each of `names` relies on, for a turn-on in live while live runs `sha`:
 * `{ relied: [{ flag, entry, at, by, checked, on }], problems }`. A switch with no record
 * made with it on is a problem, and nothing may then be turned on.
 */
export function requiredChecks(records, names, sha) {
  const relied = [];
  const problems = [];
  for (const name of names) {
    const record = checkWith(records, name);
    if (record) {
      relied.push({ flag: name, entry: record.entry, at: record.at, by: record.by ?? null, checked: record.checked ?? null, on: record.on });
      continue;
    }
    const seen = records.length === 0 ? `no check is recorded on pre-prod for ${sha}, the commit live is running`
      : `"${name}" was off in pre-prod at ${records.length === 1 ? "the one check" : `each of the ${records.length} checks`} recorded for ${sha}, the commit live is running`;
    problems.push(`${seen}: "${name}" goes on in live only after it passed its checks on pre-prod, switched on, on that commit. Record that with: portfolio-app flags record-check --env preprod --sha ${sha} --flag ${name} --checked "<which checks passed>" --by <name>`);
  }
  return { relied, problems };
}
