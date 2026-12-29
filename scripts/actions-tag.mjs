#!/usr/bin/env node
// Cut the fixed tag of one version of the portfolio-app actions (the directories under
// actions/). The tag is `v<major>.<minor>.<patch>`, on a commit of main, and is never moved.
//
//   node scripts/actions-tag.mjs [--bump patch|minor|major] [--version X.Y.Z]
//                                [--commit <full sha>] [--push]
//
// Without --push it changes nothing: it prints `version=`, `tag=` and `sha=` lines, or says
// why it refuses and exits 1. With --push it makes the same checks again, creates the tag
// and pushes that one ref, without force.
//
// Every refusal comes before the tag is created. They are: a version that is not X.Y.Z; a
// tag that already exists, on the remote or in this clone; a bump when no fixed tag exists
// yet; --commit without --version; and a commit that is not on main.
//
// RELEASING.md, "Versions of the portfolio-app actions", is the description for people.
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { nextVersion } from "./next-version.mjs";

const FIXED = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const REMOTE = "origin";
const MAIN = "origin/main";

// `v2.0.0` -> [2, 0, 0]. Anything else is not a fixed tag of the actions: the moving `v1`,
// a package's `<package>@<semver>`, a pre-release.
export function parseFixed(tag) {
  const m = FIXED.exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

export const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// Decide the tag, or throw the reason there is none. It reads nothing and writes nothing.
//   tags       [{ name, sha }]: every tag that exists, of any kind
//   bump       patch | minor | major, used when no version is given
//   version    "X.Y.Z" or empty: overrides the bump
//   commit     a full sha or empty: the commit to tag, with a version only
//   head       the commit tagged when none is given
//   onMain     (sha) => true when the commit is on main
export function planActionsTag({ tags, bump, version, commit, head, onMain }) {
  const fixed = tags.map((t) => ({ ...t, parts: parseFixed(t.name) })).filter((t) => t.parts);
  const highest = fixed.reduce((top, t) => (!top || compare(t.parts, top.parts) > 0 ? t : top), null);

  let next;
  if (version) {
    if (!VERSION.test(version)) throw new Error(`version must be three numbers, as in 2.0.0, with no "v" and nothing after: got ${JSON.stringify(version)}`);
    next = version;
  } else {
    if (commit) throw new Error("a commit is tagged only with an explicit version: give version as well");
    if (!highest) throw new Error("no vX.Y.Z tag exists yet, so there is nothing to bump: give the first version explicitly");
    next = nextVersion(highest.parts.join("."), bump);
  }
  const tag = `v${next}`;

  if (commit && !FULL_SHA.test(commit)) throw new Error(`commit must be a full 40-character sha: got ${JSON.stringify(commit)}`);
  const sha = commit || head;

  const existing = tags.find((t) => t.name === tag);
  if (existing) throw new Error(`${tag} already exists, at ${existing.sha}. A fixed tag is never moved: release the next version instead`);
  if (!onMain(sha)) throw new Error(`${sha} is not a commit of main`);
  return { version: next, tag, sha, previous: highest ? highest.name : "" };
}

function parseArgs(argv) {
  const out = { bump: "", version: "", commit: "", push: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--push") { out.push = true; continue; }
    const key = arg.startsWith("--") ? arg.slice(2) : "";
    if (!["bump", "version", "commit"].includes(key) || i + 1 >= argv.length) throw new Error(`unknown or incomplete argument: ${arg}`);
    out[key] = argv[i += 1].trim();
  }
  return out;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// Every tag on the remote and in this clone, each with the commit it names (an annotated
// tag is followed to its commit). The remote is asked directly: a tag that exists there
// and not here must still refuse the release.
function readTags(cwd) {
  const tags = new Map();
  const lines = (text) => text.split("\n").filter(Boolean);
  for (const line of lines(git(["for-each-ref", "--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)", "refs/tags"], cwd))) {
    const [name, object, peeled] = line.split("\t");
    tags.set(name, peeled || object);
  }
  for (const line of lines(git(["ls-remote", "--tags", REMOTE], cwd))) {
    const [sha, ref] = line.split("\t");
    const name = ref.replace(/^refs\/tags\//, "");
    if (name.endsWith("^{}")) tags.set(name.slice(0, -3), sha);
    else if (!tags.has(name)) tags.set(name, sha);
  }
  return [...tags].map(([name, sha]) => ({ name, sha }));
}

export function run(argv, cwd = process.cwd()) {
  const args = parseArgs(argv);
  const onMain = (sha) => {
    const { status, stderr } = spawnSync("git", ["merge-base", "--is-ancestor", sha, MAIN], { cwd, encoding: "utf8" });
    if (status === 0) return true;
    if (status === 1) return false;
    throw new Error(`cannot compare ${sha} and ${MAIN}: ${stderr.trim()}`);
  };
  const plan = planActionsTag({
    tags: readTags(cwd),
    bump: args.bump,
    version: args.version,
    commit: args.commit,
    head: git(["rev-parse", "HEAD"], cwd),
    onMain,
  });
  if (args.push) {
    git(["tag", "-a", plan.tag, plan.sha, "-m", `portfolio-app actions ${plan.tag}`], cwd);
    try {
      // No force: if the tag appeared on the remote since it was read, git refuses the push.
      git(["push", REMOTE, `refs/tags/${plan.tag}`], cwd);
    } catch (error) {
      git(["tag", "-d", plan.tag], cwd);
      throw new Error(`the push of ${plan.tag} was refused, and nothing was changed: ${String(error.stderr || error.message).trim()}`);
    }
  }
  return plan;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const plan = run(process.argv.slice(2));
    console.log(`version=${plan.version}\ntag=${plan.tag}\nsha=${plan.sha}\nprevious=${plan.previous}`);
  } catch (error) {
    console.error(`actions-tag: ${error.message}`);
    process.exit(1);
  }
}
