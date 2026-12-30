// key-watch: put the two key-watch Workers on Cloudflare. The watch (../watch/worker.mjs)
// reads and mails; the renderer (../watch/render) turns one mail into HTML with Jinja and holds
// nothing. Plan by default; `--apply` uploads. The recipient and every other address come from
// a settings file outside any repo, and the three read keys from the keychain: none of them is
// ever an argument or a log line.

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETUP_TOKEN_ACCOUNT, keychainHas, keychainRead } from "./local.mjs";
import { parseKeys } from "./keys-renew.mjs";

export const WATCH_WORKER = "site-key-watch";
export const RENDER_WORKER = "site-key-watch-render";
/** Every 4 hours; the 05:30 run also checks renewal and the backups (../watch/checks.mjs, DAILY_HOUR). */
export const WATCH_CRON = "30 1,5,9,13,17,21 * * *";
const COMPATIBILITY_DATE = "2026-10-01";
const WRANGLER = "wrangler@4.152.0";

/** Each Worker secret and the keychain account it is read from. */
export const WATCH_SECRETS = {
  CLOUDFLARE_READ_TOKEN: "cloudflare-key-watch-token",
  BACKUP_TOKEN: "cloudflare-backup-watch-token",
  GITHUB_TOKEN: "github-key-watch-token",
};

export const defaultSettingsPath = () => join(homedir(), ".config", "portfolio-app", "key-watch.json");

const ADDRESS = /^[^@\s]+@[^@\s]+$/;
const ENVIRONMENTS = ["preprod", "preprod-data"];

/** Parses and checks the settings file's text. */
export function parseSettings(text, path) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, which holds addresses.
    throw new Error(`${path}: not valid JSON`);
  }
  const problems = [];
  const names = (v) => Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === "string" && /^[A-Za-z0-9._-]+$/.test(n));
  if (!ADDRESS.test(raw.recipient ?? "")) problems.push(`"recipient" must be the one address the mails go to`);
  if (!ADDRESS.test(raw.sender ?? "")) problems.push(`"sender" must be an address on a domain with Cloudflare email`);
  if (!/^[A-Za-z0-9-]+$/.test(raw.githubOwner ?? "")) problems.push(`"githubOwner" must be the account that holds the app repos`);
  const keys = raw.keys ?? {};
  if (Object.keys(keys).length === 0) problems.push(`"keys" must name each pre-prod key`);
  for (const [name, key] of Object.entries(keys)) {
    if (!name.startsWith("preprod-") || !names(key?.repos) || !ENVIRONMENTS.includes(key?.environment)) {
      problems.push(`"keys"."${name}" must be a preprod-… name with "repos" and "environment" (${ENVIRONMENTS.join(" or ")})`);
    }
  }
  if (!names(raw.stores)) problems.push(`"stores" must list the switch stores that are backed up`);
  const retired = raw.retired ?? [];
  if (!Array.isArray(retired) || (retired.length > 0 && !names(retired))) problems.push(`"retired" must list the names of removed stores`);
  if (problems.length > 0) throw new Error(`${path}:\n  - ${problems.join("\n  - ")}`);
  // `keys renew` reads `githubOwner` and `keys` from this same file: what it refuses is refused here.
  parseKeys(text, path);
  return {
    recipient: raw.recipient,
    sender: raw.sender,
    watch: {
      githubOwner: raw.githubOwner,
      keys: Object.fromEntries(Object.entries(keys).map(([name, k]) => [name, { repos: k.repos, environment: k.environment, ...(k.d1 ? { d1: true } : {}) }])),
      stores: raw.stores,
      retired,
    },
  };
}

const source = (path) => fileURLToPath(new URL(path, import.meta.url));

/** The templates as a Python module: a JSON string is a Python string literal. */
export function templatesModule(dir = source("../watch/render/templates")) {
  const entries = readdirSync(dir).filter((f) => f.endsWith(".j2")).sort()
    .map((f) => `    ${JSON.stringify(f)}: ${JSON.stringify(readFileSync(join(dir, f), "utf8"))},\n`);
  return `# Written by \`portfolio-app key-watch\` from templates/.\nTEMPLATES = {\n${entries.join("")}}\n`;
}

const write = (path, value) => writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);

/** Lays out both Workers under `dir`; returns their directories. */
export function buildWatch(dir, settings) {
  const watch = join(dir, "watch");
  const lib = join(dir, "lib");
  const render = join(dir, "render");
  for (const d of [watch, lib, join(render, "src")]) mkdirSync(d, { recursive: true });
  for (const f of ["worker.mjs", "mail.mjs", "run.mjs", "checks.mjs", "sources.mjs"]) copyFileSync(source(`../watch/${f}`), join(watch, f));
  for (const f of ["cloudflare.mjs", "audit-read.mjs", "key-dates.mjs"]) copyFileSync(source(f), join(lib, f));
  copyFileSync(source("../watch/render/entry.py"), join(render, "src", "entry.py"));
  for (const f of ["pyproject.toml", "uv.lock"]) copyFileSync(source(`../watch/render/${f}`), join(render, f));
  write(join(render, "src", "templates.py"), templatesModule());

  const closed = { compatibility_date: COMPATIBILITY_DATE, workers_dev: false, preview_urls: false };
  write(join(render, "wrangler.jsonc"), { name: RENDER_WORKER, main: "src/entry.py", compatibility_flags: ["python_workers"], ...closed });
  write(join(watch, "wrangler.jsonc"), {
    name: WATCH_WORKER,
    main: "worker.mjs",
    ...closed,
    observability: { enabled: true },
    triggers: { crons: [WATCH_CRON] },
    services: [{ binding: "RENDER", service: RENDER_WORKER }],
    send_email: [{ name: "EMAIL", destination_address: settings.recipient }],
    vars: { RECIPIENT: settings.recipient, SENDER: settings.sender, SETTINGS: JSON.stringify(settings.watch) },
  });
  return { watch, render };
}

/**
 * Plans, or with `apply` performs, the deploy. Returns 0, or 2 when a key is missing from the
 * keychain (nothing is then uploaded).
 */
export function deployWatch({ run, log }, { settings, accountId, apply }) {
  const needed = [SETUP_TOKEN_ACCOUNT, ...Object.values(WATCH_SECRETS)];
  const missing = needed.filter((account) => !keychainHas(run, account));
  log(`key-watch ${apply ? "apply" : "plan"}`);
  log(`  Worker "${RENDER_WORKER}": renders the mails; no route, no binding, no secret`);
  log(`  Worker "${WATCH_WORKER}": cron "${WATCH_CRON}", no route; mails the one recipient of the settings file`);
  log(`  secrets ${[...Object.keys(WATCH_SECRETS), "ACCOUNT_ID"].join(", ")}`);
  log(`  keys watched: ${Object.keys(settings.watch.keys).join(", ")}; stores: ${settings.watch.stores.join(", ")}`);
  for (const account of missing) log(`  ! no keychain entry "${account}" (security add-generic-password -s portfolio-app -a ${account} -w)`);
  if (missing.length > 0) return 2;
  if (!apply) {
    log("plan only: nothing was uploaded (--apply uploads)");
    return 0;
  }

  const env = { CLOUDFLARE_API_TOKEN: keychainRead(run, SETUP_TOKEN_ACCOUNT), CLOUDFLARE_ACCOUNT_ID: accountId };
  const dir = mkdtempSync(join(tmpdir(), "key-watch-"));
  try {
    const built = buildWatch(dir, settings);
    const must = (cmd, args, options) => {
      const res = run(cmd, args, { env, ...options });
      // The output is not repeated: wrangler prints a Worker's variables, the recipient among them.
      if (res.code !== 0) throw new Error(`\`${cmd} ${args.join(" ")}\` failed with exit ${res.code}; run it by hand to see why`);
    };
    // The renderer first: the watch's service binding names it.
    // `pywrangler deploy` would run whichever wrangler is newest, so it only lays out the packages.
    must("uv", ["run", "--locked", "pywrangler", "sync"], { cwd: built.render, env: undefined });
    must("npx", ["-y", WRANGLER, "deploy"], { cwd: built.render });
    log(`  ✓ "${RENDER_WORKER}" uploaded`);
    must("npx", ["-y", WRANGLER, "deploy"], { cwd: built.watch });
    log(`  ✓ "${WATCH_WORKER}" uploaded`);
    const secrets = { ...Object.fromEntries(Object.entries(WATCH_SECRETS).map(([name, account]) => [name, () => keychainRead(run, account)])), ACCOUNT_ID: () => accountId };
    for (const [name, value] of Object.entries(secrets)) {
      must("npx", ["-y", WRANGLER, "secret", "put", name], { cwd: built.watch, input: value() });
      log(`  ✓ secret ${name}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 0;
}
