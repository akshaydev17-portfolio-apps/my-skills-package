// check-bindings: what the pre-prod Workers are wired to. The account is a stub: the shapes
// of a Worker's settings, a version's bindings, the zone list and the Custom Domains follow
// Cloudflare's API schema and were not recorded, so no test here shows what Cloudflare answers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN } from "./helpers.mjs";
import { SHA_A, cloneWith, isWrite, preprodFetch, preprodRun, preprodWorld, worker, workerVersion } from "./preprod-helpers.mjs";

const CONFIG = {
  name: "demo",
  d1_databases: [{ binding: "DB", database_name: "demo", database_id: "d-live" }],
  r2_buckets: [{ binding: "DOCS", bucket_name: "demo-docs" }],
  services: [{ binding: "SHELL", service: "site-shell" }],
  kv_namespaces: [{ binding: "FLAGS", id: "a".repeat(32) }],
  send_email: [{ name: "MAIL" }],
  env: { preprod: { send_email: [{ name: "MAIL", allowed_destination_addresses: ["nobody@preprod.invalid"] }] } },
};
const WIRED = [
  { type: "d1", name: "DB", id: "d-pre", database_id: "d-pre" },
  { type: "r2_bucket", name: "DOCS", bucket_name: "demo-docs-preprod" },
  { type: "service", name: "SHELL", service: "site-shell-preprod", environment: "production" },
  { type: "kv_namespace", name: "FLAGS", namespace_id: "s-pre" },
  { type: "send_email", name: "MAIL", allowed_destination_addresses: ["nobody@preprod.invalid"] },
  { type: "plain_text", name: "STAGE", text: "preprod" },
  { type: "secret_text", name: "KEY" },
  { type: "assets", name: "ASSETS" },
];

/** An account whose demo-preprod Worker is wired as `settings` says and serves a version wired as `serving` says. */
function world({ settings = WIRED, serving = settings, subdomain, routes = [], domains = [], zones } = {}) {
  const w = preprodWorld();
  w.local.tracked = ["wrangler.jsonc"];
  w.local.remote = "https://github.com/owner/demo.git";
  w.site.d1.push({ uuid: "d-live", name: "demo" }, { uuid: "d-pre", name: "demo-preprod" }, { uuid: "d-other", name: "quiz-app" });
  const version = workerVersion("v1", SHA_A);
  version.resources = { bindings: serving };
  w.site.workers["demo-preprod"] = { ...worker([version]), bindings: settings, ...(subdomain ? { subdomain } : {}) };
  w.site.routes = routes;
  w.site.domains = domains;
  if (zones) w.site.zones = zones;
  return w;
}

async function cli(w, argv = ["check-bindings"]) {
  const inner = preprodFetch(w.site);
  // The stub account has no key-value stores of its own.
  const fetch = async (url, init) => (new URL(url).pathname.endsWith("/storage/kv/namespaces")
    ? { ok: true, status: 200, json: async () => ({ success: true, result: [{ id: "s-pre", title: "demo-flags-preprod" }, { id: "s-live", title: "demo-flags" }], result_info: { page: 1, total_pages: 1 } }) }
    : inner.fetch(url, init));
  const proc = preprodRun(w.local);
  const out = [];
  const code = await main([...argv, "--clone", cloneWith({ "wrangler.jsonc": JSON.stringify(CONFIG) })], { fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
  const text = out.join("\n");
  assert.ok(!text.includes(ACCOUNT) && !text.includes(DEPLOY_TOKEN) && !/@/.test(text), "no account id, token or address is printed");
  assert.deepEqual(inner.calls.filter(isWrite.http), [], "it only reads");
  return { code, out: text };
}

test("a Worker wired to the pre-prod twins alone passes", async () => {
  const r = await cli(world({ routes: [{ pattern: "preprod.example.com/demo*", script: "demo-preprod" }, { pattern: "example.com/demo*", script: "demo" }], domains: [{ hostname: "preprod.example.com", service: "demo-preprod", zone_name: "example.com" }] }));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /✓ Worker "demo-preprod" is wired to pre-prod resources only \(D1 "demo-preprod"\)/);
});

const swap = (name, over) => WIRED.map((b) => (b.name === name ? { ...b, ...over } : b));

test("anything wired that is not the pre-prod twin is refused, by the settings and by the version being served alike", async () => {
  const cases = [
    [swap("DB", { id: "d-live", database_id: "d-live" }), /binding "DB" is wired to database "demo", not "demo-preprod"/],
    [swap("DB", { id: "d-other", database_id: "d-other" }), /wired to database "quiz-app"/],
    [swap("DB", { id: "gone", database_id: "gone" }), /wired to a database the account does not list/],
    [swap("DOCS", { bucket_name: "demo-docs" }), /wired to bucket "demo-docs", not "demo-docs-preprod"/],
    [swap("SHELL", { service: "site-shell" }), /wired to Worker "site-shell", not "site-shell-preprod"/],
    [swap("FLAGS", { namespace_id: "s-live" }), /wired to store "demo-flags", not "demo-flags-preprod"/],
    [swap("MAIL", { allowed_destination_addresses: undefined }), /binding "MAIL" may send email to any address/],
    [swap("MAIL", { allowed_destination_addresses: ["someone@example.com"] }), /may send email to 1 address\(es\) env\.preprod does not state/],
    [[...WIRED, { type: "d1", name: "OTHER", id: "d-pre" }], /binding "OTHER" is a D1 database the live config does not bind under that name/],
    [[...WIRED, { type: "secrets_store_secret", name: "S" }], /is of kind "secrets_store_secret", which check-bindings cannot tie/],
  ];
  for (const [bindings, reason] of cases) {
    for (const scene of [{ settings: bindings, serving: WIRED }, { settings: WIRED, serving: bindings }]) {
      const r = await cli(world(scene));
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, reason);
      assert.match(r.out, /reaches beyond preprod — refusing/);
    }
  }
});

test("a public address, a live route, a live Custom Domain and a missing Worker are refused", async () => {
  for (const [scene, reason] of [
    [{ subdomain: { enabled: true, previews_enabled: false } }, /its workers\.dev address is not off/],
    [{ subdomain: { enabled: false, previews_enabled: true } }, /its preview addresses are not off/],
    [{ routes: [{ pattern: "example.com/demo*", script: "demo-preprod" }] }, /route example\.com\/demo\* is not on preprod\.example\.com/],
    [{ domains: [{ hostname: "example.com", service: "demo-preprod", zone_name: "example.com" }] }, /Custom Domain example\.com is not preprod\.example\.com/],
  ]) {
    const r = await cli(world(scene));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, reason);
  }
  const w = world();
  delete w.site.workers["demo-preprod"];
  assert.match((await cli(w)).out, /Worker "demo-preprod": does not exist/);
});

test("what cannot be read is a refusal: a token that sees no zone, a version with no binding list", async () => {
  const blind = await cli(world({ zones: [] }));
  assert.equal(blind.code, 1);
  assert.match(blind.out, /the token sees no zone/);
  const w = world();
  delete w.site.workers["demo-preprod"].versions[0].resources;
  const unlisted = await cli(w);
  assert.equal(unlisted.code, 1);
  assert.match(unlisted.out, /lists no bindings/);
});

test("release-gate refuses a commit whose pre-prod Worker is wired to live", async () => {
  const w = world({ settings: swap("DB", { id: "d-live", database_id: "d-live" }) });
  w.local.github.onBranch = [SHA_A];
  w.local.github.deployments = [{ id: 1, sha: SHA_A, environment: "preprod", created_at: "2026-12-30T00:00:00Z", statuses: [{ state: "success", created_at: "2026-12-30T00:01:00Z" }] }];
  const r = await cli(w, ["release-gate", "--repo", "owner/demo", "--sha", SHA_A]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ Worker "demo-preprod": binding "DB" is wired to database "demo", not "demo-preprod"/);
  assert.match(r.out, /may NOT be released/);
});
