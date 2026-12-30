// The settings-store backup: a Worker on a daily timer that copies every key of every switch
// store it is bound to into a private bucket, one dated object for each store. It holds no API
// key: its bindings are its whole access. It has no fetch handler, no route and no workers.dev
// address. This one file is what the tool uploads (../lib/backup.mjs), so it imports nothing.
// It is the Worker's entry module, where the runtime takes no exported value but a handler or a
// function: a number exported here stops the Worker from starting.
//
// Bindings:
//   BACKUP      the bucket
//   STORES      plain text, JSON: [{ "title": "<store name>", "binding": "<name of its binding>" }]
//   <binding>   one key-value store each
//
// An object is named `<title>.<YYYY-MM-DDTHHMMSSZ>.json` and holds
// `{ version, store, taken, complete, keys: { <key>: <value as text> }, unread: [<key>] }`.
// One that does not hold every key is named `….partial.json`, says `complete: false`, and
// restore does not take it. A run with any such store, or any failure, ends in an error, so
// Cloudflare records the invocation as failed.

/**
 * Operations one invocation may make on the stores and the bucket: the smaller of the two
 * figures Cloudflare publishes (Workers KV limits, "1,000 operations to external services").
 */
const OPERATION_LIMIT = 1000;

export const snapshotName = (title, at, complete) => `${title}.${at.replace(/:/g, "")}${complete ? "" : ".partial"}.json`;

/** The documents first, then the log, then the copies: what a run that cannot read everything reads first. */
const rank = (key) => (key.startsWith("versions/") ? 2 : key.startsWith("log/") ? 1 : 0);

export async function backup(env, { now = () => Date.now(), limit = OPERATION_LIMIT } = {}) {
  const stores = JSON.parse(env.STORES);
  const at = new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z");
  let used = 0;
  const failures = [];
  const written = [];

  for (const [index, { title, binding }] of stores.entries()) {
    // Every store still to come keeps one list and one bucket write, so a large one cannot take them.
    const reserved = 2 * (stores.length - index - 1) + 1;
    const spend = () => {
      if (used + reserved >= limit) return false;
      used += 1;
      return true;
    };
    const keys = Object.create(null);
    const unread = [];
    const names = [];
    const errors = new Set();
    let listed = false;
    try {
      for (let cursor; spend();) {
        const page = await env[binding].list(cursor ? { cursor } : {});
        names.push(...page.keys.map((k) => k.name));
        if (page.list_complete) {
          listed = true;
          break;
        }
        cursor = page.cursor;
      }
    } catch (err) {
      errors.add(err.message);
    }
    for (const name of names.sort((a, b) => rank(a) - rank(b))) {
      let value = null;
      try {
        if (spend()) value = await env[binding].get(name, "text");
      } catch (err) {
        errors.add(err.message);
      }
      if (value === null) unread.push(name);
      else keys[name] = value;
    }
    if (errors.size > 0) failures.push(`${title}: ${[...errors].join("; ")}`);
    const complete = listed && unread.length === 0;
    const name = snapshotName(title, at, complete);
    try {
      used += 1;
      await env.BACKUP.put(name, JSON.stringify({ version: 1, store: title, taken: at, complete, keys, unread }), { httpMetadata: { contentType: "application/json" } });
      written.push(name);
    } catch (err) {
      failures.push(`${title}: the snapshot was not written (${err.message})`);
      continue;
    }
    if (!complete) failures.push(`${title}: the snapshot is NOT complete (${listed ? `${unread.length} key(s) not read` : "the keys were not all listed"}); it is kept as ${name}`);
  }

  if (failures.length > 0) throw new Error(`settings backup, ${used} of ${limit} operations used: ${failures.join("; ")}`);
  return { operations: used, written };
}

export default {
  async scheduled(_controller, env) {
    const done = await backup(env);
    console.log(`settings backup: ${done.written.join(", ") || "no store is bound"} (${done.operations} operations)`);
  },
};
