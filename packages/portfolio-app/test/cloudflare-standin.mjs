// Preloaded (NODE_OPTIONS --import) into the tool when a test runs `seed` or `migrate` as a
// child process: the two questions those commands ask the Cloudflare API are answered here,
// in the shapes saved in fixtures/cloudflare-recorded.json, and any other request fails,
// loudly, as under no-network.mjs. Nothing leaves the machine.
//
// CLOUDFLARE_STANDIN is JSON: `{ "<database id>": "<database name>" }`.

import { readFileSync } from "node:fs";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/cloudflare-recorded.json", import.meta.url), "utf8"));
const databases = JSON.parse(process.env.CLOUDFLARE_STANDIN ?? "{}");
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = async (url, init = {}) => {
  const { hostname, pathname } = new URL(url);
  const [, id, bookmark] = /^\/client\/v4\/accounts\/[^/]+\/d1\/database\/([^/]+)(\/time_travel\/bookmark)?$/.exec(pathname) ?? [];
  if (hostname !== "api.cloudflare.com" || (init.method ?? "GET") !== "GET" || !id) throw new Error(`network is off in tests: ${String(url).split("?")[0]}`);
  if (bookmark) return json(200, recorded.d1Bookmark);
  if (!(id in databases)) return json(404, { success: false, errors: [{ code: 7404, message: "not found" }], messages: [], result: null });
  return json(200, { ...recorded.d1, result: { ...recorded.d1.result, uuid: id, name: databases[id] } });
};
