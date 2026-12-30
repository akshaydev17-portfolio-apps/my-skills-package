// The documents of a switch store that are written again and again (the switch states, the
// release record, the release notes, the checks recorded for a commit), and how the tool reads
// and writes them so that no command works from an older copy of one.
//
// Why. Workers KV is eventually consistent (README "Research notes", "What a read of the store
// may be"). Every read of a key is cached where it was made, a missing key included, for a
// minute by default, and a write does not clear that cache. So a read of a key that is
// overwritten can answer with what the key held before the last write, and nothing in the answer
// says so. On 2026-12-29 one command read the release record four seconds after another had
// written it, got the copy from before, and wrote the record back without what the first had
// recorded.
//
// What does not go stale is a key that is written once and was never read before: there is no
// older value to answer with. So each time the tool writes one of these documents it writes it
// twice in the same request, with the id of the log entry it is written with:
//
//   <key>                               overwritten: what the Workers and the page read
//   versions/<key>/<entry>~<after>      written once: the same document, a copy of it
//
// `<after>` is the entry whose copy this one was written from, or 0 when there was none. The
// names alone, from one list request, say which copy is the newest: the one no other copy names
// as its `<after>`. A command reads that copy when the key itself answers with an older one.
// The order is what each write saw, never a clock: two machines' clocks may differ.
//
// What a list can still miss is a copy written a moment ago, somewhere else. Two things hold
// that:
//   - a command that has written does not say so until it has read its own write back: its
//     log entry, each key and each copy in the list, and no other newest copy (`confirm`);
//   - a write made from a copy that did not show an earlier one leaves two newest copies. That
//     is seen by every later command, from the names, for as long as it is not answered: a
//     command that would decide from the document refuses and names the entry whose write is
//     not in it. `--lost <entry>` goes on from the store as it is, and writes, with the next
//     copy, `versions/<key>/<lost entry>~lost~<entry>`: that entry is not asked about again.
//
// Every name is made of an entry id, `~`, `0` and `lost`: nothing that a URL has to escape
// beyond what a log entry's own key already needs.
//
// A copy whose `<after>` is not in the list says that the list is behind. Which copies are the
// newest is then not known: the tool lists again, and never calls a write lost from such a list.
// A copy the store never took leaves such a gap for good. `--lost <the missing entry>` goes on
// from the write the key carries, and an emergency goes on from it without being told to; the
// next write marks the gap, and what may have been written before it, as gone past.
//
// A bulk write can be taken in part. The copy then holds a write that the key the Workers read
// does not. A command that decides from a document writes it again whenever the store does not
// show its newest write whole, also when the command itself has nothing to change (`owed`).
//
// A store written before the tool kept copies has none. Its keys are read as they are.

import { LOG_PREFIX, NOTES_KEY, listKeys, readKey } from "./flags-store.mjs";

export const VERSIONS_PREFIX = "versions/";
/** A log entry's id, as `entryId` makes it: the time to the second, and four random bytes. */
export const ENTRY_ID = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ-[0-9a-f]{8}$/;
const NONE = "0";
/** How often a command asks the store again while it waits, and for how long: three times the minute a read is cached for by default. */
export const SEEN_WAIT = { everyMs: 5000, forMs: 180_000 };

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isId = (v) => typeof v === "string" && ENTRY_ID.test(v);

/** The prefix of every copy of `key`. */
export const versionsOf = (key) => `${VERSIONS_PREFIX}${key}/`;
/** The name of the copy of `key` written with log entry `id`, from the copy written with `after`. */
export const versionKey = (key, id, after) => `${versionsOf(key)}${id}~${after ?? NONE}`;
/** The name that says the copy of `key` written with `lost` is not in the document, and that the command of entry `by` went on knowing it. */
export const lostKey = (key, lost, by) => `${versionsOf(key)}${lost}~lost~${by}`;

/** What a key holds, for a message. */
export function describeKey(key) {
  if (key === "state") return "switch states";
  if (key === "releases") return "release record";
  if (key === "release-notes") return "release notes";
  return key.startsWith("checks/") ? `recorded checks of ${key.slice("checks/".length)}` : `"${key}"`;
}

/**
 * What the names under `versions/<key>/` say: `{ copies, heads, gaps }`. `copies` is a Map of
 * entry id to `{ after, name }`; `heads` the ids no copy was written from and no command went on
 * past, oldest id first. One head is the document as it was last written. Two are two writes
 * that did not see each other, unless there are `gaps`: ids a copy was written from that are not
 * among the copies and that no command went on past, so the list is behind and an old copy can look like a head. `known` is the
 * writes, `{ id, after }`, known from elsewhere than the list; their copies may not be listed yet.
 */
export function readChain(key, names, known = []) {
  const copies = new Map();
  const past = new Set();
  for (const name of names) {
    const rest = name.slice(versionsOf(key).length);
    const [id, mark, tail] = [rest.slice(0, 29), rest[29], rest.slice(30)];
    if (!isId(id)) continue;
    if (mark !== "~") continue;
    if (tail.startsWith("lost~")) past.add(id);
    else copies.set(id, { after: isId(tail) ? tail : null, name });
  }
  for (const { id, after } of known) if (!copies.has(id)) copies.set(id, { after, name: null });
  const built = new Set([...copies.values()].map((c) => c.after));
  return {
    copies,
    heads: [...copies.keys()].filter((id) => !built.has(id) && !past.has(id)).sort(),
    gaps: [...built].filter((id) => id !== null && !copies.has(id) && !past.has(id)).sort(),
  };
}

/** The write the document under a key carries, as readChain takes it: none for a missing key or one without an entry id. */
const stampOf = (doc) => (isObject(doc) && isId(doc.entry) ? [{ id: doc.entry, after: isId(doc.after) ? doc.after : null }] : []);

/** Whether the copy `id` was written from the copy `from`, directly or through others, or is that copy. */
function descends(copies, id, from) {
  const passed = new Set();
  for (let at = id; at && !passed.has(at); at = copies.get(at)?.after) {
    if (at === from) return true;
    passed.add(at);
  }
  return false;
}

/** Two writes of one document that did not see each other, and no word yet on which is lost. `lost` names the entries whose write is not in the store's key. */
export class LostWrite extends Error {
  constructor(message, { cf, storeId, lost }) {
    super(message);
    Object.assign(this, { cf, storeId, lost });
  }
}

/**
 * The documents of one store, for one command. `environment` is for messages; `lost` the entries
 * the caller gave with `--lost`; `ours` whether this is the store the command writes, the only
 * one where it can answer for a lost write; `pastGaps` marks an emergency, which no gap in the
 * copies stops; `sleep` waits; `warn` takes a line the operator must see. What the reads of one
 * command wait for, they wait for together: SEEN_WAIT in all, not for each document.
 *
 *   read(key, { lenient })   the document, or null when the store has none. It remembers which
 *                            copy that was, so that `pairs` can say what the next is written from.
 *   pairs(key, value, id)    what to write for `value` under `key` with log entry `id`.
 *   confirm(id, keys)        waits until the store shows the write of entry `id` to `keys`.
 *   owed()                   `[{ key, value }]`: the documents this command decided from that the
 *                            store does not show whole, or that were read past a `lost` entry.
 *                            The next write takes them along, changed or not.
 *   behind()                 `[{ key, id }]`: the keys that answered with an older write than the
 *                            newest one, which is that of entry `id`.
 */
export function openStore(cf, storeId, { environment, lost = [], ours = true, pastGaps = false, sleep, warn = () => {} }) {
  const read = new Map();
  let waited = 0;
  const env = environment === "preprod" ? "pre-prod" : "live";

  async function readCopy(key, name) {
    for (let n = 0; ; n++) {
      const value = await readKey(cf, storeId, name);
      if (value !== null) return value;
      if (n >= 6) throw new Error(`the store lists a copy of ${env}'s ${describeKey(key)} ("${name}") and does not give it yet; run the command again in a minute`);
      await sleep(SEEN_WAIT.everyMs);
    }
  }

  /** The key and its chain, once the key carries an entry id and the list has no gap, or as they are once the reads have waited SEEN_WAIT. A key without an id is an older copy, or a write by an older version of the tool; only time tells them apart. */
  async function lookUp(key) {
    const told = new Set();
    const say = (what, line) => {
      if (!told.has(what)) warn(`${env}'s ${describeKey(key)}: ${line}`);
      told.add(what);
    };
    for (;;) {
      const fixed = await readKey(cf, storeId, key);
      const chain = readChain(key, await listKeys(cf, storeId, versionsOf(key)), stampOf(fixed));
      const unstamped = chain.copies.size > 0 && isObject(fixed) && !isId(fixed.entry);
      if (waited >= SEEN_WAIT.forMs || (!unstamped && chain.gaps.length === 0)) return { fixed, ...chain };
      if (unstamped) say("key", `the store's "${key}" carries no entry id, though this tool has written it since. Waiting up to ${(SEEN_WAIT.forMs - waited) / 1000} seconds to tell an older copy from a write by an older version of the tool`);
      else say("list", `the store's list of its copies is incomplete. Waiting up to ${(SEEN_WAIT.forMs - waited) / 1000} seconds for the rest`);
      waited += SEEN_WAIT.everyMs;
      await sleep(SEEN_WAIT.everyMs);
    }
  }

  async function readDoc(key, { lenient = false } = {}) {
    const { fixed, copies, heads, gaps } = await lookUp(key);
    let unsure = [];
    const [stamped = null] = stampOf(fixed);
    if (copies.size === 0) {
      read.set(key, { id: null, past: [], unsure: [], owed: false, behind: false });
      return fixed;
    }
    if (heads.length === 0 && !stamped) throw new Error(`the copies of ${env}'s ${describeKey(key)} under "${versionsOf(key)}" name no newest one; they were changed outside this tool`);
    // The store's own key says which write it holds, when that is one of the newest or the newest is not known.
    const served = stamped && (heads.includes(stamped.id) || gaps.length > 0 || heads.length === 0) ? stamped.id : heads.at(-1);
    // A command that only shows the document answers nothing; the release notes are worked out again at every write.
    const decides = !lenient || key === NOTES_KEY;
    const kept = decides && ours && heads.length > 1 ? heads.filter((id) => !lost.includes(id)) : heads;
    let head = kept[0] ?? served;
    // A key that holds something else than a document of this tool is the caller's to refuse.
    const foreign = fixed !== null && !stamped;
    if (gaps.length > 0) {
      const open = foreign ? heads : heads.filter((id) => id !== served);
      unsure = [...open, ...gaps];
      const holds = stamped ? `The store's "${key}" holds what log entry ${served} wrote` : foreign ? `The store's "${key}" carries no entry id` : `The store has no "${key}"`;
      const source = stamped ? `what ${served} wrote` : foreign ? `what the store's "${key}" holds` : "the latest copy that is listed";
      const what = `the store's list of the copies of ${env}'s ${describeKey(key)} is incomplete: what log entry ${gaps.join(" and ")} wrote was built on and is not listed, so which copy is the newest is not known. ${holds}${open.length > 0 ? `; whether what ${open.join(" and ")} wrote is in ${stamped || foreign ? "it" : source} is not known` : ""}`;
      const told = gaps.every((id) => lost.includes(id));
      if (!lenient && !pastGaps && !told) throw new Error(`${what}. A copy written a moment ago somewhere else can be late in the list; nothing is known to be lost. Nothing was written. Run the command again in a few minutes. If it says the same then, the store never took that copy: ${gaps.map((id) => `--lost ${id}`).join(" ")} goes on from ${source}`);
      warn(`${what}. This command goes on from ${source}${pastGaps ? ": an emergency does not stop for this" : ""}`);
      head = served;
    } else if (heads.length > 0 && kept.length !== 1) {
      const others = heads.filter((id) => id !== served);
      const what = `${env}'s ${describeKey(key)} (the store's "${key}") ${key === "state" || key === "release-notes" ? "were" : "was"} written ${heads.length === 2 ? "twice" : "more than twice"} from copies that did not show each other, so not every write is in ${key === "state" || key === "release-notes" ? "them" : "it"}. ${foreign ? `The store's "${key}" carries no entry id, so whether what ${heads.join(" and ")} wrote is in it is not known` : `The store holds what log entry ${served} wrote. Not in it: what ${others.join(" and ")} wrote`}`;
      if (kept.length === 0 && !lenient) throw new Error(`${what}. --lost names every one of them; name the ones to go on without`);
      if (!lenient) {
        throw new LostWrite(`${what}. Read ${others.length > 1 ? "them" : "it"} below, then run the command that records again what still holds, with ${others.map((id) => `--lost ${id}`).join(" ")}: it goes on from the store as it is, and ${others.length > 1 ? "those entries are" : "that entry is"} not asked about again. Nothing was written`, { cf, storeId, lost: others });
      }
      warn(`${what}. This command goes by the store as it is; one that decides from it refuses until a command is run with ${others.map((id) => `--lost ${id}`).join(" ")}`);
      head = served;
    }
    if (foreign) warn(`${env}'s ${describeKey(key)}: the store's "${key}" was last written by an older version of the tool, or by hand. This command goes by it as it is; every writer of a store must be on this version for a write to be safe from an older copy`);
    const { name, after } = copies.get(head);
    const behind = !foreign && stamped?.id !== head;
    const value = foreign || !behind ? fixed : await readCopy(key, name);
    const past = gaps.length > 0 ? [] : heads.filter((id) => id !== head);
    const unlisted = name === null ? { key: versionKey(key, head, after), value } : null;
    // An unstamped key beside a copy of the notes may lack that copy's lines; they are worked out again, so writing them is safe.
    const derived = foreign && key === NOTES_KEY;
    read.set(key, { id: head, value, past, unsure, behind, unlisted, owed: decides && (behind || derived || past.length > 0 || unsure.length > 0 || unlisted !== null) });
    return value;
  }

  function pairs(key, value, id) {
    const from = read.get(key);
    if (!from) throw new Error(`"${key}" is written without having been read by this command`);
    const doc = { ...value, entry: id, after: from.id };
    return [
      { key, value: doc },
      { key: versionKey(key, id, from.id), value: doc },
      ...(from.unlisted ? [from.unlisted] : []),
      ...[...from.past, ...from.unsure].filter((gone) => gone !== from.id).map((gone) => ({ key: lostKey(key, gone, id), value: { version: 1, key, lost: gone, by: id } })),
    ];
  }

  const owed = () => [...read].filter(([, r]) => r.owed).map(([key, { value }]) => ({ key, value }));
  const behind = () => [...read].filter(([, r]) => r.behind).map(([key, { id }]) => ({ key, id }));

  /** What the store shows of the write of entry `id` to `keys`: `missing`, the keys it does not show as that entry wrote them, and `others`, the entries whose write and this one did not see each other. */
  async function shown(id, keys) {
    const missing = [];
    const others = new Set();
    if ((await readKey(cf, storeId, `${LOG_PREFIX}${id}`)) === null) missing.push(`${LOG_PREFIX}${id}`);
    for (const key of keys) {
      const from = read.get(key);
      const names = await listKeys(cf, storeId, versionsOf(key));
      const fixed = await readKey(cf, storeId, key);
      const chain = readChain(key, names, [{ id, after: from.id }, ...stampOf(fixed)]);
      const { copies } = chain;
      const passed = [...from.past, ...from.unsure];
      const [heads, gaps] = [chain.heads, chain.gaps].map((ids) => ids.filter((other) => !passed.includes(other)));
      missing.push(...gaps.map((gap) => `${versionsOf(key)}${gap}`));
      if (gaps.length === 0) for (const head of heads) if (!descends(copies, head, id)) others.add(head);
      // A later write made from this one shows it as well as the key does.
      if (names.some((name) => name.endsWith(`~${id}`) && !name.endsWith(`~lost~${id}`))) continue;
      if (copies.get(id).name === null) missing.push(`${versionsOf(key)}${id}`);
      if (!isObject(fixed) || fixed.entry !== id) missing.push(key);
    }
    return { missing, others: [...others].sort() };
  }

  /** `{ ok, waited, missing, others }`: whether the store came to show the write, and no other that did not see it, within SEEN_WAIT; how long that took; and what `shown` found last. Another such write ends the wait: it does not go away. `onWait` is called once, before the first wait. */
  async function confirm(id, keys, { onWait = () => {} } = {}) {
    for (let waited = 0; ; waited += SEEN_WAIT.everyMs) {
      const { missing, others } = await shown(id, keys);
      if (others.length > 0 || missing.length === 0 || waited >= SEEN_WAIT.forMs) return { ok: others.length === 0 && missing.length === 0, waited, missing, others };
      if (waited === 0) onWait();
      await sleep(SEEN_WAIT.everyMs);
    }
  }

  return {
    read: readDoc, pairs, confirm, owed, behind,
    /** The entries whose write to `key` this command goes on without. */
    pastOf: (key) => read.get(key)?.past ?? [],
    /** The entries of which this command does not know whether their write to `key` is in it: a gap in the copies, and what may have been written before it. */
    unsureOf: (key) => read.get(key)?.unsure ?? [],
  };
}
