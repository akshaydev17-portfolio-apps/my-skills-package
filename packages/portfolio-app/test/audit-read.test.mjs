// audit-read: the pre-prod tokens' calls in the audit log. The records follow Cloudflare's API
// schema for /logs/audit and were not recorded: only a real run shows what a record of a
// token's call holds, and which calls wrangler makes with a per-Worker token.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { withinRule } from "../skills/portfolio-app/scripts/lib/audit-read.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";

const base = `/accounts/${ACCOUNT}`;
const call = (token_name, method, uri, { status = 200, context = "api_token", time = "2026-12-30T01:00:00Z" } = {}) =>
  ({ action: { time }, actor: { context, token_name, ip_address: "192.0.2.7" }, raw: { method, uri, status_code: status } });

test("each token's rule", () => {
  const acc = "/accounts/x";
  for (const [key, method, path] of [
    ["preprod-quiz-app", "PUT", `${acc}/workers/scripts/quiz-app-backend-preprod`],
    ["preprod-quiz-app", "GET", `${acc}/workers/services/quiz-app-frontend-preprod`],
    ["preprod-site-shell", "POST", `${acc}/workers/scripts/site-shell-preprod/subdomain`],
    ["preprod-quiz-app", "GET", `${acc}/access/apps`],
    ["preprod-quiz-app", "GET", "/zones"],
    ["preprod-quiz-app", "GET", "/zones/z/workers/routes"],
    ["preprod-quiz-app", "GET", `${acc}/tokens/verify`],
    ["preprod-data", "POST", `${acc}/d1/database/u/export`],
    ["preprod-data", "POST", "/graphql"],
  ]) assert.ok(withinRule(key, method, path), `${key} ${method} ${path}`);
  for (const [key, method, path] of [
    ["preprod-quiz-app", "PUT", `${acc}/workers/scripts/quiz-app-backend`],
    ["preprod-quiz-app", "PUT", `${acc}/workers/scripts/time-track-backend-preprod`],
    ["preprod-quiz-app", "PUT", "/zones/z/workers/routes"],
    ["preprod-quiz-app", "POST", `${acc}/access/apps`],
    ["preprod-quiz-app", "GET", `${acc}/d1/database`],
    ["preprod-quiz-app", "GET", `${acc}/logs/audit`],
    ["preprod-data", "GET", `${acc}/workers/scripts`],
  ]) assert.ok(!withinRule(key, method, path), `${key} ${method} ${path}`);
  assert.ok(withinRule("preprod-election-atlas", "POST", `${acc}/d1/database/u/query`, { d1Keys: ["preprod-election-atlas"] }));
});

async function cli(pages, argv = []) {
  const urls = [];
  const out = [];
  const fetch = async (url, init) => {
    urls.push(new URL(url));
    assert.equal(init.method, "GET", "it only reads");
    const page = Number(new URL(url).searchParams.get("cursor") ?? 0);
    return { ok: true, status: 200, json: async () => ({ success: true, result: pages[page], result_info: { cursor: page + 1 < pages.length ? String(page + 1) : "" } }) };
  };
  const code = await main(["audit-read", ...argv], { fetch, run: () => ({ code: 1, stdout: "", stderr: "" }), log: (l) => out.push(l), error: (l) => out.push(l),
    env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, now: () => Date.parse("2026-12-30T12:00:00Z") });
  const text = out.join("\n");
  assert.ok(!text.includes(ACCOUNT) && !text.includes(DEPLOY_TOKEN));
  return { code, out: text, urls };
}

test("reads every page of the last 48 hours and passes when each pre-prod token kept to its rule", async () => {
  const r = await cli([
    [call("preprod-demo", "GET", `https://api.cloudflare.com/client/v4${base}/workers/scripts/demo-preprod/deployments`), call("live deploy", "PUT", `${base}/workers/scripts/demo`)],
    [call("preprod-data", "POST", `${base}/d1/database/u/import`), call(undefined, "GET", "/zones", { context: "dash" })],
  ]);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.urls.length, 2);
  assert.equal(r.urls[0].searchParams.get("since"), "2026-12-28T12:00:00.000Z");
  assert.match(r.out, /by pre-prod tokens: preprod-data 1, preprod-demo 1/);
  assert.match(r.out, /no pre-prod token called anything outside its rule/);
});

test("a call outside the rule is reported, refused or not, with its caller; repeats are counted", async () => {
  const outside = () => call("preprod-demo", "GET", `${base}/d1/database?page=1`, { status: 403 });
  const r = await cli([[outside(), outside()]], ["--hours", "24"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ preprod-demo called GET \/accounts\/<account>\/d1\/database \(answer 403\) from 192\.0\.2\.7, first at 2026-12-30T01:00:00Z, 2 times/);
});

test("a token call the log gives no name for is not taken as clean, and --hours must be a number", async () => {
  const r = await cli([[call(undefined, "GET", "/zones")]]);
  assert.equal(r.code, 1);
  assert.match(r.out, /1 call\(s\) were made with an API token the log names no name for/);
  assert.equal((await cli([[]], ["--hours", "soon"])).code, 2);
});
