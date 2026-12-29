// The tag of one release of an app: `v<major>.<minor>.<patch>` on the app's own repository, at
// the commit that was released. It is created once, by the app's release job, and never moved.
//
// The approach is the one this tool's own repository cuts its versions with
// (scripts/actions-tag.mjs there): read every tag, from the remote as well as the clone, before
// anything is created; refuse a commit that is not on main; create an annotated tag; push that
// one ref without force, so a tag that appeared on the remote in between refuses the push; and
// take the local tag away again when the push was refused. Nothing here moves or deletes a tag
// on the remote, so it works where a ruleset forbids both: creating a tag is all it does.
//
// One difference from that script: a tag that already names the same commit is left as it is and
// is not a failure. An app's release job may run twice for one commit (a re-run, or a release
// recorded as live again after a rollback), and the tag is then already what it should be.

import { RELEASE_BRANCH } from "./branch-policy.mjs";

export const REMOTE = "origin";

const git = (run, cloneDir, args) => run("git", ["-C", cloneDir, ...args]);
const said = (result) => (result.stderr || result.stdout || "").trim().split("\n").at(-1);

/**
 * Every tag of the remote and of the clone: `{ remote, local }`, each a Map of name to the commit
 * it names (an annotated tag is followed to its commit). The remote is asked directly: a tag that
 * exists there and not in the clone must still refuse. Throws when either cannot be read.
 */
export function readTags(run, cloneDir) {
  const lines = (text) => text.split("\n").filter(Boolean);
  const listed = git(run, cloneDir, ["for-each-ref", "--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)", "refs/tags"]);
  if (listed.code !== 0) throw new Error(`the tags of the clone at ${cloneDir} could not be read: ${said(listed)}`);
  const local = new Map(lines(listed.stdout).map((line) => line.split("\t")).map(([name, object, peeled]) => [name, peeled || object]));
  const asked = git(run, cloneDir, ["ls-remote", "--tags", REMOTE]);
  if (asked.code !== 0) throw new Error(`the tags of the remote "${REMOTE}" could not be read, so whether the tag exists there is not known: ${said(asked)}`);
  const remote = new Map();
  // An annotated tag is listed twice: by its own object, then, as <name>^{}, by its commit.
  for (const [sha, ref] of lines(asked.stdout).map((line) => line.split("\t"))) {
    const name = ref.replace(/^refs\/tags\//, "");
    if (name.endsWith("^{}")) remote.set(name.slice(0, -3), sha);
    else if (!remote.has(name)) remote.set(name, sha);
  }
  return { remote, local };
}

/**
 * What tagging `sha` as `tag` would do, reading only: `{ state, summary }`. `state` is "create",
 * "ok" (the remote's tag already names that commit) or "conflict": the tag names another commit,
 * exists in the clone alone, the commit is not on main, or one of those could not be told.
 */
export function planReleaseTag(run, cloneDir, { tag, sha }) {
  let tags;
  try {
    tags = readTags(run, cloneDir);
  } catch (err) {
    return { state: "conflict", summary: err.message };
  }
  const existing = tags.remote.get(tag);
  if (existing === sha) return { state: "ok", summary: `the tag ${tag} already names ${sha}; nothing to create` };
  if (existing) return { state: "conflict", summary: `the tag ${tag} already exists, at ${existing}. A version's tag is never moved or used again: this release needs the next version` };
  if (tags.local.has(tag)) return { state: "conflict", summary: `the tag ${tag} exists in the clone at ${cloneDir}, at ${tags.local.get(tag)}, and not on ${REMOTE}: this step did not make it and will not push or replace it` };
  const main = `${REMOTE}/${RELEASE_BRANCH}`;
  const onMain = git(run, cloneDir, ["merge-base", "--is-ancestor", sha, main]);
  if (onMain.code === 1) return { state: "conflict", summary: `${sha} is not a commit of ${RELEASE_BRANCH}` };
  if (onMain.code !== 0) return { state: "conflict", summary: `whether ${sha} is a commit of ${RELEASE_BRANCH} could not be told: ${said(onMain)}. The checkout needs the commit and ${main} with its history (actions/checkout with fetch-depth: 0)` };
  return { state: "create", summary: `create the tag ${tag} at ${sha} and push it to ${REMOTE}` };
}

/**
 * Creates the annotated tag and pushes that one ref, without force. When the push is refused the
 * local tag is taken away again, so the clone is as it was, and the error says so.
 */
export function applyReleaseTag(run, cloneDir, { tag, sha, message }) {
  const created = git(run, cloneDir, ["tag", "-a", tag, sha, "-m", message]);
  if (created.code !== 0) throw new Error(`the tag ${tag} could not be created: ${said(created)}`);
  const pushed = git(run, cloneDir, ["push", REMOTE, `refs/tags/${tag}`]);
  if (pushed.code !== 0) {
    git(run, cloneDir, ["tag", "-d", tag]);
    throw new Error(`the push of ${tag} was refused, and nothing was changed: ${said(pushed)}`);
  }
}
