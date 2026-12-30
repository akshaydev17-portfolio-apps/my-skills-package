// `flags restore`: what a switch store held in one of the backup's snapshots, written back.
//
// Writing a snapshot's keys back as they were would not restore much: the documents that are
// written again and again (the switch states, the release record, the release notes, recorded
// checks) are read from their newest copy under `versions/` (flags-docs.mjs), so a later flips
// copy would win over the old document. Each of those is therefore written as a new write, with
// the content of the snapshot, on top of the copies there are. The log entries and the copies
// themselves are written once and go back as they were. Nothing is deleted from a store.

import { isDeepStrictEqual } from "node:util";
import { getObjectText, listObjectKeys } from "./cloudflare.mjs";
import { BACKUP_BUCKET } from "./backup.mjs";
import { SEEN_WAIT, lostKey, readChain, versionKey, versionsOf } from "./flags-docs.mjs";
import { describeChange, draftEntry, emptyState, entryKey, servedOn, storedOn } from "./flags.mjs";
import { STATE_KEY, listKeys, permissionError, readText, writeTexts } from "./flags-store.mjs";

/** The most keys one bulk write takes. */
const BULK = 10_000;
const STAMP = /\.(\d{4}-\d\d-\d\dT\d{6}Z)(\.partial)?\.json$/;

/** The snapshots of the store `title` in the bucket, oldest first: `{ name, stamp, complete }`. */
export async function listSnapshots(cf, title) {
  return (await listObjectKeys(cf, BACKUP_BUCKET, `${title}.`))
    .map((name) => ({ name, match: STAMP.exec(name) }))
    .filter(({ name, match }) => match && name === `${title}${match[0]}`)
    .map(({ name, match }) => ({ name, stamp: match[1], complete: !match[2] }))
    .sort((a, b) => a.stamp.localeCompare(b.stamp));
}

/** The newest complete snapshot taken on the day `from`, or a sentence saying why none. */
export function pickSnapshot(snapshots, from, title) {
  const matching = snapshots.filter((s) => s.stamp.startsWith(from));
  const found = matching.filter((s) => s.complete).at(-1);
  if (found) return { snapshot: found };
  if (matching.length > 0) return { problem: `the snapshot(s) of "${title}" from ${from} are not complete (${matching.map((s) => s.name).join(", ")}), and restore takes complete ones only` };
  const dates = [...new Set(snapshots.filter((s) => s.complete).map((s) => s.stamp.slice(0, 10)))].slice(-7);
  return { problem: `bucket "${BACKUP_BUCKET}" holds no snapshot of "${title}" from ${from}; ${dates.length > 0 ? `the newest dates it holds: ${dates.join(", ")}` : "it holds none of that store"}` };
}

/** The keys of one snapshot, as `{ <key>: <text> }`; refuses anything that is not a whole snapshot of `title`. */
export async function readSnapshot(cf, name, title) {
  const text = await getObjectText(cf, BACKUP_BUCKET, name);
  let doc = null;
  try {
    doc = JSON.parse(text);
  } catch {
    // Refused below.
  }
  if (doc?.version !== 1 || doc.store !== title || doc.complete !== true || !doc.keys || Object.values(doc.keys).some((v) => typeof v !== "string")) {
    throw new Error(`"${name}" is not a complete snapshot of "${title}"; it was not written by the backup Worker`);
  }
  return doc.keys;
}

const isDocument = (key) => !key.startsWith("log/") && !key.startsWith("versions/");

/** The JSON object a text holds, or null. */
function object(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** A document without the stamps of the write it came from. */
const content = (doc) => {
  const { entry, after, ...rest } = doc;
  return rest;
};

/** The switch states a document holds; none for one that is missing or damaged, as the Workers read it. */
const statesOf = (doc) => (doc?.flags && typeof doc.flags === "object" ? doc : emptyState());

/**
 * Every switch that reads differently in `after` than in `before`, as the `changes` of a log
 * entry. A switch stored as on is "on" when `declaration` says it is served, and "stored on"
 * when something it depends on holds it off or, with no declaration, that is not known.
 */
function switchChanges(before, after, declaration) {
  const reads = (state) => {
    const served = declaration ? servedOn(declaration, state) : [];
    return new Map(storedOn(state).map((name) => [name, served.includes(name) ? "on" : "stored on"]));
  };
  const [was, will] = [reads(before), reads(after)];
  return [...new Set([...was.keys(), ...will.keys()])].sort()
    .map((name) => ({ name, from: was.get(name) ?? "off", to: will.get(name) ?? "off" }))
    .filter((change) => change.from !== change.to);
}

/**
 * What restoring `keys` into the store would write. `store` is null when it does not exist, and
 * `declaration` the running commit's, or null when that is not known. Read-only:
 * `{ documents: [{ key, how, value, after, gone }], once: [{ key, how, value }], kept: [<key>], state, changes }`,
 * `state` the switch states after the restore and `changes` the switches that go on or off.
 */
export async function planRestore(cf, { store, keys, declaration }) {
  const names = store ? await listKeys(cf, store.id, "") : [];
  const now = async (key) => (store ? await readText(cf, store.id, key) : null);
  /** A document as the store has it: under its key, in its newest copy, and the chain of its copies. */
  const look = async (key) => {
    const current = await now(key);
    const prefix = versionsOf(key);
    const copies = [...new Set([...names, ...Object.keys(keys)].filter((n) => n.startsWith(prefix)))];
    const held = current === null ? null : object(current);
    const stamped = typeof held?.entry === "string" ? [{ id: held.entry, after: held.after ?? null }] : [];
    const chain = readChain(key, copies, stamped);
    const head = chain.heads.length === 1 ? chain.copies.get(chain.heads[0]).name : null;
    return { current, held, chain, head, copy: head ? await now(head) : null };
  };
  const documents = [];
  const once = [];
  for (const [key, value] of Object.entries(keys)) {
    const wanted = isDocument(key) ? object(value) : null;
    if (!wanted) {
      const current = await now(key);
      if (current !== value) once.push({ key, value, how: current === null ? "missing" : "differs" });
      continue;
    }
    const { current, held, chain, head, copy } = await look(key);
    const newest = head ? object(copy ?? keys[head] ?? "") : held;
    const whole = chain.heads.length <= 1 && chain.gaps.length === 0;
    if (held && newest && whole && isDeepStrictEqual(content(held), content(wanted)) && isDeepStrictEqual(content(newest), content(wanted))) continue;
    const after = chain.heads.includes(held?.entry) ? held.entry : chain.heads.at(-1) ?? null;
    documents.push({ key, value: content(wanted), how: current === null ? "missing" : "differs", after, gone: [...chain.heads, ...chain.gaps].filter((id) => id !== after) });
  }
  // The key is what the Workers read; its newest copy says more only when the key answers with an older write.
  const { held, chain, copy } = await look(STATE_KEY);
  const behind = typeof held?.entry === "string" && chain.heads.length === 1 && chain.heads[0] !== held.entry;
  const before = statesOf((behind ? object(copy ?? "") : null) ?? held);
  // A snapshot without "state" leaves the switches as they are.
  const state = STATE_KEY in keys ? statesOf(object(keys[STATE_KEY])) : before;
  return { documents, once, kept: names.filter((name) => !(name in keys)).sort(), state, changes: switchChanges(before, state, declaration) };
}

/** The plan as lines. */
export function formatRestorePlan({ documents, once, kept, changes }) {
  const lines = changes.map((c) => `  ${c.to === "off" || c.from === "on" ? "-" : "+"} switch ${describeChange(c)}`);
  for (const d of documents) lines.push(`  ${d.how === "missing" ? "+" : "~"} "${d.key}" ${d.how === "missing" ? "is not in the store" : "differs from the snapshot"}: written as the snapshot has it`);
  for (const [prefix, what] of [["log/", "log entries"], ["versions/", "copies of documents"], ["", "other keys"]]) {
    const some = once.filter((o) => (prefix ? o.key.startsWith(prefix) : isDocument(o.key)));
    const missing = some.filter((o) => o.how === "missing").length;
    if (some.length > 0) lines.push(`  + ${some.length} ${what} go back (${missing} not in the store, ${some.length - missing} changed)`);
  }
  const extra = kept.filter(isDocument);
  if (kept.length > 0) lines.push(`  = ${kept.length} key(s) of the store are not in the snapshot and are left as they are${extra.length > 0 ? `, among them ${extra.map((k) => `"${k}"`).join(", ")}` : ""}`);
  return lines;
}

/**
 * Writes a restore plan: the keys that are written once first, then the documents together with
 * one log entry of kind "restore". Returns `{ entry, pairs }`.
 */
export async function applyRestore({ cf, randomBytes, now }, { store, plan, snapshot, environment, declaration, request, commit }) {
  const restored = plan.documents.length + plan.once.length;
  const entry = draftEntry({ randomBytes, now }, {
    environment, kind: "restore", state: plan.state, declaration, request, commit,
    logged: { changes: plan.changes, snapshot, restored_keys: restored, wrote: plan.documents.map((d) => d.key) },
  });
  const documents = plan.documents.flatMap(({ key, value, after, gone }) => {
    const text = JSON.stringify({ ...value, entry: entry.id, after });
    return [
      { key, value: text },
      { key: versionKey(key, entry.id, after), value: text },
      ...gone.map((id) => ({ key: lostKey(key, id, entry.id), value: JSON.stringify({ version: 1, key, lost: id, by: entry.id }) })),
    ];
  });
  const once = plan.once.map(({ key, value }) => ({ key, value }));
  const last = [{ key: entryKey(entry.id), value: JSON.stringify(entry) }, ...documents];
  try {
    for (let at = 0; at < once.length; at += BULK) await writeTexts(cf, store.id, once.slice(at, at + BULK));
    await writeTexts(cf, store.id, last);
  } catch (err) {
    throw permissionError(err, { token: "setup token", doing: `write to the switch store "${store.title}"` });
  }
  return { entry, pairs: [...once, ...last] };
}

/** Waits until the store answers every written key with what was written, or SEEN_WAIT has passed: the keys it still does not show. */
export async function confirmRestore({ cf, sleep }, { store, pairs }) {
  let left = pairs;
  for (let waited = 0; ; waited += SEEN_WAIT.everyMs) {
    const still = [];
    for (const pair of left) if ((await readText(cf, store.id, pair.key)) !== pair.value) still.push(pair);
    left = still;
    if (left.length === 0 || waited >= SEEN_WAIT.forMs) return left.map((p) => p.key);
    await sleep(SEEN_WAIT.everyMs);
  }
}
