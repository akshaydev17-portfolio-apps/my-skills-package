// keys renew, against stand-ins for Cloudflare, gh and the keychain. No key here was made by
// Cloudflare; the answers follow its API schema, read 2026-12-30. Only a real run shows that a
// key-making key may set the date of and roll keys that hold what it does not.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { newEnd, parseKeys } from "../skills/portfolio-app/scripts/lib/keys-renew.mjs";
import { readHidden } from "../skills/portfolio-app/scripts/lib/prompt.mjs";
import { ACCOUNT, config } from "./helpers.mjs";

const NOW = Date.parse("2027-12-27T10:00:00Z");
const MAKER = "cfat_maker-value-0000000000000000";
const LIVE = "live-deploy-token-value-000000000000";
const DATA_ENTRY = "cloudflare-preprod-data-token";
const GROUPS = [
  { id: "g-tokens", name: "Account API Tokens Write", is_selectable: true },
  { id: "g-d1", name: "D1 Write", is_selectable: true },
  { id: "g-scripts", name: "Workers Scripts Write", is_selectable: false },
  { id: "g-editor", name: "Workers Editor", is_selectable: false },
];
const settings = {
  githubOwner: "owner",
  keys: {
    "preprod-demo": { repos: ["demo"], environment: "preprod" },
    "preprod-site-shell": { repos: ["site-themes"], environment: "preprod" },
    "preprod-data": { repos: ["demo"], environment: "preprod-data" },
  },
};

const token = (id, name, group, over = {}) => ({
  id, name, status: "active", expires_on: "2028-01-01T00:00:00Z",
  policies: [{ id: `p-${id}`, effect: "allow", resources: { [`res.${id}`]: "*" }, permission_groups: [{ id: group }] }], ...over,
});

function world({ maker = {} } = {}) {
  return {
    tokens: [
      token("t-data", "preprod-data", "g-d1"),
      token("t-demo", "preprod-demo", "g-editor"),
      token("t-shell", "preprod-site-shell", "g-editor"),
      token("t-live", "deploy", "g-scripts"),
      token("t-maker", "key-maker", "g-tokens", { expires_on: "2027-12-28T00:00:00Z", condition: { request_ip: { in: ["192.0.2.7/32"] } }, ...maker }),
    ],
    values: new Map([[MAKER, "t-maker"]]),
    environments: { "owner/demo": ["preprod", "preprod-data"], "owner/site-themes": ["preprod"] },
    secrets: {},
    keychain: { [DATA_ENTRY]: "old-data-value", "cloudflare-preprod-token-demo": "old-demo-value", "cloudflare-deploy-token": LIVE },
    calls: [], commands: [], rolls: 0, fail: {},
  };
}

function fetchFor(w) {
  return async (url, init) => {
    const path = new URL(url).pathname.replace(`/client/v4/accounts/${ACCOUNT}/`, "");
    const bearer = init.headers.Authorization.slice("Bearer ".length);
    const caller = w.values.get(bearer);
    const call = `${init.method} ${path}`;
    w.calls.push({ call, caller, body: init.body && JSON.parse(init.body) });
    const answer = (result, status = 200) => ({ ok: status < 300, status, json: async () => (status < 300
      ? { success: true, result, result_info: { page: 1, total_pages: 1 } }
      : { success: false, errors: [{ code: 10000, message: `refused ${bearer}` }] }) });
    if (!caller || w.fail[call]) return answer(null, typeof w.fail[call] === "number" ? w.fail[call] : 403);
    const found = (id) => w.tokens.find((t) => t.id === id);
    if (path === "tokens/verify") {
      const t = found(caller);
      return answer({ id: t.id, status: t.status, expires_on: t.expires_on });
    }
    assert.equal(caller, "t-maker", "only the key-making key manages keys");
    if (path === "tokens/permission_groups") return answer(GROUPS);
    if (path === "tokens") return answer(w.tokens.map(({ id, name }) => ({ id, name })));
    const [, id, roll] = /^tokens\/([^/]+)(\/value)?$/.exec(path);
    if (init.method === "GET") return answer(structuredClone(found(id)));
    if (init.method === "DELETE") {
      w.tokens = w.tokens.filter((t) => t.id !== id);
      return answer({ id });
    }
    if (roll) {
      for (const [value, owner] of w.values) if (owner === id) w.values.delete(value);
      const value = `cfat_rolled-${++w.rolls}-${id}-000000000000`;
      w.values.set(value, id);
      w.afterRoll?.(found(id));
      return answer(value);
    }
    Object.assign(found(id), JSON.parse(init.body), { policies: JSON.parse(init.body).policies.map((p) => ({ id: "p-new", ...p })) });
    return answer(found(id));
  };
}

function runFor(w) {
  return (cmd, args, { input } = {}) => {
    w.commands.push({ cmd, args, input });
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const no = (stderr) => ({ code: 1, stdout: "", stderr });
    if (cmd === "git") return no("not a git repository");
    if (cmd === "gh" && args[0] === "api") {
      const [, repo, environment] = /^repos\/(.+)\/environments\/(.+)$/.exec(args[1]);
      return w.environments[repo]?.includes(environment) ? ok("{}") : no("HTTP 404");
    }
    if (cmd === "gh" && args[1] === "list") return ok("[]");
    if (cmd === "gh" && args[1] === "set") {
      const [, , name, , repo, , environment] = args;
      if (w.fail[`secret ${repo}`]) return no("HTTP 403");
      w.secrets[`${repo}/${environment}/${name}`] = input;
      return ok();
    }
    if (args[0] === "-i") {
      const [, account, value] = / -a (\S+) -w (\S+)\n$/.exec(input);
      w.keychain[account] = value;
      return ok();
    }
    const account = args[args.indexOf("-a") + 1];
    if (args[0] === "find-generic-password") return account in w.keychain ? ok(w.keychain[account]) : no("not found");
    delete w.keychain[account];
    return ok();
  };
}

async function renew(w, { paste = MAKER, keys = settings, argv } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "portfolio-app-keys-"));
  const paths = { config: join(dir, "config.json"), keys: join(dir, "key-watch.json") };
  writeFileSync(paths.config, JSON.stringify(config));
  writeFileSync(paths.keys, JSON.stringify(keys));
  const out = [];
  let asked = 0;
  const code = await main(argv ?? ["keys", "renew", "--config", paths.config, "--keys", paths.keys], {
    fetch: fetchFor(w), run: runFor(w), log: (l) => out.push(l), error: (l) => out.push(l), env: {},
    now: () => NOW, sleep: async () => {}, prompt: async () => { asked += 1; return paste; },
  });
  const text = out.join("\n");
  for (const value of [...w.values.keys(), paste, LIVE, ACCOUNT]) assert.ok(!text.includes(value), "no key or account id is printed");
  for (const c of w.commands) for (const value of [...w.values.keys(), MAKER]) assert.ok(!c.args.join(" ").includes(value), "no key is an argument");
  return { code, out: text, asked };
}

const writes = (w) => w.calls.filter((c) => !c.call.startsWith("GET "));
const touched = (w) => writes(w).map((c) => c.call);
const exists = (w, id) => w.tokens.some((t) => t.id === id);

test("every pre-prod key is re-dated, rolled, verified and written, one first and the data token last; live's is not touched", async () => {
  const w = world();
  const r = await renew(w);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(touched(w), [
    "PUT tokens/t-shell", "PUT tokens/t-shell/value", "PUT tokens/t-demo", "PUT tokens/t-demo/value",
    "PUT tokens/t-data", "PUT tokens/t-data/value", "DELETE tokens/t-maker",
  ]);
  assert.ok(w.tokens.filter((t) => t.name.startsWith("preprod-")).every((t) => t.expires_on === "2029-01-01T00:00:00Z"), "a year after the old date");
  const value = (id) => [...w.values].find(([, owner]) => owner === id)[0];
  assert.deepEqual(w.secrets, {
    "owner/site-themes/preprod/CLOUDFLARE_API_TOKEN": value("t-shell"),
    "owner/demo/preprod/CLOUDFLARE_API_TOKEN": value("t-demo"),
    "owner/demo/preprod-data/CLOUDFLARE_API_TOKEN": value("t-data"),
  });
  assert.equal(w.keychain[DATA_ENTRY], value("t-data"));
  assert.ok(!("cloudflare-preprod-token-demo" in w.keychain), "the dead per-app entry is gone");
  assert.equal(w.keychain["cloudflare-deploy-token"], LIVE);
  // The watch's rule: each new value verifies from here right after its own roll.
  const after = w.calls.map((c) => `${c.call} ${c.caller}`);
  for (const id of ["t-shell", "t-demo", "t-data"]) {
    assert.equal(after[after.indexOf(`PUT tokens/${id}/value t-maker`) + 1], `GET tokens/verify ${id}`);
  }
  assert.match(r.out, /The key-making key may select 2 of 4 permission groups, among them Account API Tokens Write, D1 Write\./);
  assert.match(r.out, /Of the 2 permission groups the pre-prod keys hold, 1 are not among those it may select\./);
  assert.ok(r.out.indexOf("The key-making key may select") < r.out.indexOf("OK preprod-site-shell"));
  assert.match(r.out, /OK the key-making key is deleted/);
});

test("the first key must prove its end date and scope: otherwise no other is touched and nothing is written", async () => {
  for (const [change, what] of [
    [(t) => { t.expires_on = undefined; }, /its end date is none/],
    [(t) => { t.policies[0].resources = { "com.cloudflare.api.account.x": "*" }; }, /permissions, resources or conditions are not what they were/],
  ]) {
    const w = world();
    w.afterRoll = change;
    const r = await renew(w);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /NOT OK preprod-site-shell: rolled, but not as expected/);
    assert.match(r.out, what);
    assert.match(r.out, /NOT DONE preprod-demo/);
    assert.deepEqual(w.secrets, {});
    assert.equal(w.rolls, 1);
    assert.ok(!exists(w, "t-maker"), "deleted however the run ends");
  }
});

test("a run that failed at GitHub is run again with a new key and ends right", async () => {
  const w = world();
  w.fail["secret owner/demo"] = true;
  const first = await renew(w);
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /NOT OK preprod-demo: rolled and checked, but not written everywhere/);
  assert.match(first.out, /NOT DONE preprod-data/);
  assert.match(first.out, /make a new key-making key/);

  w.fail = {};
  w.tokens.push(token("t-maker", "key-maker", "g-tokens", { expires_on: "2027-12-28T00:00:00Z", condition: { request_ip: { in: ["192.0.2.7/32"] } } }));
  w.values.set(MAKER, "t-maker");
  const again = await renew(w);
  assert.equal(again.code, 0, again.out);
  assert.equal(Object.keys(w.secrets).length, 3);
  assert.ok(w.tokens.filter((t) => t.name.startsWith("preprod-")).every((t) => t.expires_on === "2029-01-01T00:00:00Z"));
});

test("a key-making key that lives too long or from anywhere rolls nothing and is deleted", async () => {
  for (const [maker, what] of [
    [{ expires_on: undefined }, /it has no end date/],
    [{ expires_on: "2028-03-01T00:00:00Z" }, /not by tomorrow/],
    [{ condition: undefined }, /not limited to an address/],
  ]) {
    const w = world({ maker });
    const r = await renew(w);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, what);
    assert.deepEqual(touched(w), ["DELETE tokens/t-maker"]);
  }
});

test("another key pasted by mistake is left alone", async () => {
  const w = world();
  w.tokens.find((t) => t.id === "t-maker").policies[0].permission_groups.push({ id: "g-d1" });
  const r = await renew(w);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not a key-making key/);
  assert.deepEqual(touched(w), []);
  assert.ok(exists(w, "t-maker"));
});

test("a pasted key that could not be checked is not called the wrong key, and the owner is told to delete it", async () => {
  for (const call of ["GET tokens/verify", "GET tokens/t-maker"]) {
    for (const status of [429, 500]) {
      const w = world();
      w.fail[call] = status;
      const r = await renew(w);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /could not be checked .*It was NOT deleted.*Delete it now: https:\/\/dash\.cloudflare\.com/);
      assert.doesNotMatch(r.out, /not the key-making key|did not accept/);
      assert.deepEqual(touched(w), []);
    }
  }
});

test("when the permission groups cannot be read, nothing is rolled and the key-making key is still deleted", async () => {
  const w = world();
  for (const p of w.tokens.find((t) => t.id === "t-maker").policies) p.permission_groups[0].name = "Account API Tokens Write";
  w.fail["GET tokens/permission_groups"] = 500;
  const r = await renew(w);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /may select could not be read/);
  assert.deepEqual(touched(w), ["DELETE tokens/t-maker"]);
});

test("a pasted key that is refused or malformed is not deleted, and the owner is told to delete it", async () => {
  for (const { status, paste } of [{ status: 401 }, { status: 403 }, { paste: `"${MAKER}"` }]) {
    const w = world();
    if (status) w.fail["GET tokens/verify"] = status;
    const r = await renew(w, { paste });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Nothing was changed\. If that was the key-making key, delete it now: https:\/\/dash\.cloudflare\.com/);
    assert.deepEqual(touched(w), []);
  }
});

test("a failed delete is said, and the run fails", async () => {
  const w = world();
  w.fail["DELETE tokens/t-maker"] = true;
  const r = await renew(w);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /NOT OK the key-making key was NOT deleted .*Delete it now: https:\/\/dash\.cloudflare\.com/s);
});

test("a key the settings file does not place, or a disabled one, stops the run before any roll", async () => {
  for (const change of [
    (w) => w.tokens.push(token("t-new", "preprod-new", "g-editor")),
    (w) => { w.tokens.find((t) => t.id === "t-data").status = "disabled"; },
    (w) => w.tokens.push(token("t-twin", "preprod-demo", "g-editor")),
  ]) {
    const w = world();
    change(w);
    const r = await renew(w);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /nothing was rolled/);
    assert.deepEqual(touched(w), ["DELETE tokens/t-maker"]);
  }
});

test("a repo that is not ready stops the run before the key is asked for", async () => {
  for (const [keys, what] of [
    [{ ...settings, keys: { ...settings.keys, "preprod-gone": { repos: ["gone"], environment: "preprod" } } }, /owner\/gone has no GitHub environment "preprod"/],
    [{ ...settings, keys: { "preprod-demo": settings.keys["preprod-demo"] } }, /owner\/demo has a "preprod-data" environment/],
  ]) {
    const w = world();
    const r = await renew(w, { keys });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, what);
    assert.equal(r.asked, 0);
    assert.deepEqual(w.calls, []);
  }
});

test("a key given on the command line is refused without being repeated", async () => {
  for (const argv of [["keys", "renew", MAKER], ["keys", "renew", `--token=${MAKER}`], ["keys", MAKER]]) {
    const r = await renew(world(), { argv });
    assert.equal(r.code, 2, r.out);
    assert.equal(r.asked, 0);
  }
  const help = await renew(world(), { argv: ["keys", "renew", "--help"] });
  assert.equal(help.code, 0, help.out);
  assert.match(help.out, /keys renew \[--config <file>\]/);
});

test("the new end date", () => {
  const day = (text) => Date.parse(`${text}T00:00:00Z`);
  assert.equal(newEnd([day("2028-01-01")], NOW), day("2029-01-01"), "a year after the date they end now");
  assert.equal(newEnd([day("2026-01-01")], NOW), day("2028-12-27"), "long overdue: a year from today");
  assert.equal(newEnd([day("2029-01-01")], NOW), day("2028-12-27"), "already renewed: never two years");
  assert.equal(newEnd([], NOW), day("2028-12-27"));
});

test("the settings file places the data token in preprod-data and every other key in preprod", () => {
  assert.throws(() => parseKeys(JSON.stringify({ githubOwner: "o", keys: { "preprod-data": { repos: ["a"], environment: "preprod" } } }), "f"), /"preprod-data"/);
  assert.throws(() => parseKeys(JSON.stringify({ githubOwner: "o", keys: { deploy: { repos: ["a"], environment: "preprod" } } }), "f"), /"deploy"/);
});

test("the settings file gives a repo to one app key only", () => {
  const app = (repos) => ({ repos, environment: "preprod" });
  const keys = { "preprod-a": app(["one"]), "preprod-b": app(["One"]) };
  assert.throws(() => parseKeys(JSON.stringify({ githubOwner: "o", keys }), "f"), /"preprod-a" and "keys"\."preprod-b" both list "one"/);
});

test("the prompt echoes nothing, and refuses what is not a terminal", async () => {
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: [], setRawMode(on) { this.raw.push(on); }, setEncoding() {}, resume() {}, pause() {} });
  let shown = "";
  const answer = readHidden("Paste: ", { input, output: { write: (t) => { shown += t; } } });
  input.emit("data", "cfat_abX");
  input.emit("data", "\u007fc\r");
  assert.equal(await answer, "cfat_abc");
  assert.equal(shown, "Paste: \n");
  assert.deepEqual(input.raw, [true, false]);
  await assert.rejects(readHidden("Paste: ", { input: new EventEmitter() }), /in a terminal/);
});
