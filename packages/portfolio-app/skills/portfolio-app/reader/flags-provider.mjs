// The switch reader of every app's Worker: an OpenFeature provider backed by the app's switch
// store, a Workers KV namespace bound as FLAGS. App code asks OpenFeature whether a switch is
// on; it never reads the store itself, so another provider can take this one's place later
// without a change to the app.
//
// This file has no imports and is copied into an app as it is. It needs nothing from the
// OpenFeature SDK to be loaded: a provider is a plain object with the methods below, and the
// SDK's reasons and error codes are plain strings.
//
// What a switch reads as, every time:
//   on    only when this build's flags.json declares it, the store holds it as on, and every
//         switch it depends on reads as on too
//   off   in every other case: not declared, not stored, stored as off, held off by a
//         dependency, part of a dependency cycle, no store bound, a store that cannot be
//         reached and was never read by this running copy
// The caller's default value never decides. `getBooleanValue("x", true)` is still off when x is
// off: a provider that answered with an error would hand the caller's default back, and a
// default of on would then put a feature live without anyone's word.
//
// When the store cannot be reached, or holds something that is not the state document, the
// answer is the last state this running copy read, and all off if it has read none. So an
// outage can make a newly turned-on feature vanish for a while; it cannot bring back a feature
// this copy has already seen switched off, and it never falls back to a saved copy of the
// states (which could undo an emergency switch-off).

/** The key holding the one document Workers read: `{ flags: { "<name>": { on: true|false } } }`. */
export const STATE_KEY = "state";
/** The key holding the document a release-notes page serves. */
export const NOTES_KEY = "release-notes";
/** The shortest time Workers KV lets a read be cached at the edge, in seconds. */
export const CACHE_TTL_SECONDS = 30;
/** How long one running copy reuses the state it read, so one request makes one read. */
export const MEMO_MS = 5000;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (object, key) => isObject(object) && Object.prototype.hasOwnProperty.call(object, key);

/**
 * Every declared switch, resolved: a Map of name to
 * `{ on, stored, cause, heldBy }`. `stored` is what the store holds; `on` is what is served.
 * `cause` is "on", "off" (not stored, or stored as off), "dependency" (stored as on, and
 * `heldBy` names the switches it depends on that are off) or "cycle" (it depends on itself
 * through others; the merge check refuses such a file, so this is only ever seen when that
 * check was skipped).
 *
 * `declared` is the `flags` object of a flags.json; `stored` the `flags` object of the state.
 */
export function resolveFlags(declared, stored) {
  const resolved = new Map();
  const visiting = new Set();
  const inCycle = new Set();
  const visit = (name) => {
    if (resolved.has(name)) return resolved.get(name).on;
    if (!own(declared, name)) return false;
    if (visiting.has(name)) {
      inCycle.add(name);
      return false;
    }
    visiting.add(name);
    const isStored = own(stored, name) && isObject(stored[name]) && stored[name].on === true;
    const dependsOn = Array.isArray(declared[name]?.depends_on) ? declared[name].depends_on : [];
    const heldBy = dependsOn.filter((dependency) => !visit(dependency));
    visiting.delete(name);
    const cycle = inCycle.has(name) || heldBy.some((dependency) => inCycle.has(dependency));
    if (cycle) inCycle.add(name);
    const on = isStored && heldBy.length === 0;
    resolved.set(name, { on, stored: isStored, heldBy, cause: on ? "on" : cycle ? "cycle" : isStored ? "dependency" : "off" });
    return on;
  };
  for (const name of Object.keys(isObject(declared) ? declared : {})) visit(name);
  return resolved;
}

/** The state document's `flags`, or null when `value` is not a state document. */
export function storedFlags(value) {
  return isObject(value) && isObject(value.flags) ? value.flags : null;
}

/** The names a flags.json lists as retired with the feature kept (`"settled": "on"`). */
export function retiredOn(declared) {
  const retired = isObject(declared) && Array.isArray(declared.retired) ? declared.retired : [];
  return new Set(retired.filter((r) => isObject(r) && r.settled === "on" && typeof r.name === "string").map((r) => r.name));
}

/**
 * The public release notes: `{ entries: [{ date, note }], updated }` from the stored
 * document. A plain change's line is always shown. A feature's line is shown only while its
 * switch reads as on (`flags` is what `resolveFlags` returned), or once the switch was
 * removed with the feature kept (the tool marked the line settled, or `kept` names it). The
 * name of a switch is never part of what is returned.
 */
export function publicReleaseNotes(doc, flags, kept = new Set()) {
  if (!isObject(doc) || !Array.isArray(doc.entries)) return { entries: [], updated: null };
  const entries = [];
  for (const entry of doc.entries) {
    if (!isObject(entry) || typeof entry.note !== "string" || entry.note === "" || typeof entry.date !== "string") continue;
    if (entry.kind === "feature") {
      if (entry.settled !== true && !kept.has(entry.flag) && flags.get(entry.flag)?.on !== true) continue;
    } else if (entry.kind !== "change") continue;
    entries.push({ date: entry.date, note: entry.note });
  }
  return { entries, updated: typeof doc.updated === "string" ? doc.updated : null };
}

/**
 * The provider. `declared` is the app's flags.json, imported into the Worker's bundle (the
 * whole file or its `flags` object). `store` is the KV namespace, `env.FLAGS`; without one
 * every switch is off. The other options are for tests.
 *
 *   import { OpenFeature } from "@openfeature/server-sdk";
 *   import declared from "../flags.json";
 *   import { createFlagsProvider } from "./flags-provider.mjs";
 *
 *   let client;
 *   const flags = (env) => {
 *     if (!client) {
 *       OpenFeature.setProvider(createFlagsProvider({ declared, store: env.FLAGS }));
 *       client = OpenFeature.getClient();
 *     }
 *     return client;
 *   };
 *   // in fetch(request, env): if (await flags(env).getBooleanValue("mp-attendance", false)) { … }
 */
export function createFlagsProvider({ declared, store, cacheTtl = CACHE_TTL_SECONDS, memoMs = MEMO_MS, now = Date.now, log = console } = {}) {
  const declaredFlags = isObject(declared) && isObject(declared.flags) ? declared.flags : isObject(declared) ? declared : {};
  // The last state read from the store by this running copy. A plain value, so it may be
  // used by a later request. A read in flight is never shared: a request must not wait on
  // another request's I/O in a Worker.
  let last = null; // { at, flags }
  let warned = false;
  const warn = (message) => {
    if (warned) return;
    warned = true;
    log?.error?.(`flags: ${message}`);
  };

  /** `{ flags: Map, source }`; `source` is "store", "memo", "last-read" or "none". */
  async function snapshot() {
    if (last && memoMs > 0 && now() - last.at < memoMs) return { flags: resolveFlags(declaredFlags, last.flags), source: "memo" };
    if (!store || typeof store.get !== "function") {
      warn("no store is bound as FLAGS; every switch reads as off");
      return { flags: resolveFlags(declaredFlags, {}), source: "none" };
    }
    let flags;
    try {
      const value = await store.get(STATE_KEY, { type: "json", cacheTtl });
      // Nothing stored yet is a sound answer: every switch off.
      flags = value === null || value === undefined ? {} : storedFlags(value);
      if (flags === null) throw new Error(`the value under "${STATE_KEY}" is not a state document`);
    } catch (err) {
      warn(`the store could not be read (${String(err?.message ?? err)}); using ${last ? "the last state read" : "all off"}`);
      return last ? { flags: resolveFlags(declaredFlags, last.flags), source: "last-read" } : { flags: resolveFlags(declaredFlags, {}), source: "none" };
    }
    warned = false;
    last = { at: now(), flags };
    return { flags: resolveFlags(declaredFlags, flags), source: "store" };
  }

  const REASON = { store: "STATIC", memo: "CACHED", "last-read": "STALE", none: "DEFAULT" };

  async function resolveBooleanEvaluation(flagKey) {
    const { flags, source } = await snapshot();
    const flag = flags.get(flagKey);
    const metadata = { source, cause: flag ? flag.cause : "not-declared" };
    if (flag && flag.heldBy.length > 0) metadata.heldBy = flag.heldBy.join(",");
    const on = flag?.on === true;
    return { value: on, variant: on ? "on" : "off", reason: REASON[source], flagMetadata: metadata };
  }

  /** A switch is on or off and nothing else: any other type is the caller's default, with OpenFeature's error for it. */
  const wrongType = (type) => async (flagKey, defaultValue) => ({
    value: defaultValue, reason: "ERROR", errorCode: "TYPE_MISMATCH", errorMessage: `"${flagKey}" is a switch (on or off); it has no ${type} value`,
  });

  return {
    metadata: { name: "portfolio-app-flags" },
    runsOn: "server",
    hooks: [],
    resolveBooleanEvaluation,
    resolveStringEvaluation: wrongType("string"),
    resolveNumberEvaluation: wrongType("number"),
    resolveObjectEvaluation: wrongType("object"),

    /**
     * Beyond the OpenFeature interface, for a page that lists what is on: the names of the
     * switches that read as on, sorted. Never a name that is off.
     */
    async switchesOn() {
      const { flags } = await snapshot();
      return [...flags].filter(([, flag]) => flag.on).map(([name]) => name).sort();
    },

    /**
     * What the app's release-notes page shows: `{ entries: [{ date, note }], updated }`,
     * newest first. The document under "release-notes" is written by the tool and holds
     * released features and approved notes only. It is filtered once more here, the way a
     * switch is: a feature's line is served only while its switch reads as on in this
     * running copy, or once its switch was removed with the feature kept (the tool marked the
     * line settled, or this build's flags.json lists the name as retired with "settled": "on";
     * pass the whole file as `declared` for that). So a line cannot outlive a switch-off made
     * outside the tool. The names
     * of switches are not part of what is returned. A store that cannot be read gives no
     * entries.
     */
    async releaseNotes() {
      let doc = null;
      try {
        doc = store && typeof store.get === "function" ? await store.get(NOTES_KEY, { type: "json", cacheTtl: Math.max(cacheTtl, 60) }) : null;
      } catch (err) {
        warn(`the release notes could not be read (${String(err?.message ?? err)})`);
      }
      if (!isObject(doc)) return { entries: [], updated: null };
      const { flags } = await snapshot();
      return publicReleaseNotes(doc, flags, retiredOn(declared));
    },
  };
}
