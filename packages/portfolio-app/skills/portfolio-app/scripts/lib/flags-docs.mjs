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
//     log entry, each key and each copy in the list (`confirm`);
//   - a write made from a copy that did not show an earlier one leaves two newest copies. That
//     is seen by every later command, from the names, for as long as it is not answered: a
//     command that would decide from the document refuses and names the entry whose write is
//     not in it. `--lost <entry>` goes on from the store as it is, and writes, with the next
//     copy, `versions/<key>/<lost entry>~lost~<entry>`: that entry is not asked about again.
//
// Every name is made of an entry id, `~`, `0` and `lost`: nothing that a URL has to escape
// beyond what a log entry's own key already needs.
//
// A store written before the tool kept copies has none. Its keys are read as they are, and the
// release record is checked against the log instead (release-record.mjs, `missingFrom`).

import { LOG_PREFIX, listKeys, readKey } from "./flags-store.mjs";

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
 * What the names under `versions/<key>/` say: `{ copies, heads }`. `copies` is a Map of entry
 * id to `{ after, name }`; `heads` the ids no copy was written from and no command went on
 * past, oldest id first. One head is the document as it was last written. Two are two writes
 * that did not see each other.
 */
export function readChain(key, names, stamped = null) {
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
  // The key itself may hold a write whose copy is not listed yet.
  if (stamped && !copies.has(stamped.id)) copies.set(stamped.id, { after: stamped.after, name: null });
  const built = new Set([...copies.values()].map((c) => c.after));
  return { copies, heads: [...copies.keys()].filter((id) => !built.has(id) && !past.has(id)).sort() };
}

/** Two writes of one document that did not see each other, and no word yet on which is lost. `lost` names the entries whose write is not in the store's key. */
export class LostWrite extends Error {
  constructor(message, { cf, storeId, key, lost }) {
    super(message);
    Object.assign(this, { cf, storeId, key, lost });
  }
}

/**
 * The documents of one store, for one command. `environment` is for messages; `lost` the entries
 * the caller gave with `--lost`; `sleep` waits; `warn` takes a line the operator must see.
 *
 *   read(key, { lenient })   the document, or null when the store has none. It remembers which
 *                            copy that was, so that `pairs` can say what the next is written from.
 *   pairs(key, value, id)    what to write for `value` under `key` with log entry `id`.
 *   confirm(id, keys)        waits until the store shows the write of entry `id` to `keys`.
 *   entries()                `{ entries, unread }`: every log entry, oldest first, and the ids
 *                            given with `--lost` that could not be read. It throws when any
 *                            other cannot be read: what that one recorded is then unknown.
 *   goOnWithout(key, ids)    that this command writes `key` knowing the writes of `ids` are
 *                            not in it: `pairs` then says so in the store.
 */
export function openStore(cf, storeId, { environment, lost = [], sleep, warn = () => {} }) {
  const read = new Map();
  const env = environment === "preprod" ? "pre-prod" : "live";
  const tries = Math.ceil(SEEN_WAIT.forMs / SEEN_WAIT.everyMs);

  /** The key, once it carries an entry id. Until then it is an older copy, or a write by an older version of the tool; only time tells them apart. */
  async function untilStamped(key, first) {
    let value = first;
    for (let n = 0; n < tries && isObject(value) && !isId(value.entry); n++) {
      if (n === 0) warn(`${env}'s ${describeKey(key)}: the store's "${key}" carries no entry id, though this tool has written it since. Waiting up to ${SEEN_WAIT.forMs / 1000} seconds to tell an older copy from a write by an older version of the tool`);
      await sleep(SEEN_WAIT.everyMs);
      value = await readKey(cf, storeId, key);
    }
    return value;
  }

  async function readCopy(key, name) {
    for (let n = 0; ; n++) {
      const value = await readKey(cf, storeId, name);
      if (value !== null) return value;
      if (n >= 6) throw new Error(`the store lists a copy of ${env}'s ${describeKey(key)} ("${name}") and does not give it yet; run the command again in a minute`);
      await sleep(SEEN_WAIT.everyMs);
    }
  }

  async function readDoc(key, { lenient = false } = {}) {
    let fixed = await readKey(cf, storeId, key);
    const names = await listKeys(cf, storeId, versionsOf(key));
    const listed = readChain(key, names);
    if (listed.copies.size > 0 && isObject(fixed) && !isId(fixed.entry)) fixed = await untilStamped(key, fixed);
    const stamped = isObject(fixed) && isId(fixed.entry) ? { id: fixed.entry, after: isId(fixed.after) ? fixed.after : null } : null;
    const { copies, heads } = readChain(key, names, stamped);
    if (copies.size === 0) {
      read.set(key, { id: null, past: [], legacy: true });
      return fixed;
    }
    if (heads.length === 0) throw new Error(`the copies of ${env}'s ${describeKey(key)} under "${versionsOf(key)}" name no newest one; they were changed outside this tool`);
    // The store's own key says which write it holds, when that is one of the newest.
    const served = stamped && heads.includes(stamped.id) ? stamped.id : heads.at(-1);
    const kept = heads.filter((id) => !lost.includes(id));
    let head = kept[0];
    if (kept.length !== 1) {
      const others = heads.filter((id) => id !== served);
      const what = `${env}'s ${describeKey(key)} (the store's "${key}") ${key === "state" || key === "release-notes" ? "were" : "was"} written ${heads.length === 2 ? "twice" : "more than twice"} from copies that did not show each other, so not every write is in ${key === "state" || key === "release-notes" ? "them" : "it"}. The store holds what log entry ${served} wrote. Not in it: what ${others.join(" and ")} wrote`;
      if (kept.length === 0) throw new Error(`${what}. --lost names every one of them; name the ones to go on without`);
      if (!lenient) {
        throw new LostWrite(`${what}. Read ${others.length > 1 ? "them" : "it"} below, then run the command that records again what still holds, with ${others.map((id) => `--lost ${id}`).join(" ")}: it goes on from the store as it is, and ${others.length > 1 ? "those entries are" : "that entry is"} not asked about again. Nothing was written`, { cf, storeId, key, lost: others });
      }
      warn(`${what}. This command goes by the store as it is; one that decides from it refuses until a command is run with ${others.map((id) => `--lost ${id}`).join(" ")}`);
      head = served;
    }
    // A key that holds something else than a document of this tool is the caller's to refuse.
    const foreign = fixed !== null && !stamped;
    if (foreign) warn(`${env}'s ${describeKey(key)}: the store's "${key}" was last written by an older version of the tool, or by hand. This command goes by it as it is; every writer of a store must be on this version for a write to be safe from an older copy`);
    const value = foreign || stamped?.id === head ? fixed : await readCopy(key, copies.get(head).name);
    read.set(key, { id: head, past: heads.filter((id) => id !== head), legacy: false });
    return value;
  }

  function pairs(key, value, id) {
    const from = read.get(key);
    if (!from) throw new Error(`"${key}" is written without having been read by this command`);
    const doc = { ...value, entry: id, after: from.id };
    return [
      { key, value: doc },
      { key: versionKey(key, id, from.id), value: doc },
      ...from.past.map((gone) => ({ key: lostKey(key, gone, id), value: { version: 1, key, lost: gone, by: id } })),
    ];
  }

  /** The keys, of `keys` and the log entry, that the store does not show as entry `id` wrote them. */
  async function unseen(id, keys) {
    const missing = [];
    if ((await readKey(cf, storeId, `${LOG_PREFIX}${id}`)) === null) missing.push(`${LOG_PREFIX}${id}`);
    for (const key of keys) {
      const names = await listKeys(cf, storeId, versionsOf(key));
      // A later write made from this one shows it as well as the key does.
      if (names.some((name) => name.endsWith(`~${id}`) && !name.endsWith(`~lost~${id}`))) continue;
      const copy = names.some((name) => name.startsWith(`${versionsOf(key)}${id}~`));
      const fixed = await readKey(cf, storeId, key);
      if (!copy) missing.push(`${versionsOf(key)}${id}`);
      if (!isObject(fixed) || fixed.entry !== id) missing.push(key);
    }
    return missing;
  }

  /** `{ ok, waited, missing }`: whether the store came to show the write within SEEN_WAIT, how long that took, and what it still does not show. `onWait` is called once, before the first wait. */
  async function confirm(id, keys, { onWait = () => {} } = {}) {
    for (let waited = 0; ; waited += SEEN_WAIT.everyMs) {
      const missing = await unseen(id, keys);
      if (missing.length === 0) return { ok: true, waited, missing };
      if (waited >= SEEN_WAIT.forMs) return { ok: false, waited, missing };
      if (waited === 0) onWait();
      await sleep(SEEN_WAIT.everyMs);
    }
  }

  async function entries() {
    const keys = (await listKeys(cf, storeId, LOG_PREFIX)).sort();
    const unread = [];
    const one = async (key) => {
      let value;
      let why = "the store lists it and gives nothing for it";
      try {
        value = await readKey(cf, storeId, key);
      } catch (err) {
        why = err.message;
      }
      if (isObject(value)) return value;
      if (lost.includes(key.slice(LOG_PREFIX.length))) return void unread.push(key.slice(LOG_PREFIX.length));
      throw new Error(`${env}'s log entry ${key.slice(LOG_PREFIX.length)} could not be read (${why}), so what it recorded is not known. Run the command again; if the entry cannot be read at all, --lost ${key.slice(LOG_PREFIX.length)} goes on without asking it`);
    };
    const found = [];
    for (let i = 0; i < keys.length; i += 8) found.push(...await Promise.all(keys.slice(i, i + 8).map(one)));
    return { entries: found.filter(isObject), unread };
  }

  function goOnWithout(key, ids) {
    const from = read.get(key);
    from.past = [...new Set([...from.past, ...ids])];
  }

  return {
    cf, storeId, environment, lost, read: readDoc, pairs, confirm, entries, goOnWithout,
    /** Whether `key`, as this command read it, has no copy: the store was last written before the tool kept them. */
    isLegacy: (key) => read.get(key)?.legacy === true,
    /** The entries whose write to `key` this command goes on without. */
    pastOf: (key) => read.get(key)?.past ?? [],
  };
}
