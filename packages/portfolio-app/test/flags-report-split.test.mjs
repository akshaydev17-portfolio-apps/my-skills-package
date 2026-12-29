// `flags report`: the merged changes of a release, split into "not behind a switch" and
// "behind a switch" by the `Flag:` line of each commit message. Anything the tool cannot be
// sure of is counted as not behind a switch: the side that goes live with the release.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../skills/portfolio-app/scripts/portfolio-app.mjs";
import { MERGED_FORMAT, flagLines, parseMerged, splitMerged } from "../skills/portfolio-app/scripts/lib/flags.mjs";
import { SHA_A, SHA_B } from "./preprod-helpers.mjs";
import { DECLARED, REPO, cli, cloneOf, flagsWorld, isWrite, writeConfig } from "./flags-helpers.mjs";

const report = (world) => cli(main, world, ["flags", "report", "--repo", REPO, "--clone", cloneOf(), "--config", writeConfig()]);
const changes = (out) => out.slice(out.indexOf("A release would move"), out.indexOf("\n\nFeatures behind a switch"));

test("a commit message says what the change is behind: Flag: <name>, several names, or none with a reason", () => {
  assert.deepEqual(flagLines("Adds the figures.\n\nFlag: mp-attendance\n"), { stated: true, names: ["mp-attendance"], none: false, unread: [] });
  assert.deepEqual(flagLines("flag:  mp-attendance, mp-attendance-chart  \n").names, ["mp-attendance", "mp-attendance-chart"]);
  assert.deepEqual(flagLines("Flag: none (a fix to a page that is already live)"), { stated: true, names: [], none: true, unread: [] });
  // A squash commit that lists its commits' messages: each line counts, indented or after a bullet.
  assert.deepEqual(flagLines("* add the figures\n\n  Flag: mp-attendance\n\n* fix the footer\n\n* Flag: none (footer)\n"), { stated: true, names: ["mp-attendance"], none: true, unread: [] });
  // Not a line of its own, or no line at all: nothing is stated.
  assert.equal(flagLines("This is behind a Flag: mp-attendance, see below").stated, false);
  assert.equal(flagLines("").stated, false);
  assert.equal(flagLines(undefined).stated, false);
  // A value that is no switch name is kept as unread, never taken for one.
  assert.deepEqual(flagLines("Flag: MP Attendance!").unread, ["MP Attendance!"]);
  assert.deepEqual(flagLines("Flag:").unread, [""]);
  assert.deepEqual(parseMerged(`\x1eone\x1fbody a\nFlag: x\n\n\x1etwo\x1f\n`), [{ subject: "one", body: "body a\nFlag: x\n\n" }, { subject: "two", body: "\n" }]);
  assert.deepEqual(parseMerged("\n"), []);
});

test("a change is behind a switch only when every line of it names a switch the commit to be released declares", () => {
  const split = (commits, on = []) => splitMerged(commits, { declared: DECLARED, onAfter: (name) => on.includes(name) });
  assert.deepEqual(split([
    { subject: "figures", body: "Flag: mp-attendance" },
    { subject: "chart and figures", body: "Flag: mp-attendance-chart, mp-attendance" },
    { subject: "typo", body: "Flag: none (a typo)" },
    { subject: "no line", body: "just words" },
    { subject: "wrong name", body: "Flag: mp-atendance" },
    { subject: "two wrong names", body: "Flag: yes please" },
    { subject: "half", body: "Flag: bill-search\nFlag: none (the footer)" },
  ]), {
    behind: ["figures   [mp-attendance]", "chart and figures   [mp-attendance-chart, mp-attendance]"],
    notBehind: [
      "typo",
      'no line   (no "Flag:" line)',
      'wrong name   (says "Flag: mp-atendance", which the commit to be released does not declare)',
      'two wrong names   (says "Flag: yes, please", which the commit to be released does not declare)',
      'half   (one part is behind bill-search, another says "Flag: none")',
    ],
    unstated: 1,
  });
  assert.deepEqual(split([{ subject: "bad", body: "Flag: Not A Name" }]).notBehind, ['bad   (its "Flag:" line could not be read: Not A Name)']);
  // Behind a switch that is on in live after the release: it is said, because it shows at once.
  assert.deepEqual(split([{ subject: "tune the figures", body: "Flag: mp-attendance" }], ["mp-attendance"]).behind,
    ["tune the figures   [mp-attendance]   mp-attendance is ON in live after this release, so this shows with it"]);
});

test("flags report splits the merged changes, and asks git for each commit's subject and message", async () => {
  const world = flagsWorld({ on: { production: ["bill-search"], preprod: ["mp-attendance", "bill-search"] } });
  world.local.merged = [
    { subject: "search: match on bill numbers too", body: "Flag: bill-search" },
    { subject: "add attendance figures", body: "The figures, off until judged.\n\nFlag: mp-attendance" },
    { subject: "fix the footer link", body: "Flag: none (a fix to what is live)" },
    "bump a dependency",
  ];
  const r = await report(world);
  assert.equal(r.code, 0, r.out);
  assert.equal(changes(r.out), `A release would move live from aaaaaaa to bbbbbbb. 4 merged changes:
  not behind a switch (goes live with the release): 2
    - fix the footer link
    - bump a dependency   (no "Flag:" line)
  behind a switch (shows only where its switch is on): 2
    - search: match on bill numbers too   [bill-search]   bill-search is ON in live after this release, so this shows with it
    - add attendance figures   [mp-attendance]
  A change counts as behind a switch only when its commit message says so, on a line "Flag: <name>". One with no such line is counted as not behind a switch.`);
  const log = r.proc.calls.find((c) => c.cmd === "git" && c.args.includes("log"));
  assert.deepEqual(log.args.slice(2), ["log", "--first-parent", `--format=${MERGED_FORMAT}`, `${SHA_A}..${SHA_B}`]);
  assert.deepEqual(r.http.calls.filter(isWrite), [], "the view reads only");

  // Every change says what it is behind: no footnote, and an empty side says "none".
  world.local.merged = [{ subject: "add attendance figures", body: "Flag: mp-attendance" }];
  const one = changes((await report(world)).out);
  assert.equal(one, `A release would move live from aaaaaaa to bbbbbbb. 1 merged change:
  not behind a switch (goes live with the release): none
  behind a switch (shows only where its switch is on): 1
    - add attendance figures   [mp-attendance]`);

  // More than thirty on a side are counted, not all printed.
  world.local.merged = Array.from({ length: 33 }, (_, i) => `change ${i + 1}`);
  const many = changes((await report(world)).out);
  assert.match(many, /not behind a switch \(goes live with the release\): 33\n/);
  assert.match(many, /- change 30 {3}\(no "Flag:" line\)\n {4}… and 3 more\n/);
});
