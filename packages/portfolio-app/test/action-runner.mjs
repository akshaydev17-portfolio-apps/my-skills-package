// A stand-in for the part of GitHub's runner that a composite action of this repo needs: it
// reads an action.yml into a plain object, fills in the inputs the way `with:` and the
// defaults would, and runs the step's shell line with the step's environment.
//
// It reads only the YAML these actions use (nested mappings, one list of steps, plain and
// double-quoted scalars) and throws on anything else, so a file it cannot read fails loudly.
// It is not GitHub: the repo's CI uses one of the actions for real, by local path.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Loaded into every node the stand-in starts: a test must never reach the network through an action. */
const NO_NETWORK = new URL("./no-network.mjs", import.meta.url).href;

function scalar(text) {
  if (text.startsWith('"')) return JSON.parse(text);
  if (/^[|>&*!{[']/.test(text)) throw new Error(`unsupported YAML scalar: ${text}`);
  return text === "true" ? true : text === "false" ? false : text;
}

/** Parses the YAML subset described above into objects, arrays and scalars. */
export function parseActionYaml(text) {
  const lines = text.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#")).map((raw) => {
    if (raw.includes("\t")) throw new Error("tabs are not supported");
    return { indent: raw.length - raw.trimStart().length, text: raw.trim() };
  });
  let at = 0;
  function block(indent) {
    if (lines[at].text.startsWith("- ")) {
      const items = [];
      while (at < lines.length && lines[at].indent === indent && lines[at].text.startsWith("- ")) {
        // A list item is a mapping whose first key sits after the dash.
        lines[at] = { indent: indent + 2, text: lines[at].text.slice(2) };
        items.push(block(indent + 2));
      }
      return items;
    }
    const map = {};
    while (at < lines.length && lines[at].indent === indent && !lines[at].text.startsWith("- ")) {
      const match = /^([A-Za-z_][\w-]*):(?: (.*))?$/.exec(lines[at].text);
      if (!match) throw new Error(`unsupported YAML line: ${lines[at].text}`);
      at += 1;
      if (match[2] !== undefined) map[match[1]] = scalar(match[2]);
      else if (at < lines.length && lines[at].indent > indent) map[match[1]] = block(lines[at].indent);
      else map[match[1]] = null;
    }
    if (at < lines.length && lines[at].indent > indent) throw new Error(`unexpected indentation: ${lines[at].text}`);
    return map;
  }
  const doc = block(0);
  if (at !== lines.length) throw new Error(`could not read past: ${lines[at].text}`);
  return doc;
}

export function loadAction(url) {
  const path = fileURLToPath(url);
  return { path, dir: dirname(path), ...parseActionYaml(readFileSync(path, "utf8")) };
}

/** `${{ inputs.x }}` and `${{ github.y }}` in `text`, replaced from `context`; any other expression throws. */
export function evaluate(text, context) {
  return String(text).replace(/\$\{\{\s*([a-z]+)\.([\w-]+)\s*\}\}/g, (_, scope, key) => {
    if (!(scope in context)) throw new Error(`no ${scope} context`);
    return context[scope][key] ?? "";
  });
}

/**
 * Runs a composite action's steps as a job step `uses:` it with `with`. Required inputs must
 * be given; defaults are evaluated; each step's `env` is evaluated and its `run` goes to bash
 * unchanged, with GITHUB_ACTION_PATH set to the action's directory. `preload` is the module
 * loaded into every node the step starts: by default the one that turns the network off.
 */
export function runAction(action, { with: given = {}, github = {}, cwd, baseEnv = {}, preload = NO_NETWORK }) {
  const inputs = {};
  for (const [name, spec] of Object.entries(action.inputs)) {
    if (given[name] !== undefined) inputs[name] = given[name];
    else if (spec.required === true && spec.default === undefined) throw new Error(`input ${name} is required`);
    else inputs[name] = spec.default === undefined ? "" : evaluate(spec.default, { github });
  }
  for (const name of Object.keys(given)) if (!(name in action.inputs)) throw new Error(`unexpected input ${name}`);
  let last = null;
  for (const step of action.runs.steps) {
    if (step.shell !== "bash") throw new Error(`only bash steps are supported, not ${step.shell}`);
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, evaluate(v, { inputs, github })]));
    // The shell line is passed as written: an expression left in it would reach bash as text.
    // No stdin and no startup files: a bash that finds a socket on stdin reads ~/.bashrc.
    last = spawnSync("bash", ["--noprofile", "--norc", "-c", step.run], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, ...baseEnv, ...env, GITHUB_ACTION_PATH: action.dir, NODE_OPTIONS: `--import=${preload}` },
    });
    if (last.status !== 0) break;
  }
  return { code: last.status, stdout: last.stdout, stderr: last.stderr, inputs };
}
