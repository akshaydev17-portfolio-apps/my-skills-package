// audit-read: the pre-prod tokens' calls in the audit log. A record's `actor` has the nested
// shape real records had on 2026-12-30 (`actor.token.id`, `actor.token.name` often absent);
// the rest follows Cloudflare's API schema. Only a real run shows what an account-owned
// token's records hold, and which calls wrangler makes with a per-Worker token.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { withinRule } from "../skills/portfolio-app/scripts/lib/audit-read.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";

const base = `/accounts/${ACCOUNT}`;
const TOKENS = [{ id: "t-demo", name: "preprod-demo" }, { id: "t-data", name: "preprod-data" }, { id: "t-other", name: "reporting" }];
const call = (id, method, uri, { status = 200, context = "api_token", name, time = "2026-12-30T01:00:00Z" } = {}) =>
  ({ action: { time }, actor: { context, ...(id ? { token: { id, ...(name ? { name } : {}) } } : {}), ip_address: "192.0.2.7" }, raw: { method, uri, status_code: status } });

test("each token's rule", () => {
  const acc = "/accounts/x";
  for (const [key, method, path] of [
    ["preprod-quiz-app", "PUT", `${acc}/workers/scripts/quiz-app-backend-preprod`],
    ["preprod-quiz-app", "GET", `${acc}/workers/services/quiz-app-frontend-preprod`],
    ["preprod-site-shell", "POST", `${acc}/workers/scripts/site-shell-preprod/subdomain`],
    ["preprod-quiz-app", "GET", `${acc}/access/apps`],
    ["preprod-quiz-app", "GET", "/zones"],
    ["preprod-quiz-app", "GET", "/zones/z/workers/routes"],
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

async function cli(pages, { tokens = TOKENS, refuseTokens = false } = {}) {
  const urls = [];
  const out = [];
  const fetch = async (url, init) => {
    assert.equal(init.method, "GET", "it only reads");
    if (new URL(url).pathname.endsWith("/tokens")) {
      return refuseTokens
        ? { ok: false, status: 403, json: async () => ({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }) }
        : { ok: true, status: 200, json: async () => ({ success: true, result: tokens, result_info: { page: 1, total_pages: 1 } }) };
    }
    urls.push(new URL(url));
    const page = Number(new URL(url).searchParams.get("cursor") ?? 0);
    return { ok: true, status: 200, json: async () => ({ success: true, result: pages[page], result_info: { cursor: page + 1 < pages.length ? String(page + 1) : "" } }) };
  };
  const code = await main(["audit-read"], { fetch, run: () => ({ code: 1, stdout: "", stderr: "" }), log: (l) => out.push(l), error: (l) => out.push(l),
    env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, now: () => Date.parse("2026-12-30T12:00:00Z") });
  const text = out.join("\n");
  assert.ok(!text.includes(ACCOUNT) && !text.includes(DEPLOY_TOKEN));
  return { code, out: text, urls };
}

test("reads every page of the last 48 hours and passes when each pre-prod token kept to its rule", async () => {
  const r = await cli([
    [call("t-demo", "GET", `https://api.cloudflare.com/client/v4${base}/workers/scripts/demo-preprod/deployments`), call("t-user", "PUT", `${base}/workers/scripts/demo`, { name: "live deploy" })],
    [call("t-data", "POST", `${base}/d1/database/u/import`), call(undefined, "GET", "/zones", { context: "dash" }), call("t-user2", "PUT", `${base}/workers/scripts/demo`)],
  ]);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.urls.length, 2);
  assert.equal(r.urls[0].searchParams.get("since"), "2026-12-28T11:45:00Z");
  assert.match(r.out, /by pre-prod tokens: preprod-data 1, preprod-demo 1/);
  assert.match(r.out, /1 call\(s\) by tokens that are not the account's .* were not checked/);
  assert.match(r.out, /no pre-prod token called anything outside its rule/);
});

test("a call outside the rule is reported, refused or not, with its caller; repeats are counted", async () => {
  const outside = () => call("t-demo", "GET", `${base}/d1/database?page=1`, { status: 403 });
  const r = await cli([[outside(), outside()]]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ preprod-demo called GET \/accounts\/<account>\/d1\/database \(answer 403\) from 192\.0\.2\.7, first at 2026-12-30T01:00:00Z, 2 times/);
});

test("a token's verify is excused only just after its own successful roll, from the roll's address", async () => {
  const roll = ({ id = "t-demo", status = 200, ip = "192.0.2.7", time = "2026-12-30T01:00:00Z" } = {}) => {
    const record = call("t-maker", "PUT", `${base}/tokens/${id}/value`, { status, time, name: "key-maker" });
    record.actor.ip_address = ip;
    return record;
  };
  const verify = (time = "2026-12-30T01:15:00Z") => call("t-demo", "GET", `${base}/tokens/verify`, { time });
  const excused = await cli([[verify()], [roll()]]);
  assert.equal(excused.code, 0, excused.out);
  for (const records of [
    [verify()],
    [roll({ id: "t-data" }), verify()],
    [roll({ ip: "192.0.2.8" }), verify()],
    [roll({ time: "2026-12-30T01:15:01Z" }), verify()],
    [roll(), verify("2026-12-30T01:15:01Z")],
    [roll({ status: 403 }), verify()],
  ]) {
    const r = await cli([records]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /✗ preprod-demo called GET \/accounts\/<account>\/tokens\/verify/);
  }
});

test("a roll just before the 48 hours excuses its verify, and no call before them is judged", async () => {
  const roll = call("t-maker", "PUT", `${base}/tokens/t-demo/value`, { status: 200, time: "2026-12-28T11:59:58Z", name: "key-maker" });
  const early = call("t-demo", "GET", `${base}/d1/database`, { time: "2026-12-28T11:50:00Z" });
  const r = await cli([[early, roll, call("t-demo", "GET", `${base}/tokens/verify`, { time: "2026-12-28T12:00:03Z" })]]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /: 1 call\(s\)\n/);
});

test("a call is matched by its token id when the record has no name, and a record with only a name still counts", async () => {
  const r = await cli([[call("t-demo", "GET", `${base}/d1/database`), call("t-gone", "GET", `${base}/d1/database`, { name: "preprod-gone" })]]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ preprod-demo called GET/);
  assert.match(r.out, /✗ preprod-gone called GET/);
});

test("what cannot be told is not taken as clean: a token call with no id, and a token list that is refused", async () => {
  const noId = await cli([[call(undefined, "GET", "/zones")]]);
  assert.equal(noId.code, 1);
  assert.match(noId.out, /1 call\(s\) were made with an API token the log gives no id for/);
  const refused = await cli([[]], { refuseTokens: true });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /needs the account's token list: run it with a read-only token that has Account API Tokens Read and Audit Logs Read/);
  assert.doesNotMatch(refused.out, /no pre-prod token called anything outside/);
});

test("a run that recognises no pre-prod token fails and says nothing was checked", async () => {
  const misnamed = [{ id: "t-demo", name: "pre-prod demo" }];
  for (const [pages, tokens] of [[[[]], []], [[[call("t-demo", "GET", `${base}/d1/database`)]], misnamed], [[[call("t-demo", "GET", `${base}/d1/database`)]], []]]) {
    const r = await cli(pages, { tokens });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /✗ nothing was checked by token id: the account's token list holds no token named preprod-/);
    assert.doesNotMatch(r.out, /no pre-prod token called anything outside/);
    assert.doesNotMatch(r.out, /a pre-prod token did what no deploy job does/);
  }
});
