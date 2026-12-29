// `npx wrangler` as a process of its own, for the tests that run the tool the way a job does
// (preprod-quiet-output.test.mjs): a directory on PATH holds an `npx` that starts this file.
// It is sqlite-wrangler.mjs with its databases kept in files, since a process is started for
// each command, and it talks as wrangler does around the result: a line of figures on stdout
// and one on stderr after every command that succeeds.
//
// WRANGLER_STANDIN names a directory:
//   plan.json     { dump, oneTransaction, live, afterImport, fail }
//                   dump         the text the export of the live database writes
//                   live         true when live.sqlite stands for the live database
//                   afterImport  SQL run on the twin once the dump has loaded: a copy that
//                                loads and is not the export
//                   fail         [{ when, code, stdout, stderr }]: a command whose arguments,
//                                joined by a space, match the pattern `when` is not run and
//                                answers this instead
//   twin.sqlite   the pre-prod database
//   live.sqlite   the live one, for `migrate --env production`
//   calls.jsonl   one line for each command it was given
//
// Like sqlite-wrangler.mjs it is a stub of wrangler, not of D1.

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sqliteWrangler } from "./sqlite-wrangler.mjs";

/** What wrangler 4.152.0 prints after a remote file ran, in its own words, and what it may warn of. */
const CHATTER = {
  stdout: "🚣 Executed 51022 queries in 812.44ms (104233 rows read, 51022 rows written)\n   Database is currently at bookmark 0000beef-0000cafe.\n",
  stderr: "▲ [WARNING] 51022 rows took 812.44ms; the database is now 12.4 MB\n",
};

const dir = process.env.WRANGLER_STANDIN;
if (!dir) {
  process.stderr.write("wrangler-process.mjs: WRANGLER_STANDIN is not set\n");
  process.exit(2);
}
// `npx --yes wrangler@<version> <args>`
const args = process.argv.slice(4);
const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify(args)}\n`);

const failure = (plan.fail ?? []).find(({ when }) => new RegExp(when).test(args.join(" ")));
let res;
if (failure) {
  res = { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
} else {
  const { wrangler } = sqliteWrangler({
    dump: plan.dump,
    oneTransaction: plan.oneTransaction ?? true,
    afterImport: plan.afterImport ? (twin) => twin.exec(plan.afterImport) : null,
    twinFile: join(dir, "twin.sqlite"),
    liveFile: plan.live ? join(dir, "live.sqlite") : null,
  });
  res = wrangler(args, { cwd: process.cwd(), env: process.env });
  // With --json the whole of stdout is the answer, so wrangler's own lines go to stderr only.
  if (res.code === 0) res = { code: 0, stdout: args.includes("--json") ? res.stdout : `${res.stdout}${CHATTER.stdout}`, stderr: `${res.stderr}${CHATTER.stderr}` };
}
process.stdout.write(res.stdout);
process.stderr.write(res.stderr);
process.exitCode = res.code;
