// check-access: judgements over the account's Access apps and policies as plain data.
// The pre-prod cases start from a recorded Access app and policy; the production cases
// run on the whole live layout as it was recorded (fixtures/cloudflare-recorded.json).
// What they show is how the check reads a layout, not how Cloudflare enforces one.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  admitsOneNamedToken, admitsOnlyTokens, checkProductionAccess, destinationCovers, inspectHostAccess, resolveApp, tokenExpiry,
} from "../skills/portfolio-app/scripts/lib/check-access.mjs";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { ACCOUNT, DEPLOY_TOKEN, DOMAIN } from "./helpers.mjs";
import {
  PREPROD_HOST, accessApp, preprodFetch, preprodRun, preprodWorld, recorded, serviceAuthPolicy, serviceToken, signInPolicy, wholeHostApp,
} from "./preprod-helpers.mjs";

const POLICY = "portfolio-app sign-in";
const inspect = (apps, { tokens = [] } = {}) => inspectHostAccess(apps, [signInPolicy()], { host: PREPROD_HOST, policyName: POLICY, serviceTokens: tokens });

test("one app over the whole host, with the sign-in policy and nothing else, is sound", () => {
  const found = inspect([wholeHostApp()]);
  assert.deepEqual(found.problems, []);
  assert.equal(found.app.name, "preprod (all apps)");
  assert.equal(found.serviceAuth, null);
});

test("no app on the host is a problem that names the command which plans it", () => {
  const found = inspect([recorded.accessApp]);
  assert.equal(found.app, null);
  assert.match(found.problems[0], /no Access app guards the whole of preprod\.example\.com.*bootstrap-site --env preprod/);
});

test("a second app on any path of the host is refused, whatever its policy", () => {
  const second = accessApp({ id: "app-2", name: "demo (preprod)", uris: [`${PREPROD_HOST}/demo`, `${PREPROD_HOST}/demo/*`], policies: [{ ...signInPolicy(), precedence: 1 }] });
  const found = inspect([wholeHostApp(), second]);
  assert.equal(found.problems.length, 1);
  assert.match(found.problems[0], /"demo \(preprod\)" holds preprod\.example\.com\/demo \+ preprod\.example\.com\/demo\/\*/);
});

test("a Bypass policy, or a second Allow policy, on the whole-host app is refused", () => {
  const bypass = { id: "pol-public", name: "portfolio-app public", decision: "bypass", include: [{ everyone: {} }], reusable: true, precedence: 2 };
  assert.match(inspect([wholeHostApp([bypass])]).problems[0], /Bypass policy "portfolio-app public"/);
  const allow = { id: "pol-guests", name: "Guests", decision: "allow", include: [{ email_domain: { domain: "example.org" } }], reusable: true, precedence: 2 };
  assert.match(inspect([wholeHostApp([allow])]).problems[0], /second Allow policy, "Guests"/);
});

test("the whole-host app must carry the reusable sign-in policy by that name", () => {
  const other = accessApp({ id: "app-preprod", name: "preprod (all apps)", uris: [PREPROD_HOST], policies: [{ ...signInPolicy(), name: "Somebody else", precedence: 1 }] });
  assert.ok(inspect([other]).problems.some((p) => /not attached to the reusable Allow policy "portfolio-app sign-in"/.test(p)));
});

test("two apps holding the bare host, or one holding more than the host, are refused", () => {
  assert.match(inspect([wholeHostApp(), { ...wholeHostApp(), id: "app-dup", name: "copy" }]).problems[0], /2 Access apps hold preprod\.example\.com/);
  const wide = accessApp({ id: "app-preprod", name: "preprod (all apps)", uris: [PREPROD_HOST, `${DOMAIN}/demo`], policies: [{ ...signInPolicy(), precedence: 1 }] });
  assert.match(inspect([wide]).problems[0], /holds preprod\.example\.com and nothing else/);
});

test("a Service Auth policy passes only when it admits the one named token and nothing else", () => {
  const withService = (policy) => [wholeHostApp([{ ...policy, precedence: 2 }])];
  const good = inspect(withService(serviceAuthPolicy("tok-1")), { tokens: [serviceToken()] });
  assert.deepEqual(good.problems, []);
  assert.equal(good.serviceAuth.name, "portfolio-app preprod-checks");

  const otherToken = inspect(withService(serviceAuthPolicy("tok-9")), { tokens: [serviceToken(), serviceToken({ id: "tok-9", name: "someone-else" })] });
  assert.match(otherToken.problems[0], /admits something other than the service token "preprod-checks"/);
  const anyToken = inspect(withService(serviceAuthPolicy("tok-1", { include: [{ any_valid_service_token: {} }] })), { tokens: [serviceToken()] });
  assert.equal(anyToken.problems.length, 1);
  const everyone = inspect(withService(serviceAuthPolicy("tok-1", { include: [{ service_token: { token_id: "tok-1" } }, { everyone: {} }] })), { tokens: [serviceToken()] });
  assert.equal(everyone.problems.length, 1);
});

test("when the list read does not show the named token, a Service Auth policy is judged by its shape alone, and the note says so", () => {
  // The deploy token: Cloudflare answers its read of the service tokens with 200 and an empty list.
  const withService = (policy) => [wholeHostApp([{ ...policy, precedence: 2 }])];
  for (const tokens of [[], [serviceToken({ id: "tok-9", name: "someone-else" })]]) {
    const shaped = inspect(withService(serviceAuthPolicy("tok-1")), { tokens });
    assert.deepEqual(shaped.problems, []);
    assert.equal(shaped.serviceAuth.name, "portfolio-app preprod-checks");
    assert.equal(shaped.notes.length, 1);
    assert.match(shaped.notes[0], /does not show "preprod-checks", so which token it admits was not checked with this credential: bootstrap-site --env preprod checks it/);

    const refused = {
      "a second token": { include: [{ service_token: { token_id: "tok-1" } }, { service_token: { token_id: "tok-2" } }] },
      "everyone beside the token": { include: [{ service_token: { token_id: "tok-1" } }, { everyone: {} }] },
      "everyone alone": { include: [{ everyone: {} }] },
      "any valid token": { include: [{ any_valid_service_token: {} }] },
      "a rule with a second key": { include: [{ service_token: { token_id: "tok-1" }, everyone: {} }] },
      "no token id": { include: [{ service_token: {} }] },
      "no include": { include: [] },
      "a require": { require: [{ everyone: {} }] },
      "an exclude": { exclude: [{ everyone: {} }] },
    };
    for (const [what, over] of Object.entries(refused)) {
      const found = inspect(withService(serviceAuthPolicy("tok-1", over)), { tokens });
      assert.equal(found.problems.length, 1, what);
      assert.match(found.problems[0], /does not admit one single service token and nothing else .*only its shape was checked/, what);
      assert.deepEqual(found.notes, [], what);
    }
  }
});

test("a list that shows the named token under another id than the policy's is refused, as before", () => {
  const found = inspect([wholeHostApp([{ ...serviceAuthPolicy("tok-9"), precedence: 2 }])], { tokens: [serviceToken()] });
  assert.equal(found.problems.length, 1);
  assert.match(found.problems[0], /admits something other than the service token "preprod-checks"/);
  assert.deepEqual(found.notes, []);
});

test("a list from a credential that sees every token is taken at its word: a token missing from it is a problem", () => {
  const found = inspectHostAccess([wholeHostApp([{ ...serviceAuthPolicy(), precedence: 2 }])], [signInPolicy()], { host: PREPROD_HOST, policyName: POLICY, serviceTokens: [], tokensComplete: true });
  assert.match(found.problems[0], /admits something other than the service token "preprod-checks"/);
});

test("when the service tokens cannot be read, a Service Auth policy is noted as unchecked, not passed as checked", () => {
  const found = inspectHostAccess([wholeHostApp([{ ...serviceAuthPolicy(), precedence: 2 }])], [signInPolicy()], { host: PREPROD_HOST, policyName: POLICY, serviceTokens: null });
  assert.deepEqual(found.problems, []);
  assert.match(found.notes[0], /which token it admits was not checked/);
  const open = inspectHostAccess([wholeHostApp([{ ...serviceAuthPolicy("tok-1", { include: [{ any_valid_service_token: {} }] }), precedence: 2 }])], [signInPolicy()], { host: PREPROD_HOST, policyName: POLICY, serviceTokens: null, tokensComplete: true });
  assert.equal(open.problems.length, 1);
});

test("a wildcard app that lets anyone in over the host is refused; one that asks for sign-in is noted", () => {
  const wildcard = (decision) => accessApp({ id: "app-w", name: "everything", uris: [`*.${DOMAIN}`], policies: [{ id: "p", name: "p", decision, precedence: 1 }] });
  assert.match(inspect([wholeHostApp(), wildcard("bypass")]).problems[0], /lets anyone into \[\*\.example\.com\]/);
  const allow = inspect([wholeHostApp(), wildcard("allow")]);
  assert.deepEqual(allow.problems, []);
  assert.equal(allow.notes.length, 1);
});

test("admitsOnlyTokens and tokenExpiry", () => {
  assert.equal(admitsOnlyTokens(serviceAuthPolicy("t"), ["t"]), true);
  assert.equal(admitsOnlyTokens(serviceAuthPolicy("t", { decision: "allow" }), ["t"]), false);
  assert.equal(admitsOnlyTokens(serviceAuthPolicy("t", { include: [] }), ["t"]), false);
  assert.equal(admitsOnlyTokens(serviceAuthPolicy("t", { require: [{ everyone: {} }] }), ["t"]), false);
  assert.equal(admitsOneNamedToken(serviceAuthPolicy("t")), true);
  assert.equal(admitsOneNamedToken(serviceAuthPolicy("t", { decision: "allow" })), false);
  assert.equal(tokenExpiry(serviceToken()), null);
  assert.equal(tokenExpiry({ name: "preprod-checks" }), null);
  assert.match(tokenExpiry(serviceToken({ duration: "8760h", expires_at: "2027-12-28T00:00:00Z" })), /EXPIRES at 2027-12-28T00:00:00Z \(duration 8760h\)/);
});

// --- Production: the three rules, on the live layout as recorded ---------------------------

const layout = recorded.accessLayout;
const production = (opts) => checkProductionAccess(layout, [], { domain: DOMAIN, ...opts });

test("destinationCovers and resolveApp: exact beats longest, a parent covers its children, /* does not cover the parent", () => {
  assert.equal(destinationCovers("example.com/quiz/*", "example.com/quiz"), false);
  assert.equal(destinationCovers("example.com/quiz/*", "example.com/quiz/play"), true);
  assert.equal(destinationCovers("example.com/quiz", "example.com/quiz/play"), true);
  assert.equal(destinationCovers("example.com/quiz", "example.com/quizzes"), false);
  assert.equal(destinationCovers("preprod.example.com", "preprod.example.com/anything"), true);
  assert.equal(resolveApp(layout, "example.com/quiz").app.name, "Quiz Room (public)");
  assert.equal(resolveApp(layout, "example.com/quiz/play").uri, "example.com/quiz/*");
  assert.equal(resolveApp(layout, "example.com/quiz/view").app.name, "Quiz Room (public)");
  assert.equal(resolveApp(layout, "example.com/nothing-here"), null);
});

test("the recorded live layout passes for each app, when the app names as public exactly what its Bypass app holds", () => {
  // The arguments were read off the recorded layout, not taken from each app's access_check.py:
  // this shows the rules accept today's layout, not that they equal those scripts.
  const quiz = production({ scope: "/quiz", protectedPaths: ["/quiz/play", "/quiz/api/portfolio-app-verify"],
    publicDestinations: ["/quiz", "/quiz/view", "/quiz/view.txt", "/quiz/index.txt", "/quiz/_next/*", "/quiz/api/public/*"] });
  assert.deepEqual(quiz.problems, []);
  const graph = production({ scope: "/graph", protectedPaths: ["/graph/signin", "/graph/api/portfolio-app-verify"],
    publicDestinations: ["/graph", "/graph/*", "/graph/public", "/graph/public.txt", "/graph/_next/*", "/graph/icons/*", "/graph/manifest.webmanifest", "/graph/api/public/*"] });
  assert.deepEqual(graph.problems, []);
  const timeTrack = production({ scope: "/time-track", protectedPaths: ["/time-track/portfolio-app-verify"], publicDestinations: ["/time-track", "/time-track/_next/*"] });
  assert.deepEqual(timeTrack.problems, []);
  const sandbox = production({ scope: "/sandbox/chief-of-staff", protectedPaths: ["/sandbox/chief-of-staff", "/sandbox/chief-of-staff/portfolio-app-verify"] });
  assert.deepEqual(sandbox.problems, []);
});

test("a protected path that resolves to a Bypass app, or to no app, is refused", () => {
  const open = production({ scope: "/quiz", protectedPaths: ["/quiz/view"], publicDestinations: ["/quiz", "/quiz/view", "/quiz/view.txt", "/quiz/index.txt", "/quiz/_next/*", "/quiz/api/public/*"] });
  assert.match(open.problems[0], /example\.com\/quiz\/view resolves to "Quiz Room \(public\)".*Bypass policy: anyone can reach it/);
  const uncovered = production({ scope: "/elections", protectedPaths: ["/elections"] });
  assert.match(uncovered.problems[0], /covered by no Access app: anyone can reach it/);
});

test("a Bypass app holding more under the app's path than the app named is refused", () => {
  const drifted = production({ scope: "/quiz", protectedPaths: ["/quiz/play"], publicDestinations: ["/quiz", "/quiz/view", "/quiz/_next/*"] });
  assert.equal(drifted.ok, false);
  assert.match(drifted.problems.at(-1), /Bypass app "Quiz Room \(public\)" reaches \/quiz and holds .*example\.com\/quiz\/api\/public\/\*/);
});

test("an app for everyone passes only when no Access app reaches its path", () => {
  assert.deepEqual(production({ scope: "/elections", isPublic: true }).problems, []);
  assert.match(production({ scope: "/quiz", isPublic: true }).problems[0], /reaches \/quiz: an app for everyone has no Access app on its path/);
});

// --- CLI ---------------------------------------------------------------------------

async function cli(world, argv, env = { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }) {
  const http = preprodFetch(world.site);
  const proc = preprodRun(world.local);
  const out = [];
  const code = await main(argv, { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => out.push(l), env });
  return { code, out: out.join("\n"), http, proc };
}

test("cli check-access --env preprod: exit 0 with the app, 1 without, reading only, with the deploy token from the job's environment", async () => {
  const ready = await cli(preprodWorld(), ["check-access", "--env", "preprod", "--domain", DOMAIN]);
  assert.equal(ready.code, 0, ready.out);
  assert.match(ready.out, /✓ Access app "preprod \(all apps\)" guards the whole of preprod\.example\.com/);
  assert.match(ready.out, /no service token is attached/);
  assert.ok(ready.http.calls.every((c) => c.method === "GET" && c.token === "deploy"));
  assert.deepEqual(ready.proc.calls, [], "neither the keychain nor the config file is read in a deploy job");

  const missing = await cli(preprodWorld({ siteReady: false }), ["check-access", "--env", "preprod", "--domain", DOMAIN]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /is NOT safely behind sign-in — refusing/);
});

test("cli check-access --env preprod reports the token that never expires, and warns about one that does", async () => {
  const world = preprodWorld();
  world.site.serviceTokens.push(serviceToken());
  world.site.apps = [wholeHostApp([{ ...serviceAuthPolicy(), precedence: 2 }])];
  const forever = await cli(world, ["check-access", "--env", "preprod", "--domain", DOMAIN]);
  assert.equal(forever.code, 0, forever.out);
  assert.match(forever.out, /✓ service token "preprod-checks" may pass it for machine checks; it never expires/);
  world.site.serviceTokens[0] = serviceToken({ duration: "8760h", expires_at: "2027-12-28T00:00:00Z" });
  const expiring = await cli(world, ["check-access", "--env", "preprod", "--domain", DOMAIN]);
  assert.equal(expiring.code, 0);
  assert.match(expiring.out, /! service token "preprod-checks".*EXPIRES at 2027-12-28/);
});

test("cli check-access --env preprod passes, with the note, when the deploy token's list of service tokens is empty", async () => {
  const world = preprodWorld();
  world.site.apps = [wholeHostApp([{ ...serviceAuthPolicy(), precedence: 2 }])];
  const shaped = await cli(world, ["check-access", "--env", "preprod", "--domain", DOMAIN]);
  assert.equal(shaped.code, 0, shaped.out);
  assert.match(shaped.out, /· Access app "preprod \(all apps\)" has the Service Auth policy "portfolio-app preprod-checks".*was not checked with this credential: bootstrap-site --env preprod checks it/);
  assert.match(shaped.out, /· a Service Auth policy is attached; the deploy token cannot see which service token it admits/);
  assert.doesNotMatch(shaped.out, /no service token is attached/);

  world.site.apps = [wholeHostApp([{ ...serviceAuthPolicy("tok-1", { include: [{ any_valid_service_token: {} }] }), precedence: 2 }])];
  const open = await cli(world, ["check-access", "--env", "preprod", "--domain", DOMAIN]);
  assert.equal(open.code, 1);
  assert.match(open.out, /✗ Service Auth policy "portfolio-app preprod-checks" on "preprod \(all apps\)" does not admit one single service token and nothing else/);
});

test("cli check-access --env production applies the three rules to one app's path", async () => {
  const world = preprodWorld();
  world.site.apps = layout;
  const args = ["check-access", "--env", "production", "--domain", DOMAIN, "--path", "/time-track"];
  const good = await cli(world, [...args, "--protected-path", "/time-track/portfolio-app-verify", "--public-path", "/time-track", "--public-path", "/time-track/_next/*"]);
  assert.equal(good.code, 0, good.out);
  const drift = await cli(world, [...args, "--protected-path", "/time-track/portfolio-app-verify", "--public-path", "/time-track"]);
  assert.equal(drift.code, 1);
  assert.match(drift.out, /Bypass app "time-track \(public\)" reaches \/time-track and holds example\.com\/time-track\/_next\/\*/);
  const usage = await cli(world, ["check-access", "--domain", DOMAIN]);
  assert.equal(usage.code, 2);
});

test("cli check-access --env production refuses a second --path instead of leaving it unchecked", async () => {
  const world = preprodWorld();
  world.site.apps = layout;
  const r = await cli(world, ["check-access", "--env", "production", "--domain", DOMAIN, "--path", "/elections", "--path", "/quiz", "--public"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /check-access --env production takes one --path, not 2 \(\/elections, \/quiz\)/);
  assert.deepEqual(r.http.calls, []);
});
