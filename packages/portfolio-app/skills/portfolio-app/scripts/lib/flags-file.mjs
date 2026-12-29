// flags.json: the one file in which an app declares its feature switches, and the checks an
// app's CI runs on it at merge. Pure functions: text in, findings out.
//
//   {
//     "version": 1,
//     "flags": {
//       "mp-attendance": {
//         "description": "Each MP's attendance figures on their page.",   for the owner and reviewers
//         "release_note": "MP pages now show attendance figures.",        for visitors, on the release-notes page
//         "default": "off",                                               the only value there is
//         "depends_on": [],                                               switches that must be on for this one to be on
//         "added": "2026-12-30",
//         "pr": "https://github.com/<owner>/<repo>/pull/<number>",
//         "look_at": "/elections/india/mp/"                               optional: where to look, under the site
//       }
//     },
//     "retired": [{ "name": "old-banner", "settled": "on", "removed": "2027-01-20", "pr": "https://github.com/…/pull/9" }]
//   }
//
// A switch is off until someone turns it on in an environment's store: the file cannot say
// otherwise. `retired` keeps the name of every switch that was removed, so a name is never
// used twice and an old stored value can never attach itself to a new feature.

export const FLAGS_FILE = "flags.json";
export const FLAG_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/;
const FLAG_FIELDS = ["description", "release_note", "default", "depends_on", "added", "pr", "look_at"];
const RETIRED_FIELDS = ["name", "settled", "removed", "pr"];
const MAX_NAME = 64;
const MAX_LINE = 200;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isDate = (v) => typeof v === "string" && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
/** One line a person reads: not empty, no line break or control character, no markup, not too long. */
function lineProblem(value) {
  if (typeof value !== "string" || value.trim() === "") return "must be a sentence";
  if (value !== value.trim()) return "must not start or end with a space";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "must be one line";
  if (/[<>]/.test(value)) return "must be plain words, without < or >";
  if (value.length > MAX_LINE) return `must be at most ${MAX_LINE} characters`;
  return null;
}

/** An empty declaration: what an app with no flags.json has. */
export const emptyDeclaration = () => ({ version: 1, flags: {}, retired: [] });

/**
 * Reads the text of a flags.json. Returns `{ declaration, problems }`: `problems` is a list
 * of sentences, empty when the file is sound; `declaration` is `{ version, flags, retired }`
 * with every sound entry (so a later check can still say something useful about a file with
 * one bad entry).
 */
export function parseFlagsFile(text) {
  const problems = [];
  const declaration = emptyDeclaration();
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return { declaration, problems: [`${FLAGS_FILE} is not JSON: ${err.message}`] };
  }
  if (!isObject(doc)) return { declaration, problems: [`${FLAGS_FILE} must be an object with "version", "flags" and "retired"`] };
  for (const key of Object.keys(doc)) if (!["version", "flags", "retired"].includes(key)) problems.push(`unknown top-level field "${key}"`);
  if (doc.version !== 1) problems.push(`"version" must be 1`);
  if (!isObject(doc.flags)) problems.push(`"flags" must be an object of switches by name`);
  if (doc.retired !== undefined && !Array.isArray(doc.retired)) problems.push(`"retired" must be a list`);

  for (const [name, flag] of Object.entries(isObject(doc.flags) ? doc.flags : {})) {
    const at = `switch "${name}"`;
    const found = [];
    if (!FLAG_NAME.test(name) || name.length > MAX_NAME) found.push(`${at}: a name is lower-case letters, digits and single hyphens, at most ${MAX_NAME} characters`);
    if (!isObject(flag)) {
      problems.push(...found, `${at} must be an object`);
      continue;
    }
    for (const key of Object.keys(flag)) if (!FLAG_FIELDS.includes(key)) found.push(`${at}: unknown field "${key}"`);
    for (const key of ["description", "release_note"]) {
      const problem = lineProblem(flag[key]);
      if (problem) found.push(`${at}: "${key}" ${problem}`);
    }
    if (flag.default !== "off") found.push(`${at}: "default" must be "off"; a switch is turned on in an environment's store, never in this file`);
    if (!Array.isArray(flag.depends_on) || flag.depends_on.some((d) => typeof d !== "string")) found.push(`${at}: "depends_on" must be a list of switch names (empty when it depends on none)`);
    else {
      if (new Set(flag.depends_on).size !== flag.depends_on.length) found.push(`${at}: "depends_on" names a switch twice`);
      if (flag.depends_on.includes(name)) found.push(`${at} depends on itself`);
    }
    if (!isDate(flag.added)) found.push(`${at}: "added" must be a date, YYYY-MM-DD`);
    if (typeof flag.pr !== "string" || !PULL_REQUEST.test(flag.pr)) found.push(`${at}: "pr" must be the pull request's address, https://github.com/<owner>/<repo>/pull/<number>`);
    if (flag.look_at !== undefined && (typeof flag.look_at !== "string" || !/^\/[^\s<>"]*$/.test(flag.look_at) || flag.look_at.length > MAX_LINE)) found.push(`${at}: "look_at" must be a path starting with /`);
    problems.push(...found);
    if (found.length === 0) declaration.flags[name] = { ...flag, depends_on: [...flag.depends_on] };
  }

  const retiredNames = new Set();
  for (const [index, entry] of (Array.isArray(doc.retired) ? doc.retired : []).entries()) {
    const at = `retired entry ${index + 1}`;
    if (!isObject(entry) || typeof entry.name !== "string" || !FLAG_NAME.test(entry.name)) {
      problems.push(`${at} must be an object with the removed switch's "name"`);
      continue;
    }
    const found = [];
    for (const key of Object.keys(entry)) if (!RETIRED_FIELDS.includes(key)) found.push(`${at} ("${entry.name}"): unknown field "${key}"`);
    if (entry.settled !== "on" && entry.settled !== "scratched") found.push(`${at} ("${entry.name}"): "settled" must be "on" (the feature stayed) or "scratched" (it was removed)`);
    if (!isDate(entry.removed)) found.push(`${at} ("${entry.name}"): "removed" must be a date, YYYY-MM-DD`);
    if (typeof entry.pr !== "string" || !PULL_REQUEST.test(entry.pr)) found.push(`${at} ("${entry.name}"): "pr" must be the pull request's address`);
    if (retiredNames.has(entry.name)) found.push(`${at}: "${entry.name}" is retired twice`);
    if (isObject(doc.flags) && Object.prototype.hasOwnProperty.call(doc.flags, entry.name)) found.push(`"${entry.name}" is both a switch and retired: a retired name is never used again`);
    retiredNames.add(entry.name);
    problems.push(...found);
    if (found.length === 0) declaration.retired.push({ ...entry });
  }

  // Dependencies are judged against everything the file names, sound entry or not.
  const names = new Set(Object.keys(isObject(doc.flags) ? doc.flags : {}));
  for (const [name, flag] of Object.entries(declaration.flags)) {
    for (const dependency of flag.depends_on) {
      if (dependency === name) continue;
      if (retiredNames.has(dependency)) problems.push(`switch "${name}" depends on "${dependency}", which is retired`);
      else if (!names.has(dependency)) problems.push(`switch "${name}" depends on "${dependency}", which ${FLAGS_FILE} does not declare`);
    }
  }
  for (const cycle of cyclesOf(declaration.flags)) problems.push(`dependency cycle: ${[...cycle, cycle[0]].join(" → ")}`);
  return { declaration, problems };
}

/** Every dependency cycle among `flags`, each once, as a list of names starting at its smallest. */
export function cyclesOf(flags) {
  const cycles = new Map();
  const walk = (name, path) => {
    const at = path.indexOf(name);
    if (at !== -1) {
      const cycle = path.slice(at);
      const start = cycle.indexOf([...cycle].sort()[0]);
      const rotated = [...cycle.slice(start), ...cycle.slice(0, start)];
      cycles.set(rotated.join(" "), rotated);
      return;
    }
    for (const dependency of flags[name]?.depends_on ?? []) if (dependency in flags && dependency !== name) walk(dependency, [...path, name]);
  };
  for (const name of Object.keys(flags)) walk(name, []);
  return [...cycles.values()];
}

/** Every switch `name` needs, directly or through others, each once; a cycle ends the walk. */
export function dependenciesOf(flags, name, seen = new Set()) {
  for (const dependency of flags[name]?.depends_on ?? []) {
    if (seen.has(dependency) || dependency === name) continue;
    seen.add(dependency);
    dependenciesOf(flags, dependency, seen);
  }
  return [...seen];
}

/** Every switch that needs `name`, directly or through others, each once. */
export function dependantsOf(flags, name) {
  return Object.keys(flags).filter((other) => other !== name && dependenciesOf(flags, other).includes(name));
}

// ---------------------------------------------------------------------------------------------
// Which switches the code reads.
//
// Cheap on purpose: a text search of the tracked source files for a call of the OpenFeature
// boolean evaluation whose first argument is a string literal. It finds
//     client.getBooleanValue("name", false)      getBooleanDetails("name", false)       JavaScript, TypeScript
//     client.get_boolean_value("name", False)    get_boolean_details("name", False)     Python
// and any function named with --reader-call, by the first string literal among its arguments.
// It does not run or parse the code, so: a call inside a comment or a string counts as a
// read; a name built at run time cannot be seen (such a call is listed, and does not fail
// the check); a read through a wrapper is seen only when the wrapper is named.

const SOURCE = /\.(?:[cm]?[jt]sx?|py|vue|svelte|astro)$/;
const SKIPPED = /(?:^|\/)(?:node_modules|vendor|dist|build|\.next|\.open-next|tests?|__tests__|fixtures)\/|(?:\.|_)(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)conftest\.py$|(?:^|\/)flags-provider\.mjs$/;
const STANDARD_CALLS = ["getBooleanValue", "getBooleanDetails", "get_boolean_value", "get_boolean_details"];

/** Whether the usage scan reads a tracked file. */
export const isScanned = (path) => SOURCE.test(path) && !SKIPPED.test(path);

/**
 * Scans `files` (`[{ path, text }]`). Returns `{ reads, dynamic, defaultsOn }`: `reads` maps a
 * switch name to the places that read it, `dynamic` lists calls whose name is not a literal,
 * `defaultsOn` lists reads whose default value is written as true.
 */
export function scanReads(files, { readerCalls = [] } = {}) {
  const reads = new Map();
  const dynamic = [];
  const defaultsOn = [];
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const calls = new RegExp(`(?<![\\w$])(${[...STANDARD_CALLS, ...readerCalls].map(escape).join("|")})\\s*\\(`, "g");
  const literal = /^\s*(["'`])([^"'`\n]*)\1/;
  for (const { path, text } of files) {
    for (const match of text.matchAll(calls)) {
      const line = text.slice(0, match.index).split("\n").length;
      const where = `${path}:${line}`;
      const rest = text.slice(match.index + match[0].length, match.index + match[0].length + 400);
      let found = literal.exec(rest);
      if (!found && !STANDARD_CALLS.includes(match[1])) {
        // A wrapper may take the switch's name after other arguments: the first literal before the call closes.
        const inside = rest.split(")")[0];
        const later = /(["'`])([^"'`\n]*)\1/.exec(inside);
        if (later) found = [later[0], later[1], later[2]];
      }
      if (!found) {
        // A definition is not a read: `function name(…`, `def name(…`, or a method `name(…) {`.
        const before = text.slice(Math.max(0, match.index - 12), match.index);
        const isDefinition = /(?:function|def)\s+$/.test(before) || (!/\.\s*$/.test(before) && /^[^()]*\)\s*\{/.test(rest));
        if (!isDefinition) dynamic.push(where);
        continue;
      }
      const name = found[2];
      if (!reads.has(name)) reads.set(name, []);
      reads.get(name).push(where);
      if (STANDARD_CALLS.includes(match[1]) && /^\s*,\s*(?:true|True)\b/.test(rest.slice(found[0].length))) defaultsOn.push(`${where} ("${name}")`);
    }
  }
  return { reads, dynamic, defaultsOn };
}

/**
 * What the usage scan says about a declaration: `{ problems, notes }`. A switch read but not
 * declared, one declared but never read, a retired name still read and a default written as
 * true are problems; a call whose name could not be read is a note.
 */
export function usageFindings(declaration, scan) {
  const problems = [];
  const notes = [];
  const retired = new Set(declaration.retired.map((r) => r.name));
  for (const [name, places] of [...scan.reads].sort(([a], [b]) => a.localeCompare(b))) {
    const where = `${places[0]}${places.length > 1 ? ` and ${places.length - 1} more` : ""}`;
    if (retired.has(name)) problems.push(`"${name}" is retired but still read at ${where}`);
    else if (!(name in declaration.flags)) problems.push(`"${name}" is read at ${where} but ${FLAGS_FILE} does not declare it`);
  }
  for (const name of Object.keys(declaration.flags)) {
    if (!scan.reads.has(name)) problems.push(`"${name}" is declared but nothing reads it: remove the entry (to "retired", if it was ever merged) or add the code that reads it`);
  }
  for (const where of scan.defaultsOn) problems.push(`${where} is read with a default of true: a switch's default is off`);
  for (const where of scan.dynamic) notes.push(`${where} reads a switch whose name is not written as a literal; the check cannot tell which`);
  return { problems, notes };
}
