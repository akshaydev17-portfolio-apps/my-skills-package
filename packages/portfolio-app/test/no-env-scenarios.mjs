// Runs of `bootstrap` and `verify` WITHOUT --env, each reduced to a transcript: the exit
// code, everything printed, every HTTP call, every process call and the clone's Worker
// config afterwards. `fixtures/no-env-transcripts.json` holds the transcripts the tool gave
// at commit db6e1ce, before it knew about pre-prod; `no-env-pinned.test.mjs` runs the same
// scenarios on the current code and compares them whole.
//
// `main` and the stubs are arguments, so the same file drove the old code to record the
// fixture and drives the current code in the test.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = "owner/graph-notes";
const PUBLIC_REPO = "owner/election-atlas";

/** `[name, (helpers) => ({ world, wranglerText?, wranglerFile?, argv })]`; `<clone>` and `<config>` in argv are filled in per run. */
export const SCENARIOS = [
  ["private plan", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--repo", REPO, "--path", "/graph", "--clone", "<clone>", "--config", "<config>"] })],
  ["private apply", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--repo", REPO, "--path", "/graph", "--clone", "<clone>", "--config", "<config>", "--apply"] })],
  ["private apply with access vars", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--repo", REPO, "--path", "/graph", "--clone", "<clone>", "--config", "<config>", "--access-vars", "--apply"] })],
  ["mixed plan", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--repo", REPO, "--path", "/graph", "--public-path", "/graph", "--public-path", "/graph/_next/*", "--public-path", "/graph/view", "--clone", "<clone>", "--config", "<config>"] })],
  ["mixed apply", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--repo", REPO, "--path", "/graph", "--public-path", "/graph", "--public-path", "/graph/_next/*", "--public-path", "/graph/view", "--clone", "<clone>", "--config", "<config>", "--apply"] })],
  ["public plan", (h) => ({ world: h.freshPublicWorld(), wranglerText: h.WRANGLER_PUBLIC, argv: ["bootstrap", "--repo", PUBLIC_REPO, "--path", "/elections", "--public", "--clone", "<clone>", "--config", "<config>"] })],
  ["public apply", (h) => {
    const world = h.freshPublicWorld();
    world.site.scripts.push("election-atlas");
    world.site.workerPrefixes = { "election-atlas": "/elections" };
    return { world, wranglerText: h.WRANGLER_PUBLIC, argv: ["bootstrap", "--repo", PUBLIC_REPO, "--path", "/elections", "--public", "--clone", "<clone>", "--config", "<config>", "--apply"] };
  }],
  ["the last --wrangler and --path win", (h) => ({ world: h.freshWorld(), wranglerFile: "shell/wrangler.jsonc",
    argv: ["bootstrap", "--repo", REPO, "--path", "/ignored", "--path", "/graph", "--wrangler", "nowhere/wrangler.jsonc", "--wrangler", "shell/wrangler.jsonc", "--clone", "<clone>", "--config", "<config>", "--apply"] })],
  ["bootstrap without a repo is a usage error", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--path", "/graph"] })],
  ["bootstrap refuses the site root", (h) => ({ world: h.freshWorld(), argv: ["bootstrap", "--repo", REPO, "--path", "/", "--clone", "<clone>", "--config", "<config>"] })],
  ["verify an unprotected path", (h) => ({ world: h.freshWorld(), argv: ["verify", "--path", "/graph", "--domain", h.DOMAIN, "--team", h.TEAM] })],
  ["verify a protected path, from the config", (h) => {
    const world = h.freshWorld();
    world.site.protected.push("/graph");
    return { world, argv: ["verify", "--path", "/graph", "--config", "<config>"] };
  }],
  ["verify without a path is a usage error", (h) => ({ world: h.freshWorld(), argv: ["verify", "--domain", h.DOMAIN] })],
  ["an unknown command is a usage error", (h) => ({ world: h.freshWorld(), argv: ["deploy"] })],
];

/** Runs every scenario through `main` and returns `{ name: transcript }`. */
export async function transcripts(main, helpers) {
  const result = {};
  for (const [name, build] of SCENARIOS) {
    const { world, wranglerText = helpers.WRANGLER_WITH_PLACEHOLDER, wranglerFile = "backend/wrangler.jsonc", argv } = build(helpers);
    const cloneDir = mkdtempSync(join(tmpdir(), "portfolio-app-pinned-"));
    mkdirSync(join(cloneDir, wranglerFile, ".."), { recursive: true });
    writeFileSync(join(cloneDir, wranglerFile), wranglerText);
    const configPath = join(mkdtempSync(join(tmpdir(), "portfolio-app-pinned-config-")), "config.json");
    writeFileSync(configPath, JSON.stringify(helpers.config));
    const plain = (text) => String(text).split(cloneDir).join("<clone>").split(configPath).join("<config>").split(dirname(configPath)).join("<config dir>");

    const http = helpers.fakeFetch(world.site);
    const proc = helpers.fakeRun(world.local);
    const out = [];
    const err = [];
    const code = await main(argv.map((a) => (a === "<clone>" ? cloneDir : a === "<config>" ? configPath : a)),
      { fetch: http.fetch, run: proc.run, log: (l) => out.push(l), error: (l) => err.push(l), sleep: async () => {} });
    result[name] = {
      code,
      out: out.map(plain),
      // The usage text lists the commands, so it grew; that it is printed is what is pinned.
      err: err.map((l) => (String(l).startsWith("usage:") ? "<usage>" : plain(l))),
      // A call that carried the deploy token is marked: the recorded code made none, and the
      // Workers step of the current code makes no other kind (no-env-pinned.test.mjs takes them out).
      http: http.calls.map((c) => ({ method: c.method, url: c.url, ...(c.body === undefined ? {} : { body: c.body }),
        ...(c.headers?.Authorization === `Bearer ${helpers.DEPLOY_TOKEN}` ? { deployToken: true } : {}) })),
      // A secret travels on stdin; the transcript records that one was sent, not its value.
      processes: proc.calls.map((c) => ({ cmd: c.cmd, args: c.args.map(plain), ...(c.input === undefined ? {} : { input: true }) })),
      wrangler: readFileSync(join(cloneDir, wranglerFile), "utf8"),
    };
  }
  return result;
}
