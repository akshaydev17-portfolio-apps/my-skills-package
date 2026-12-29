#!/usr/bin/env node
// Cut the fixed tag of one version of the portfolio-app actions (the directories under
// actions/). The tag is `v<major>.<minor>.<patch>`, on a commit of main, and is never moved.
//
//   node scripts/actions-tag.mjs [--bump patch|minor|major] [--version X.Y.Z]
//                                [--commit <full sha>] [--remote origin] [--main origin/main]
//                                [--push]
//
// Without --push it changes nothing: it prints `version=`, `tag=` and `sha=` lines, or says
// why it refuses and exits 1. With --push it makes the same checks again, creates the tag
// and pushes that one ref, without force.
//
// Every refusal comes before the tag is created. They are: a version that is not X.Y.Z; a
// tag that already exists, on the remote or in this clone; a bump when no fixed tag exists
// yet; --commit without --version; a commit that is not on main; and a version that would
// put the tags out of order along main (a higher version on an older commit).
//
// RELEASING.md, "Versions of the portfolio-app actions", is the description for people.
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const FIXED = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const BUMPS = ["patch", "minor", "major"];

// `v2.0.0` -> [2, 0, 0]. Anything else is not a fixed tag of the actions: the moving `v1`,
// a package's `<package>@<semver>`, a pre-release.
export function parseFixed(tag) {
  const m = FIXED.exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

export const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function bumped([major, minor, patch], bump) {
  if (bump === "major") return [major + 1, 0, 0];
  if (bump === "minor") return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

// Decide the tag, or throw the reason there is none. It reads nothing and writes nothing.
//   tags       [{ name, sha }]: every tag that exists, of any kind
//   bump       patch | minor | major, used when no version is given
//   version    "X.Y.Z" or empty: overrides the bump
//   commit     a full sha or empty: the commit to tag, with a version only
//   head       the commit tagged when none is given
//   isAncestor (a, b) => true when commit a is b or an ancestor of b
//   onMain     (sha) => true when the commit is on main
export function planActionsTag({ tags, bump, version, commit, head, isAncestor, onMain }) {
  const fixed = tags.map((t) => ({ ...t, parts: parseFixed(t.name) })).filter((t) => t.parts);
  const highest = fixed.reduce((top, t) => (!top || compare(t.parts, top.parts) > 0 ? t : top), null);

  let parts;
  if (version) {
    const m = VERSION.exec(version);
    if (!m) throw new Error(`version must be three numbers, as in 2.0.0, with no "v" and nothing after: got ${JSON.stringify(version)}`);
    parts = m.slice(1).map(Number);
  } else {
    if (commit) throw new Error("a commit is tagged only with an explicit version: give version as well");
    if (!BUMPS.includes(bump)) throw new Error(`bump must be patch, minor or major: got ${JSON.stringify(bump)}`);
    if (!highest) throw new Error("no vX.Y.Z tag exists yet, so there is nothing to bump: give the first version explicitly");
    parts = bumped(highest.parts, bump);
  }
  const tag = `v${parts.join(".")}`;

  if (commit && !FULL_SHA.test(commit)) throw new Error(`commit must be a full 40-character sha: got ${JSON.stringify(commit)}`);
  const sha = commit || head;

  const existing = tags.find((t) => t.name === tag);
  if (existing) throw new Error(`${tag} already exists, at ${existing.sha}. A fixed tag is never moved: release the next version instead`);
  if (!onMain(sha)) throw new Error(`${sha} is not a commit of main`);

  // Versions rise along main. Without this, a mistyped version or a stale commit could put
  // v3.0.0 behind v2.0.0, and "the newest version" would stop meaning the newest code.
  for (const t of fixed) {
    const order = compare(t.parts, parts);
    if (order < 0 && !isAncestor(t.sha, sha)) throw new Error(`${tag} at ${sha} would come before the lower ${t.name} at ${t.sha}`);
    if (order > 0 && !isAncestor(sha, t.sha)) throw new Error(`${tag} at ${sha} would come after the higher ${t.name} at ${t.sha}`);
  }
  return { version: parts.join("."), tag, sha, previous: highest ? highest.name : "" };
}

function parseArgs(argv) {
  const out = { bump: "", version: "", commit: "", remote: "origin", main: "origin/main", push: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--push") { out.push = true; continue; }
    const key = arg.startsWith("--") ? arg.slice(2) : "";
    if (!["bump", "version", "commit", "remote", "main"].includes(key) || i + 1 >= argv.length) throw new Error(`unknown or incomplete argument: ${arg}`);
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
function readTags(cwd, remote) {
  const tags = new Map();
  const lines = (text) => text.split("\n").filter(Boolean);
  for (const line of lines(git(["for-each-ref", "--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)", "refs/tags"], cwd))) {
    const [name, object, peeled] = line.split("\t");
    tags.set(name, peeled || object);
  }
  for (const line of lines(git(["ls-remote", "--tags", remote], cwd))) {
    const [sha, ref] = line.split("\t");
    const name = ref.replace(/^refs\/tags\//, "");
    if (name.endsWith("^{}")) tags.set(name.slice(0, -3), sha);
    else if (!tags.has(name)) tags.set(name, sha);
  }
  return [...tags].map(([name, sha]) => ({ name, sha }));
}

export function run(argv, cwd = process.cwd()) {
  const args = parseArgs(argv);
  const isAncestor = (a, b) => {
    const { status, stderr } = spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd, encoding: "utf8" });
    if (status === 0) return true;
    if (status === 1) return false;
    throw new Error(`cannot compare ${a} and ${b}: ${stderr.trim()}`);
  };
  const plan = planActionsTag({
    tags: readTags(cwd, args.remote),
    bump: args.bump,
    version: args.version,
    commit: args.commit,
    head: git(["rev-parse", "HEAD"], cwd),
    isAncestor,
    onMain: (sha) => isAncestor(sha, args.main),
  });
  if (args.push) {
    git(["tag", "-a", plan.tag, plan.sha, "-m", `portfolio-app actions ${plan.tag}`], cwd);
    try {
      // No force: if the tag appeared on the remote since it was read, git refuses the push.
      git(["push", args.remote, `refs/tags/${plan.tag}`], cwd);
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
