// Stubs for the pre-prod commands. They extend the stubs in helpers.mjs (left as they are,
// because the pinned no-env transcripts were recorded with them) with the API areas pre-prod
// adds, and answer in the shapes saved in fixtures/cloudflare-recorded.json.
//
// A stub answers what the code asks; it does not show that Cloudflare, GitHub or wrangler
// would answer the same to a write. The pull request lists every such call.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT, DEPLOY_TOKEN, DOMAIN, SETUP_TOKEN, fakeFetch, fakeRun } from "./helpers.mjs";
import { answerWorkers, recordedBody } from "./workers-fake.mjs";

export const recorded = JSON.parse(readFileSync(new URL("./fixtures/cloudflare-recorded.json", import.meta.url), "utf8"));
export const fixtureText = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
export const PREPROD_HOST = `preprod.${DOMAIN}`;
export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
/** The two kinds of pre-prod token bootstrap hands to GitHub; no call of the tool is made with either. */
export const PREPROD_TOKEN = "preprod-deploy-token-value";
export const DATA_TOKEN = "preprod-data-token-value";

const clone = (value) => JSON.parse(JSON.stringify(value));
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), json: async () => body });
const okBody = (result) => ({ result, success: true, errors: [], messages: [] });

/** The reusable sign-in policy, as recorded. */
export const signInPolicy = () => clone(recorded.accessPolicy);

/** A recorded Access app, re-pointed: the recorded record with other destinations and policies. */
export function accessApp({ id, name, uris, policies }) {
  return { ...clone(recorded.accessApp), id, uid: id, name, domain: uris[0], self_hosted_domains: uris, destinations: uris.map((uri) => ({ type: "public", uri })), policies };
}

/** The whole-host sign-in app, with the recorded sign-in policy inline as Cloudflare lists it. */
export const wholeHostApp = (extraPolicies = []) => accessApp({
  id: "app-preprod", name: "preprod (all apps)", uris: [PREPROD_HOST],
  policies: [{ ...signInPolicy(), precedence: 1 }, ...extraPolicies],
});

/** NOT recorded (see the fixture's `notRecorded`): a service token as the API reference lists one. */
export const serviceToken = (over = {}) => ({ id: "tok-1", name: "preprod-checks", client_id: "client-id.access", duration: "forever", ...over });
/** NOT recorded: a Service Auth policy as the API reference describes it. */
export const serviceAuthPolicy = (tokenId = "tok-1", over = {}) => ({
  id: "pol-service", name: "portfolio-app preprod-checks", decision: "non_identity", include: [{ service_token: { token_id: tokenId } }], exclude: [], require: [], reusable: true, ...over,
});

/** One version of a Worker in the recorded shape, tagged with a commit when `tag` is given. */
export function workerVersion(id, tag = null, number = 1) {
  const version = clone(recorded.version.result);
  // The recording predates check-bindings and holds no `resources`: the empty list is the API schema's shape.
  return { ...version, id, number, resources: { bindings: [] }, annotations: { ...(tag ? { "workers/tag": tag, "workers/message": tag } : {}), "workers/triggered_by": "version_upload" } };
}

/** A Worker whose versions are given newest first; the first one is deployed unless `deployed` names another. */
export function worker(versions, { deployed = versions[0]?.id, secrets = [] } = {}) {
  const deployment = (versionIds) => ({ ...clone(recorded.deployments.result.deployments[0]), id: `dep-${versionIds.join("+")}`, annotations: { "workers/triggered_by": "deployment" },
    versions: versionIds.map((version_id) => ({ version_id, percentage: 100 / versionIds.length })) });
  return { versions, deployments: deployed ? [deployment([].concat(deployed))] : [], secrets: [...secrets] };
}

/** An account where pre-prod is set up for the site (sign-in policy and whole-host app) and nothing exists for any app. */
export function preprodWorld({ siteReady = true } = {}) {
  return {
    site: {
      policies: [signInPolicy()], apps: siteReady ? [wholeHostApp()] : [], serviceTokens: [], d1: [], r2: [], workers: {},
      protected: [], zones: [{ id: "zone-1", name: DOMAIN }], routes: [], scripts: [],
    },
    local: {
      keychain: {
        "cloudflare-setup-token": SETUP_TOKEN, "cloudflare-deploy-token": DEPLOY_TOKEN,
        "cloudflare-preprod-token-demo": PREPROD_TOKEN, "cloudflare-preprod-token-election-atlas": PREPROD_TOKEN,
        "cloudflare-preprod-data-token": DATA_TOKEN,
      },
      remote: "https://github.com/owner/demo.git",
      tracked: [],
      github: { environments: {}, defaultBranch: "main", onBranch: [], deployments: [] },
    },
  };
}

/**
 * helpers.mjs's fake account, plus service tokens, Workers (deployments, versions,
 * secrets), D1 databases by id and D1 bookmarks. It takes the setup token and the deploy token alike
 * and records which one each call carried (`call.token`), so a test can say who did what.
 */
export function preprodFetch(state) {
  const inner = fakeFetch(state);
  const calls = [];
  const base = `/accounts/${ACCOUNT}`;
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const u = new URL(url);
    const bearer = init.headers?.Authorization;
    const token = bearer === `Bearer ${SETUP_TOKEN}` ? "setup" : bearer === `Bearer ${DEPLOY_TOKEN}` ? "deploy" : null;
    const body = init.body ? recordedBody(init.body) : undefined;
    calls.push({ url, method, body, token });
    if (u.hostname !== "api.cloudflare.com") return inner.fetch(url, init);
    if (!token) return json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
    const path = u.pathname.replace("/client/v4", "");
    const denied = (area) => (state.deny ?? []).includes(area) && json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });

    if (path.startsWith(`${base}/access/service_tokens`)) {
      if (denied("service_tokens")) return denied("service_tokens");
      const one = path.slice(`${base}/access/service_tokens`.length).replace(/^\//, "");
      if (!one && method === "GET") return json(200, { ...clone(recorded.serviceTokensEmpty), result: state.serviceTokens });
      if (!one && method === "POST") {
        const created = serviceToken({ id: `tok-${state.serviceTokens.length + 1}`, name: body.name, duration: body.duration });
        state.serviceTokens.push(created);
        return json(200, okBody({ ...created, client_secret: state.clientSecret ?? "client-secret-value-not-for-output" }));
      }
      if (one && method === "DELETE") {
        state.serviceTokens = state.serviceTokens.filter((t) => t.id !== one);
        return json(200, okBody({ id: one }));
      }
    }
    // What check-bindings reads beside the Workers: NOT recorded, the shapes follow Cloudflare's API schema.
    if (path === `${base}/workers/domains` && method === "GET") return json(200, okBody(state.domains ?? []));
    if (path === "/zones" && method === "GET" && !u.searchParams.has("name")) return json(200, { ...okBody(state.zones), result_info: { page: 1, total_pages: 1 } });
    const script = path.match(new RegExp(`^${base}/workers/scripts/([^/]+)/(deployments|versions|secrets|settings)(?:/([^/]+))?$`));
    if (script) {
      const [, name, area, id] = script;
      if (state.workerDeny && token === "deploy") return json(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
      const found = state.workers[decodeURIComponent(name)];
      if (!found) return json(recorded.missingWorker.status, clone(recorded.missingWorker.body));
      const down = () => json(500, { success: false, errors: [{ code: 10001, message: "service temporarily unavailable" }] });
      if (area === "deployments" && method === "GET" && state.deploymentsUnreadable) return down();
      if (area === "deployments" && method === "POST" && (state.refusesDeploy ?? []).includes(name)) return down();
      if (area === "deployments" && method === "GET") return json(200, { ...clone(recorded.deployments), result: { deployments: found.deployments } });
      if (area === "deployments" && method === "POST") {
        const made = { ...clone(recorded.deployments.result.deployments[0]), id: `dep-${found.deployments.length + 1}`, versions: body.versions, annotations: body.annotations };
        found.deployments.unshift(made);
        if (state.blindAfterDeploy) state.deploymentsUnreadable = true;
        return json(200, okBody(made));
      }
      if (area === "versions" && !id && method === "GET" && state.workerLag?.[name]?.versions?.shift() === false) return json(recorded.missingWorker.status, clone(recorded.missingWorker.body));
      if (area === "versions" && !id && method === "GET") return json(200, { ...clone(recorded.versions), result: { items: found.versions } });
      if (area === "versions" && id && method === "GET") {
        const version = found.versions.find((v) => v.id === id);
        return version ? json(200, okBody(version)) : json(404, { success: false, errors: [{ code: 10007, message: "not found" }] });
      }
      if (area === "settings" && method === "GET") return json(200, okBody({ bindings: found.bindings ?? [] }));
      if (area === "secrets" && method === "GET") return json(200, okBody(found.secrets.map((n) => ({ name: n, type: "secret_text" }))));
      if (area === "secrets" && method === "PUT" && state.refusesWorkerSecrets) return json(recorded.missingWorker.status, clone(recorded.missingWorker.body));
      if (area === "secrets" && method === "PUT") {
        found.secrets.push(body.name);
        found.secretValues = { ...found.secretValues, [body.name]: body.text };
        return json(200, okBody({ name: body.name, type: "secret_text" }));
      }
    }
    // Whether a Worker exists, and creating one: asked with the deploy token only.
    const aboutWorker = token === "deploy" ? await answerWorkers(state, method, path, init) : null;
    if (aboutWorker) return aboutWorker;
    const oneD1 = path.match(new RegExp(`^${base}/d1/database/([^/]+)$`));
    if (oneD1 && method === "GET") {
      const db = state.d1.find((d) => d.uuid === oneD1[1]);
      return db ? json(200, { ...clone(recorded.d1), result: { ...clone(recorded.d1.result), ...db } }) : json(404, { success: false, errors: [{ code: 7404, message: "not found" }] });
    }
    const bookmark = path.match(new RegExp(`^${base}/d1/database/([^/]+)/time_travel/bookmark$`));
    if (bookmark && method === "GET") return json(200, clone(recorded.d1Bookmark));

    // Everything else is the account helpers.mjs models; it knows one token, so hand it that one.
    return inner.fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${SETUP_TOKEN}` } });
  };
  return { fetch, calls };
}

/**
 * A fake `run`: the keychain (reads and `security -i` writes), git, gh with one record per
 * GitHub environment, and `npx wrangler`, which goes to `state.wrangler(args, opts)`.
 */
export function preprodRun(state) {
  const inner = fakeRun(state);
  const calls = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr) => ({ code: 1, stdout: "", stderr });
  const run = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input, cwd: opts.cwd, env: opts.env });
    if (cmd === "security" && args[0] === "delete-generic-password") {
      const account = args[args.indexOf("-a") + 1];
      if (!(account in state.keychain)) return fail("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
      delete state.keychain[account];
      return ok();
    }
    if (cmd === "security" && args[0] === "-i") {
      if (state.keychainWriteFails) return fail("security: SecKeychainItemCreate: User interaction is not allowed.");
      const [, account, value] = /^add-generic-password -U -s portfolio-app -a (\S+) -w (\S+)\n$/.exec(opts.input) ?? [];
      if (!account) return fail("security: unknown command");
      state.keychain[account] = value;
      return ok();
    }
    if (cmd === "git" && args.includes("ls-files")) return ok(`${state.tracked.join("\n")}\n`);
    if (cmd === "npx") return state.wrangler ? state.wrangler(args.slice(2), opts) : fail("no wrangler stub");
    if (cmd === "gh") {
      const gh = state.github;
      const flag = (name) => args[args.indexOf(name) + 1];
      const environment = (name) => gh.environments[name];
      const envApi = /^repos\/[^/]+\/[^/]+\/environments\/([^/]+)$/;
      // An environment's branch restriction, in the shapes `gh api` gave on 2026-12-29:
      // `branchPolicy` is its deployment_branch_policy, `branches` its listed entries,
      // `rules` any other protection rule types.
      const policiesApi = /^repos\/[^/]+\/[^/]+\/environments\/([^/]+)\/deployment-branch-policies$/;
      if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT" && envApi.test(args[3])) {
        const record = (gh.environments[envApi.exec(args[3])[1]] ??= { secrets: [], variables: {}, values: {} });
        if (opts.input) record.branchPolicy = JSON.parse(opts.input).deployment_branch_policy ?? null;
        return ok("{}");
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && policiesApi.test(args[3])) {
        const record = environment(policiesApi.exec(args[3])[1]);
        if (!record?.branchPolicy?.custom_branch_policies) return fail("gh: Not Found (HTTP 404)");
        record.branches = [...(record.branches ?? []), { id: (record.branches ?? []).length + 1, ...JSON.parse(opts.input) }];
        return ok("{}");
      }
      if (args[0] === "api" && policiesApi.test(args[1])) {
        const record = environment(policiesApi.exec(args[1])[1]);
        return record ? ok(JSON.stringify({ total_count: (record.branches ?? []).length, branch_policies: record.branches ?? [] })) : fail("gh: Not Found (HTTP 404)");
      }
      if (args[0] === "api" && envApi.test(args[1])) {
        const record = environment(envApi.exec(args[1])[1]);
        if (!record) return fail("gh: Not Found (HTTP 404)");
        if (record.unreadable) return fail("gh: Resource not accessible by integration (HTTP 403)");
        const rules = [...(record.branchPolicy ? ["branch_policy"] : []), ...(record.rules ?? [])].map((type, i) => ({ id: i + 1, type }));
        return ok(JSON.stringify({ name: envApi.exec(args[1])[1], deployment_branch_policy: record.branchPolicy ?? null, protection_rules: rules }));
      }
      if (args[0] === "secret" && args[1] === "list") return ok(JSON.stringify((environment(flag("--env"))?.secrets ?? []).map((name) => ({ name }))));
      if (args[0] === "variable" && args[1] === "list") {
        return environment(flag("--env")) ? ok(JSON.stringify(Object.entries(environment(flag("--env")).variables).map(([name, value]) => ({ name, value })))) : fail("gh: HTTP 404: Not Found");
      }
      if (args[0] === "secret" && args[1] === "set") {
        environment(flag("--env")).secrets.push(args[2]);
        environment(flag("--env")).values[args[2]] = opts.input;
        return ok();
      }
      if (args[0] === "variable" && args[1] === "set") {
        environment(flag("--env")).variables[args[2]] = opts.input;
        return ok();
      }
      if (args[0] === "api") {
        // The read calls of the release gate, answered in the shapes `gh api` gave on 2026-12-28.
        const path = args[1];
        if (/^repos\/[^/]+\/[^/]+$/.test(path)) return ok(JSON.stringify({ default_branch: gh.defaultBranch }));
        const compare = /\/compare\/([0-9a-f]{40})\.\.\.(.+)$/.exec(path);
        if (compare) {
          if (gh.unknownCommits?.includes(compare[1])) return fail("gh: Not Found (HTTP 404)");
          return ok(JSON.stringify(gh.onBranch.includes(compare[1]) ? { status: "ahead", ahead_by: 2, behind_by: 0 } : { status: "diverged", ahead_by: 2, behind_by: 1 }));
        }
        const statuses = /\/deployments\/(\d+)\/statuses/.exec(path);
        if (statuses) return ok(JSON.stringify(gh.deployments.find((d) => String(d.id) === statuses[1]).statuses.map((state_, i, all) => ({ state: state_, created_at: `2026-12-28T10:00:${String(all.length - i).padStart(2, "0")}Z` }))));
        const deployments = /\/deployments\?sha=([0-9a-f]{40})&environment=([^&]+)/.exec(path);
        if (deployments) return ok(JSON.stringify(gh.deployments.filter((d) => d.sha === deployments[1] && d.environment === deployments[2]).map(({ statuses: _s, ...d }) => d)));
      }
      return fail(`unexpected gh call: ${args.join(" ")}`);
    }
    const res = inner.run(cmd, args, opts);
    inner.calls.length = 0;
    return res;
  };
  return { run, calls };
}

/**
 * NOT recorded: what `wrangler d1 execute --remote --json` prints when the API refuses the
 * query, built from wrangler 4.152.0's source (throwFetchError): `text` is always the generic
 * sentence, and D1's own words are in `notes`. No real remote call has produced it here.
 */
export const remoteD1Error = (d1Says) => ({ code: 1, stderr: "", stdout: `${JSON.stringify({ error: {
  text: `A request to the Cloudflare API (/accounts/${ACCOUNT}/d1/database/22222222-2222-2222-2222-222222222222/query) failed.`,
  notes: [{ text: `${d1Says} [code: 7500]` }],
} }, null, 2)}\n` });

/** A directory standing in for a clone: `files` maps a path to its text. Returns the directory. */
export function cloneWith(files) {
  const dir = mkdtempSync(join(tmpdir(), "portfolio-app-preprod-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

/**
 * The declaration every repo with a database needs before it is seeded, for apps that store no
 * address: `preprod/contact-columns.json` with an empty list for each live database named.
 */
export const noContactColumns = (...databases) => ({ "preprod/contact-columns.json": JSON.stringify(Object.fromEntries(databases.map((name) => [name, []]))) });

/** Every write a pre-prod command could make, for "plan mode wrote nothing". */
export const isWrite = {
  http: (c) => c.method !== "GET",
  process: ({ cmd, args }) => (cmd === "gh" && (args.includes("-X") || args[1] === "set")) || (cmd === "security" && args[0] === "-i") || cmd === "npx",
};
