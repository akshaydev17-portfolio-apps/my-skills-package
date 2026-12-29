#!/usr/bin/env node
// Compute the next semver from the current one and a bump type.
//   node scripts/next-version.mjs <current> <patch|minor|major>
// Prints the next version. Pure — touches nothing on disk.
// scripts/actions-tag.mjs imports `nextVersion`, so the arithmetic is defined here alone.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function nextVersion(current, bump) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(current || "");
  if (!m) throw new Error(`bad current version: ${JSON.stringify(current)}`);
  const [major, minor, patch] = m.slice(1).map(Number);
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`bad bump: ${JSON.stringify(bump)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    console.log(nextVersion(process.argv[2], process.argv[3]));
  } catch (error) {
    console.error(`next-version: ${error.message}`);
    process.exit(1);
  }
}
