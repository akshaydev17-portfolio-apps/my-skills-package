// Everything bootstrap reads from this machine or drives through a CLI: the config
// file, the macOS keychain, git and gh. Each takes `run(cmd, args, { input })` →
// `{ code, stdout, stderr }`, so tests stub the process layer instead of the tools.
//
// Secret values only ever travel through `input` (stdin), a child's environment or a return
// value — never an argv, which any local process can read, and never a log line.
//
// The gh functions take the GitHub environment as their last argument and default to
// "production", which is what they named before pre-prod existed.

import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const KEYCHAIN_SERVICE = "portfolio-app";
export const SETUP_TOKEN_ACCOUNT = "cloudflare-setup-token";
export const DEPLOY_TOKEN_ACCOUNT = "cloudflare-deploy-token";
export const POLICY_NAME = "portfolio-app sign-in";
export const PUBLIC_POLICY_NAME = "portfolio-app public";
export const GITHUB_ENVIRONMENT = "production";

export function defaultConfigPath() {
  return join(homedir(), ".config", "portfolio-app", "config.json");
}

/** Parses and checks the config file's text; returns the fields bootstrap uses. */
export function parseConfig(text, path) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path}: not valid JSON (${err.message})`);
  }
  const problems = [];
  if (typeof raw.domain !== "string" || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(raw.domain)) {
    problems.push(`"domain" must be a bare hostname such as example.com`);
  }
  if (typeof raw.accountId !== "string" || !/^[0-9a-f]{32}$/.test(raw.accountId)) {
    problems.push(`"accountId" must be the 32-hex-character Cloudflare account id`);
  }
  if (typeof raw.team !== "string" || !/^[a-z0-9-]+$/.test(raw.team)) {
    problems.push(`"team" must be the Zero Trust team name (the <team> in <team>.cloudflareaccess.com)`);
  }
  if (!Array.isArray(raw.allowedEmails) || raw.allowedEmails.length === 0 ||
      !raw.allowedEmails.every((e) => typeof e === "string" && /^[^@\s]+@[^@\s]+$/.test(e))) {
    problems.push(`"allowedEmails" must be a non-empty list of email addresses`);
  }
  // Optional: which of the addresses is the owner's own, for the pre-prod copy of an app's data.
  const allowed = Array.isArray(raw.allowedEmails) ? raw.allowedEmails.filter((e) => typeof e === "string").map((e) => e.trim().toLowerCase()) : [];
  if (raw.ownerEmail !== undefined && (typeof raw.ownerEmail !== "string" || !allowed.includes(raw.ownerEmail.trim().toLowerCase()))) {
    problems.push(`"ownerEmail" must be one of the "allowedEmails": the address the owner signs in with`);
  }
  if (problems.length > 0) throw new Error(`${path}:\n  - ${problems.join("\n  - ")}`);
  return {
    domain: raw.domain,
    accountId: raw.accountId,
    team: raw.team,
    allowedEmails: raw.allowedEmails,
    ownerEmail: raw.ownerEmail ?? null,
  };
}

/** The config names an account and who may sign in; it must not sit in a repo where it could be committed. */
export function isInsideGitWorkTree(run, path) {
  return run("git", ["-C", dirname(path), "rev-parse", "--is-inside-work-tree"]).code === 0;
}

/** Existence only — `-w` is what prints the secret, and it is not passed here. */
export function keychainHas(run, account) {
  return run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]).code === 0;
}

export function keychainRead(run, account) {
  const { code, stdout } = run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
  const value = code === 0 ? stdout.trim() : "";
  if (!value) {
    throw new Error(
      `no keychain entry service="${KEYCHAIN_SERVICE}" account="${account}" — create it with: ` +
        `security add-generic-password -s ${KEYCHAIN_SERVICE} -a ${account} -w`,
    );
  }
  return value;
}

export function keychainDelete(run, account) {
  const { code, stderr } = run("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]);
  if (code !== 0) throw new Error(`could not delete keychain entry service="${KEYCHAIN_SERVICE}" account="${account}": ${stderr.trim() || `exit ${code}`}`);
}

/** `owner/name` from a GitHub remote URL (https or ssh), or null. */
export function repoFromRemote(url) {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

export function cloneRepo(run, cloneDir) {
  const { code, stdout } = run("git", ["-C", cloneDir, "remote", "get-url", "origin"]);
  return code === 0 ? repoFromRemote(stdout) : null;
}

const notFound = (stderr) => /HTTP 404|Not Found/i.test(stderr);

export function ghEnvironmentExists(run, repo, environment = GITHUB_ENVIRONMENT) {
  const { code, stderr } = run("gh", ["api", `repos/${repo}/environments/${environment}`]);
  if (code === 0) return true;
  if (notFound(stderr)) return false;
  throw new Error(`gh: could not read environment ${environment} of ${repo}: ${stderr.trim()}`);
}

export function ghSecretNames(run, repo, environment = GITHUB_ENVIRONMENT) {
  const { code, stdout, stderr } = run("gh", [
    "secret", "list", "--repo", repo, "--env", environment, "--json", "name",
  ]);
  if (code !== 0) throw new Error(`gh: could not list ${environment} secrets of ${repo}: ${stderr.trim()}`);
  return JSON.parse(stdout || "[]").map((s) => s.name);
}

/** The environment's variables as `{ name: value }`. Variables are not secret, so `gh` lists their values. */
export function ghVariables(run, repo, environment = GITHUB_ENVIRONMENT) {
  const { code, stdout, stderr } = run("gh", [
    "variable", "list", "--repo", repo, "--env", environment, "--json", "name,value",
  ]);
  if (code !== 0) throw new Error(`gh: could not list ${environment} variables of ${repo}: ${stderr.trim()}`);
  return Object.fromEntries(JSON.parse(stdout || "[]").map((v) => [v.name, v.value]));
}

/** Creates or updates the variable; the value goes over stdin like a secret's, though it is not one. */
export function ghSetVariable(run, repo, name, value, environment = GITHUB_ENVIRONMENT) {
  const { code, stderr } = run("gh", ["variable", "set", name, "--repo", repo, "--env", environment], { input: value });
  if (code !== 0) throw new Error(`gh: could not set variable ${name} on ${repo}/${environment}: ${stderr.trim()}`);
}

export function ghCreateEnvironment(run, repo, environment = GITHUB_ENVIRONMENT) {
  const { code, stderr } = run("gh", ["api", "-X", "PUT", `repos/${repo}/environments/${environment}`]);
  if (code !== 0) throw new Error(`gh: could not create environment ${environment} on ${repo}: ${stderr.trim()}`);
}

/** The value goes over stdin: `gh secret set` reads it from there when `--body` is absent. */
export function ghSetSecret(run, repo, name, value, environment = GITHUB_ENVIRONMENT) {
  const { code, stderr } = run("gh", ["secret", "set", name, "--repo", repo, "--env", environment], {
    input: value,
  });
  if (code !== 0) throw new Error(`gh: could not set secret ${name} on ${repo}/${environment}: ${stderr.trim()}`);
}

/**
 * A value `security -i` can take as one word: letters, digits and the punctuation Cloudflare
 * uses in ids and secrets. Anything else (a space, a quote, a backslash) is refused, not escaped.
 */
const KEYCHAIN_WORD = /^[A-Za-z0-9._~+/=:@,-]+$/;

/**
 * Creates or replaces a keychain entry. `security add-generic-password` takes the value as
 * an argument, which other processes can read; `security -i` reads whole commands from
 * stdin instead, so the value never appears in an argv.
 */
export function keychainWrite(run, account, value) {
  if (!KEYCHAIN_WORD.test(account) || !KEYCHAIN_WORD.test(value)) {
    throw new Error(`refusing to write keychain entry "${account}": its value holds a character the keychain command cannot take safely`);
  }
  const { code, stderr } = run("security", ["-i"], { input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${value}\n` });
  if (code !== 0) throw new Error(`could not write keychain entry service="${KEYCHAIN_SERVICE}" account="${account}": ${stderr.trim() || `exit ${code}`}`);
}

/** `gh api <path>` parsed, for the read calls that have no `gh` subcommand. */
export function ghApi(run, path) {
  const { code, stdout, stderr } = run("gh", ["api", path]);
  if (code !== 0) throw Object.assign(new Error(`gh: could not read ${path}: ${stderr.trim()}`), { notFound: notFound(stderr) });
  return JSON.parse(stdout || "null");
}

/**
 * The Cloudflare credentials a command that only reads, deploys or migrates works with: the
 * token of the job's GitHub environment and the account id (`CLOUDFLARE_API_TOKEN`,
 * `CLOUDFLARE_ACCOUNT_ID`), or on the owner's machine the live deploy token from the keychain
 * and the account id from the config. Never the setup token.
 * `loadConfig` is called only when the environment lacks one.
 */
export function deployCredentials({ run, env = {} }, loadConfig) {
  const token = env.CLOUDFLARE_API_TOKEN || keychainRead(run, DEPLOY_TOKEN_ACCOUNT);
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || loadConfig().accountId;
  return { token, accountId };
}
