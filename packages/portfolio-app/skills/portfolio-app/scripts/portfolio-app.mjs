#!/usr/bin/env node
// portfolio-app — set up a new sub-app of the site, and check that it is behind Access.
//
//   portfolio-app bootstrap --repo <owner/name> --path /<prefix> [--public | --public-path <path>…] [--d1 <name>] [--clone <dir>] [--wrangler <path>] [--access-vars] [--apply]
//   portfolio-app verify --path /<prefix> [--public-path <path>…] [--domain <host>] [--team <team>]
//
// and, for the pre-prod copy of the site (`--env preprod`):
//
//   portfolio-app bootstrap-site | bootstrap --env preprod | check-env | check-access | check-workers
//                 | migrate | seed | verify-deploy | status | release-gate | release-tag | rollback | verify --env preprod
//                 | check-bindings | audit-read
//
// and, once a year, for the pre-prod keys:
//
//   portfolio-app keys renew [--config <file>] [--keys <file>]
//
// and, for the mails about pre-prod keys and the backups:
//
//   portfolio-app key-watch [--config <file>] [--apply]
//
// and, for feature switches (one key-value store for each app and environment):
//
//   portfolio-app flags check | status | on | off | record-check | report | release | rolled-back | before-notes | withdraw-note | notes | log | restore
//   portfolio-app bootstrap [--env preprod] --flags-only
//
// This file only wires the real world (fetch, child processes, the filesystem) into the
// library under ./lib, where every function takes its dependencies as arguments.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { defaultSettingsPath, deployWatch, parseSettings } from "./lib/key-watch.mjs";
import { normalizePrefix, normalizePublicPath, workerRoute } from "./lib/prefix.mjs";
import { verifyHost, verifyPath } from "./lib/verify.mjs";
import { resolveWranglerPath } from "./lib/wrangler-config.mjs";
import { BACKUP_BUCKET, applyBackup, planBackup } from "./lib/backup.mjs";
import { applyBootstrap, formatPlan, planBootstrap } from "./lib/bootstrap.mjs";
import { defaultKeysPath, parseKeys, renewKeys } from "./lib/keys-renew.mjs";
import { readHidden } from "./lib/prompt.mjs";
import { applyRestore, confirmRestore, formatRestorePlan, listSnapshots, pickSnapshot, planRestore, readSnapshot } from "./lib/restore.mjs";
import {
  POLICY_NAME, SETUP_TOKEN_ACCOUNT, defaultConfigPath, deployCredentials, isInsideGitWorkTree, keychainRead, parseConfig,
} from "./lib/local.mjs";
import { argvFromInputs } from "./lib/action-inputs.mjs";
import { checkProductionAccess, inspectHostAccess, tokenExpiry } from "./lib/check-access.mjs";
import { checkEnv, formatCheckEnv } from "./lib/check-env.mjs";
import { checkBindings } from "./lib/check-bindings.mjs";
import { auditRead, formatAuditRead } from "./lib/audit-read.mjs";
import { listAccessApps, listAccessPolicies, listServiceTokens, withoutAccount } from "./lib/cloudflare.mjs";
import { bindingsOf, configProblem, loadWorkerConfigs, workersOf } from "./lib/configs.mjs";
import { OWNER_EMAIL_SECRET, checkContactColumns, liveDatabases, loadContacts, ownerAddress } from "./lib/contacts.mjs";
import { migrateConfig, seedConfig } from "./lib/data.mjs";
import { applyRollback, formatStatus, fullSha, planRollback, releaseGate, runningVersion, verifyDeploy } from "./lib/deploys.mjs";
import { PREPROD, PREPROD_DATA, PRODUCTION, SERVICE_TOKEN_NAME, parseEnvironment, preprodHost } from "./lib/env.mjs";
import {
  MERGED_FORMAT, declarationAt, describeChange, describeOn, draftEntry, emptyState, envName, findStore, flipRequestProblems, formatAfterReport, formatEntry, formatReport,
  formatStatus as formatFlagStatus, lastLiveState, lookupStore, nextState, parseMerged, planFlip, readLog, readNotes, readState, rollbackSwitchOffs, runningCommit, servedNotes, servedOn,
  shownBy, sinceLastRelease, storedOn, writeEntry,
} from "./lib/flags.mjs";
import { checksKey, readChecks, requiredChecks, withCheck } from "./lib/flags-checks.mjs";
import { addBefore, beforeLines, emptyRecord, firstVersion, goLive, holderOf, holdsNote, lastVersion, readRecord, recordProblem, versionOf, versionProblem, withdrawNote, withdrewNote } from "./lib/release-record.mjs";
import { applyReleaseTag, planReleaseTag } from "./lib/release-tag.mjs";
import { isVersion } from "../reader/flags-provider.mjs";
import { applyFlagStore, applyStoreBackup, formatFlagStorePlan, planFlagStore, usesFlags } from "./lib/flags-bootstrap.mjs";
import { FLAGS_FILE, emptyDeclaration, isScanned, lineProblem, parseFlagsFile, scanReads, usageFindings } from "./lib/flags-file.mjs";
import { ENTRY_ID, LostWrite, SEEN_WAIT, openStore } from "./lib/flags-docs.mjs";
import { FLAGS_BINDING, createStore, listStores, permissionError, readKey, storeName } from "./lib/flags-store.mjs";
import { cloneRepo } from "./lib/local.mjs";
import { RELEASE_BRANCH, applyBranchRestriction, checkBranchRestriction, planBranchRestriction, restrictedEnvironments } from "./lib/branch-policy.mjs";
import { applyPreprodBootstrap, formatPreprodPlan, planPreprodBootstrap } from "./lib/preprod.mjs";
import { applySite, formatSitePlan, planSite } from "./lib/site.mjs";
import { applyWorkers, checkWorkers, liveWorkerNames, planWorkers } from "./lib/workers.mjs";

const USAGE = `usage:
  portfolio-app bootstrap --repo <owner/name> --path /<prefix> [--public | --public-path <path>…]
                          [--d1 <name>] [--clone <dir>] [--wrangler <path>] [--access-vars] [--config <file>] [--apply]
      Plans (default) or applies (--apply) the setup steps for a sub-app:
      a Cloudflare Access app for the path, its D1 database id in backend/wrangler.jsonc,
      and the GitHub "production" environment secrets. Each Access app it creates or finds
      is printed with its AUD tag (not a secret; the app's Worker checks Access tokens
      against it). It also restricts the GitHub environment "production" to jobs from the
      main branch, and creates each Worker of the clone that Cloudflare does not report, as
      an inert placeholder (no route, workers.dev and previews off), then waits until
      Cloudflare reports it: an app's first deploy must not be what creates its Workers. A
      deployed Worker is left exactly as it is; one that still serves the placeholder is
      waited for again, and has workers.dev and previews turned off if they are not. This
      step uses the deploy token.
      --wrangler <path> names the Worker config when it is not backend/wrangler.jsonc:
      a path inside --clone (say shell/wrangler.jsonc). It replaces that file everywhere
      the tool reads or writes it. The D1 step replaces REPLACE_AFTER_d1_create or
      00000000-0000-0000-0000-000000000000 in a database_id.
      --access-vars (off by default; not with --public) also sets two non-secret variables
      in the GitHub "production" environment: ACCESS_AUD (the sign-in Access app's AUD tag)
      and ACCESS_TEAM_DOMAIN (<team>.cloudflareaccess.com, from the config). The plan shows
      both lines; a variable that already holds the value is left alone.
      --public makes the path reachable by anyone: no Access step; instead the R2 bucket
      named in wrangler.jsonc and the one Worker route /<prefix>* (it replaces the Worker's
      old /<prefix> + /<prefix>/* routes, which miss /<prefix>?<query>). The Worker must
      pass every path outside /<prefix> and /<prefix>/… to the origin with fetch(req).
      --public-path (repeatable) makes a mixed app: signed in by default, plus a Bypass
      app "<repo name> (public)" on exactly the listed paths. Each is /<prefix>,
      /<prefix>/ (exactly the trailing-slash path, and only alongside /<prefix>),
      /<prefix>/<path> or /<prefix>/<path>/*, inside the prefix. A path without /* is
      public on its own: the Allow app also gets a narrowing <path>/* for it (none for
      /<prefix> or /<prefix>/), so the paths under it stay behind sign-in, and one is
      checked. A newly listed path is added to an existing "<repo name> (public)". If
      the check fails after the run added /<prefix>/, apply takes that one destination
      out again; nothing else is removed.
  portfolio-app verify --path /<prefix> [--public-path <path>…] [--domain <host>] [--team <team>]
                       [--config <file>]
      Exits 0 only when the path redirects to Cloudflare Access (with --public-path:
      the private paths, a child of each exact public path among them, redirect and
      every listed public path answers signed out).
      Needs no token.

pre-prod (preprod.<domain>, every app behind one sign-in app; the README has the whole contract):
  portfolio-app bootstrap-site --env preprod [--config <file>] [--apply]
      Once for the site. Plans (default) or applies the one Access app that covers the whole
      pre-prod hostname, and the service token "preprod-checks" (it never expires) with its
      Service Auth policy on that app only. The token's secret goes to the keychain.
      The same run sets up the backup of the switch stores, live and pre-prod: a private bucket
      "site-settings-backup" whose objects cannot be deleted for 90 days and go after 400, and a
      Worker of that name, holding no API key, that copies every store into it daily.
  portfolio-app bootstrap --env preprod --repo <owner/name> [--clone <dir>] [--wrangler <path>…]
                          [--access-vars] [--config <file>] [--apply]
      An app's pre-prod twins: D1 <db>-preprod (its id written into env.preprod), R2
      <bucket>-preprod, each Worker <worker>-preprod that Cloudflare does not report (created
      as an inert placeholder with no route, workers.dev and previews off, then waited for
      until Cloudflare reports it; a deployed Worker is left exactly as it is, and one that
      still serves the placeholder is waited for again), the GitHub
      "preprod" environment with the account id, this app's own pre-prod deploy token (keychain
      cloudflare-preprod-token-<repo name>, never the live one; the entry is deleted once
      GitHub has it) and the service token, for an app with a database the "preprod-data"
      environment with the data token (keychain cloudflare-preprod-data-token; set over the
      one that is there, and the entry is kept), and the Worker secrets listed in
      preprod/secrets.json. For an app that declares a column, contact or free text, it sets
      the secret PREPROD_OWNER_EMAIL from the config. It also restricts the GitHub environments "preprod", "preprod-data" and
      "production" to jobs from the main branch. No Access app is created: the whole-host one must exist.
      --access-vars sets ACCESS_AUD and ACCESS_TEAM_DOMAIN in "preprod" only.
  portfolio-app check-env [--domain <host>] [--clone <dir>] [--wrangler <path>…] [--path /<prefix>…]
                          [--allow-cron "<expr>"…] [--allowed-destination <email>…]
                          [--repo <owner/name>] [--files-only]
      Refuses a Worker config whose env.preprod could touch a live resource. Needs no
      Cloudflare token. --path names the live route prefixes of a Worker whose routes are
      attached outside its config. --allow-cron names a cron that runs in pre-prod too.
      It also refuses a repo with a database and no preprod/contact-columns.json entry for
      it: the columns that store a person's email address, whole or in free text, or an
      empty list. The file may also list a column whose values hold an at sign and are not
      addresses, as "notAddress" with a reason and a pattern; the form of that entry is
      checked here (the rules: "Contact columns" in the README).
      With --repo it also asks GitHub (through gh) whether the environments "preprod",
      "production" and, for an app with a database, "preprod-data" take jobs from the main
      branch only, and refuses when one does not;
      --files-only skips that. The check-env action names the job's own repo by default.
  portfolio-app check-access --env preprod [--domain <host>]
  portfolio-app check-access --env production --path /<path> [--protected-path <path>…]
                          [--public-path <destination>…] [--public] [--domain <host>]
      Asks the Cloudflare API whether the sign-in layout is as it should be, before a
      deploy. preprod: one app over the whole host, nothing else on it, no Bypass.
      production: each --protected-path asks for sign-in, and an app that lets anyone in
      holds nothing under --path but the --public-path destinations.
  portfolio-app check-workers --env <preprod|production> [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
      Asks Cloudflare, on the three endpoints a deploy asks and five rounds in a row (about
      12 seconds a Worker), whether every Worker the job is about to deploy exists, and
      refuses at the first round in which one does not, naming the bootstrap command
      that creates it. In production it runs before migrate, so nothing is migrated for a
      deploy that would have to create a Worker; in preprod the preprod-data job has already
      migrated the disposable copy. Reads only: it never creates anything.
  portfolio-app migrate --env <preprod|production> [--clone <dir>] [--wrangler <path>…]
      Applies pending D1 migrations: bookmark, apply, foreign-key check, and which tables'
      row counts changed. In
      preprod a pending migration first refreshes the database from prod, as seed does. After
      it the declared contact columns are proved again, the free-text columns are redacted
      again and every column but the contact columns is scanned again. As in seed, a value
      that breaks the declared shape of a "notAddress" column fails the run and empties the
      database, and such a column that the copy does not store is not an error.
  portfolio-app seed --env preprod [--clone <dir>] [--wrangler <path>…]
      Replaces each pre-prod database with a copy of prod and clears it of other people's
      email addresses (the owner's is kept: PREPROD_OWNER_EMAIL). preprod/contact-columns.json
      names the columns: a contact column's value becomes user-<id>@preprod.invalid, which is
      proved; an address inside a free-text column becomes redacted@preprod.invalid in place.
      It runs preprod/after-seed.sql, then scans every column but the contact columns: an
      email address in a column the file does not name fails the seed, and the database is
      emptied. So does a value in a "notAddress" column that breaks its declared shape (the
      rules: "Contact columns" in the README); such a column that the copy does not store is
      not an error. A declared contact column prod does not have fails it: migrate is the
      command for a column a pending migration brings.
      Of the comparison of the copy with the export it prints one line, "counts match: yes"
      or "counts match: no", and fails on no. Neither seed nor migrate prints a row count or
      any other figure about the data, nor how many migrations: a deploy log may be public.
  portfolio-app verify-deploy --env <env> --sha <commit> [--clone <dir>] [--wrangler <path>…]
      Exits 0 only when Cloudflare says every Worker of the app is running that commit.
  portfolio-app status --env <env> [--clone <dir>] [--wrangler <path>…]
      Prints the commit each Worker is running. Reads only.
  portfolio-app check-bindings [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
      Asks Cloudflare what each pre-prod Worker is wired to, and refuses anything that is not
      the pre-prod twin of the live config's binding, a workers.dev or preview address that is
      on, and a route or Custom Domain off preprod.<zone>. Reads only.
  portfolio-app audit-read [--d1-key <token name>…]
      Reads the account's audit log (48 hours back) and reports every call a token named
      preprod-… made that no deploy job makes: preprod-data may call D1 only; preprod-<app>
      its own -preprod Workers, the Access layout and the zone's routes; --d1-key names one
      that may also call D1. Exits 1 on any such call. Reads only. Needs a read-only token with
      Account API Tokens Read and Audit Logs Read in CLOUDFLARE_API_TOKEN.
  portfolio-app release-gate --repo <owner/name> --sha <commit> [--version vX.Y.Z] [--clone <dir>]
                          [--wrangler <path>…]
      Before a release, and before anything is deployed. Exits 0 only when the commit is on
      the default branch, GitHub's newest preprod deployment of it succeeded, every pre-prod
      Worker is running it now and is wired to pre-prod alone (check-bindings), and the version the release is started with is one live's
      record of the release could take: pre-prod's release record holds the commit under
      exactly that version, and live's holds it so or can take it. Without --version it
      passes only while live's record holds no version. The version rule is the one flags
      release and release-tag ask after the deploy, asked before it. Whether the commit is an
      earlier release than the one recorded as live is asked only when flags release records
      it. Reads only.
  portfolio-app release-tag --sha <commit> --version vX.Y.Z [--repo <owner/name>] [--clone <dir>]
                          [--wrangler <path>…] [--apply]
      For the last step of an app's release job. Plans (default) or creates (--apply) the tag
      vX.Y.Z on the app's repository at the released commit, and pushes that one tag without
      force. Refuses unless live runs the commit, the commit is on main, live's release record
      holds the commit under that version or can take it, and pre-prod's holds it under that
      version now. A tag of that name on another commit is refused and never moved;
      one that already names the commit is left as it is.
  portfolio-app rollback --env <env> --to <commit> [--clone <dir>] [--wrangler <path>…] [--apply]
      Plans (default) or applies a rollback of each Worker, in the order of --wrangler,
      to the version deployed from that commit.
  portfolio-app rollback --env production --to <commit> --broken "<what broke>" --seen <what showed it>
                          --by <name> [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…] [--apply]
      A broken live release. The same rollback, and with it, in one write to the app's live
      switch store: every switch that was not on when that version was last live is switched
      off, the rollback is recorded, and the release notes recorded since are withdrawn. Then
      it prints the report the owner is owed. It turns nothing on. It needs no word from the
      owner beforehand; the report is owed at once.
      The Workers never wait for the store. Exits 1 when something is left to do, and says what.
  portfolio-app verify --env preprod [--path /<prefix>] [--domain <host>] [--team <team>]
      Exits 0 only when the pre-prod hostname redirects to Cloudflare Access.
  The commands a deploy job runs take the token of the job's GitHub environment from
  CLOUDFLARE_API_TOKEN and the account from CLOUDFLARE_ACCOUNT_ID, or the live deploy token
  from the keychain and the account from the config when those are not set.
  Only bootstrap, bootstrap-site and flags restore read the setup token.

feature switches (one key-value store for each app and environment; the README has the whole contract):
  portfolio-app flags check [--clone <dir>]
      For an app's CI. Refuses a flags.json with a malformed entry, an unknown dependency, a
      dependency cycle or a name used before; a switch the code reads but the file does not
      declare; and a declared switch nothing reads. The code is searched as text, in the
      tracked source files, for getBooleanValue("<name>", …) and its kin. Needs no token.
  portfolio-app bootstrap [--env preprod] --flags-only --repo <owner/name> [--clone <dir>]
                          [--wrangler <path>…] [--apply]
      Plans (default) or creates the app's switch store for that environment, <repo>-flags
      or <repo>-flags-preprod, and says which token lacks "Workers KV Storage: Edit" if one
      does. bootstrap without --flags-only does the same step for a repo with a flags.json.
  portfolio-app flags status --env <env> [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
      Every switch of that environment: on or off, since when, what holds it off. Reads only.
  portfolio-app flags on --env <env> --flag <name>… --by <name> [--word "<the owner's words>"]
  portfolio-app flags off --env <env> --flag <name>… --by <name>
                          [--word "<the owner's words>" | --broken "<what broke>" --seen <what showed it>]
                          [--with-dependants]
      Turns switches, in one write. A switch goes on only if the commit that environment
      runs declares it and everything it depends on is on or named with it. In production,
      on needs --word; off needs --word, or --broken and --seen for something broken, which
      also switches off whatever depends on it and prints the report the owner is owed.
      Pre-prod needs neither. Every flip is added to the store's log.
      In production, on also needs a check recorded on pre-prod (flags record-check) for the
      commit live runs, made while that switch was on there. So does a switch named with
      --flag in flags release or flags rolled-back.
  portfolio-app flags record-check --env preprod --sha <commit> --checked "<which checks passed>"
                          --by <name> [--run <address of the run>] [--flag <name>…]
      Records, in pre-prod's store, that the checks passed on pre-prod at that commit, and
      which switches pre-prod served as on at that moment. Refuses unless pre-prod is running
      that commit; with --flag, unless each named switch is on there. That the checks passed
      is the caller's statement: the tool does not run them. It turns nothing.
  portfolio-app flags report [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
      What a release of pre-prod's commit would do to live, as text for a message: whether
      release-gate passes for it, under the version pre-prod's release record holds it as; the
      merged changes split into "not behind a switch" and "behind a switch" (by a line "Flag: <name>"
      or "Flag: none (<why>)" in each commit message; no such line counts as not behind one),
      each feature, its state in both places, what stays off, which features have no recorded
      check, the candidates for removal. Reads only.
  portfolio-app flags release --env <env> --sha <commit> --by <name> [--version vX.Y.Z]
                          [--word "<the owner's words>"] [--note "<one line>"…] [--flag <name>…]
      Records a release after it ran: the commit, its version, the approved one-line notes
      for changes that have no switch, and the switches turned on with it (each named). In
      production it needs --word. A switch that the release itself turns on is named like any
      other. The release-notes page shows the notes under the version. Live's record is the
      only authority on versions. In production a commit gets one version once, higher than
      every version live recorded, and pre-prod must hold the commit under it: record it
      there first. On pre-prod a version is a preview label: it is refused only when it is not
      higher than live's highest, unless live holds it for this same commit. There a label may
      move to another commit (the notes recorded under it on the one it leaves are withdrawn,
      so give them again) and a commit may take another label (its notes go with it). Once an
      environment has a version, a commit that has none is refused without --version.
  portfolio-app flags rolled-back --env <env> --to <commit> --by <name>
                          [--word "<the owner's words>" | --broken "<what broke>" --seen <what showed it>]
                          [--flag <name>…]
      Records that a rollback has put an earlier recorded release back: the notes recorded for
      the releases after it are withdrawn from the release-notes page. It rolls nothing back.
      In production it needs --word, or --broken and --seen; --flag needs --word. It takes no
      --version: every release keeps the one it was recorded with.
  portfolio-app flags before-notes --env <env> --note "<one line>"… --by <name> [--word "<the owner's words>"]
      Records lines for what changed before the app had versions: they belong to no release
      and no date. The page shows them last, under "Before vX.Y.Z", the first version that
      environment recorded, and not at all until it has recorded one. Lines that were recorded
      with no version follow them in that block by themselves. In production it needs --word.
  portfolio-app flags withdraw-note --env <env> --note "<the note, word for word>" --reason "<why>" --by <name>
      Takes one recorded note off the release-notes page, a line from before versions included.
      The record keeps it, with the reason.
  portfolio-app flags notes --env <env>
      Prints what the app's release-notes page serves: released features and approved notes.
  portfolio-app flags log --env <env> [--entry <id>]
      The newest flips, recorded checks, releases, rollbacks, restores, recorded and withdrawn notes; with --entry, one of them (and its after-report).
  portfolio-app flags restore --env <env> --from <YYYY-MM-DD> [--repo <owner/name>] [--clone <dir>] [--wrangler <path>…]
                          [--by <name> --word "<the owner's words>" --apply]
      Plans (default) or writes back what the app's switch store held in the backup's snapshot
      of that day, the newest complete one. The plan names every switch that goes on or off.
      --apply needs --by, and in production --word. Nothing is deleted from the store. A store
      that no longer exists is created again, with a new id that the Worker configs then need.
      It reads the setup token, so it runs on the owner's machine only.
  The flags commands other than check and restore read the deploy token, as status does.
  A read of the store can answer with what a key held before its last write, for a minute or
  more. So every command that writes to a store keeps a copy of each document it writes under
  a name used once, reads the newest copy and not an older answer, and says it is done only
  after it has read its own write back: it can wait up to three minutes, and exits 1 when the
  store still does not show the write. A command that finds two writes of one document that
  did not see each other refuses, and names the log entry whose write is not in it:
      --lost <entry id>…   on flags on, off, release, rolled-back, before-notes, withdraw-note,
                           record-check and rollback --broken: go on from the store as it is,
                           without what that entry wrote. Record again, with the same command,
                           what still holds. The entry is not asked about again, also when the
                           command has nothing else to change. The same option goes past a copy
                           that a refusal says is not listed, when waiting does not help; there
                           release-gate and release-tag take it too, and record nothing. flags
                           off --broken in production and rollback --broken go past it unasked.

  portfolio-app keys renew [--config <file>] [--keys <file>]
      Once a year, in a terminal on the owner's computer. Asks at a hidden prompt for a key made
      for this: Account API Tokens Edit only, ending the next day, limited to this computer's
      address. Every account key named preprod-… gets a new value and the new end date, is
      verified, and is written to the GitHub environments the key watch's settings file
      (~/.config/portfolio-app/key-watch.json, or --keys) lists for it; one key first, the data
      token last. No value is printed or taken from an argument. The pasted key is deleted at
      the end. No other key is touched.
  portfolio-app key-watch [--config <settings file>] [--apply]
                           upload the two key-watch Workers, which mail about pre-prod keys used
                           outside a run, the yearly renewal and a stale settings backup. Plan by
                           default. Settings: ~/.config/portfolio-app/key-watch.json (README).

exit codes: 0 ok · 1 verify failed or a step failed · 2 usage error or plan conflict`;

export function runProcess(cmd, args, { input, cwd, env } = {}) {
  const res = spawnSync(cmd, args, {
    input, cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  if (res.error) return { code: 127, stdout: "", stderr: res.error.message };
  return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

class UsageError extends Error {}

/** The listed public paths, normalized and de-duplicated; refuses `--public` with them. */
function publicPathsArg(values, prefix) {
  const raw = values["public-path"] ?? [];
  if (raw.length > 0 && values.public) {
    throw new UsageError("--public and --public-path do not mix: --public opens the whole prefix, --public-path only the listed paths");
  }
  try {
    return [...new Set(raw.map((p) => normalizePublicPath(p, prefix)))];
  } catch (err) {
    throw new UsageError(err.message);
  }
}

function prefixArg(raw) {
  try {
    return normalizePrefix(raw);
  } catch (err) {
    throw new UsageError(err.message);
  }
}

/** The one `--path` of a command that looks at a single path; a second is refused, never dropped. */
function onePath(values, command) {
  const paths = values.path ?? [];
  if (paths.length > 1) throw new UsageError(`${command} takes one --path, not ${paths.length} (${paths.join(", ")}); run it once for each`);
  return paths[0];
}

function loadConfig(path, run) {
  if (!existsSync(path)) {
    throw new UsageError(`no config at ${path} — see the README for its schema (or pass --config)`);
  }
  if (isInsideGitWorkTree(run, path)) {
    throw new UsageError(`${path} is inside a git work tree; keep the config outside any repo so it cannot be committed`);
  }
  return parseConfig(readFileSync(path, "utf8"), path);
}

/** `--env`, or a usage error naming the values it takes. */
function environmentArg(values, { only } = {}) {
  let environment;
  try {
    environment = parseEnvironment(values.env);
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (only && (values.env === undefined || environment !== only)) throw new UsageError(`this command needs --env ${only}`);
  return environment;
}

/** The live hostname and the Zero Trust team: the flags, else the config file. */
function siteSettings(values, run) {
  if (values.domain) return { domain: values.domain, team: values.team, allowedEmails: null };
  const configPath = values.config ?? defaultConfigPath();
  if (!existsSync(configPath)) throw new UsageError("this command needs --domain <host> (or a config file that names one)");
  const config = loadConfig(configPath, run);
  return { domain: config.domain, team: values.team ?? config.team, allowedEmails: config.allowedEmails };
}

/** The token `deployCredentials` gives and the account, as `cf`. */
function deployCf(values, { fetch, run, env }) {
  const { token, accountId } = deployCredentials({ run, env }, () => loadConfig(values.config ?? defaultConfigPath(), run));
  return { fetch, token, accountId };
}

/** The Worker configs of `--clone`, every one readable, or a usage error. */
function workerConfigs(values, run) {
  const cloneDir = resolve(values.clone ?? ".");
  let configs;
  try {
    configs = loadWorkerConfigs(run, cloneDir, values.wrangler ?? []);
  } catch (err) {
    throw new UsageError(err.message);
  }
  const problem = configProblem(configs);
  if (problem) throw new UsageError(problem.message);
  return { cloneDir, configs };
}

async function verifyHostCommand(values, { fetch, run, log }) {
  if ((values["public-path"] ?? []).length > 0) throw new UsageError("verify --env preprod takes no --public-path: every pre-prod path is behind sign-in");
  const { domain, team } = siteSettings(values, run);
  const host = preprodHost(domain);
  const path = onePath(values, `verify --env ${PREPROD}`);
  const prefix = path ? prefixArg(path) : null;
  const { ok, results } = await verifyHost({ fetch, host, team, prefix });
  for (const r of results) log(`${r.ok ? "✓" : "✗"} ${r.url} ${r.reason}`);
  log(ok ? `${host}${prefix ?? ""} is behind Cloudflare Access` : `${host}${prefix ?? ""} is NOT behind Cloudflare Access — refusing`);
  return ok ? 0 : 1;
}

async function checkEnvCommand(values, { run, log }) {
  const settings = siteSettings(values, run);
  const cloneDir = resolve(values.clone ?? ".");
  let configs;
  try {
    configs = loadWorkerConfigs(run, cloneDir, values.wrangler ?? []);
  } catch (err) {
    throw new UsageError(err.message);
  }
  const listed = values["allowed-destination"] ?? [];
  const result = checkEnv(configs, {
    domain: settings.domain,
    livePaths: (values.path ?? []).map((p) => workerRoute("", prefixArg(p))),
    allowCrons: values["allow-cron"] ?? [],
    allowedDestinations: listed.length > 0 ? listed : settings.allowedEmails,
  });
  log(formatCheckEnv(result, settings));
  // A seed copies live rows: each database says which columns hold a person's address, or that none does.
  const contacts = checkContactColumns(cloneDir, configs);
  for (const line of contacts.lines) log(`${line.ok ? "✓" : "✗"} ${line.reason}`);
  if (result.ok && !contacts.ok) log("the configs pass, but the contact columns are NOT declared — refusing: a seed would copy other people's addresses into pre-prod as they are");
  const filesOk = result.ok && contacts.ok;
  // With the repo named, the GitHub environments must take jobs from main only.
  if (!values.repo || values["files-only"]) {
    if (!values["files-only"]) log(`· the GitHub environments were not read (pass --repo <owner/name> to also require that "${PREPROD}", "${PRODUCTION}" and, for an app with a database, "${PREPROD_DATA}" take jobs from ${RELEASE_BRANCH} only)`);
    return filesOk ? 0 : 1;
  }
  const repo = repoArg(values.repo, "check-env");
  const database = liveDatabases(configs).length > 0;
  const branches = checkBranchRestriction(run, repo, restrictedEnvironments({ database }));
  for (const line of branches.lines) log(`${line.ok ? "✓" : "✗"} ${line.reason}`);
  if (filesOk && !branches.ok) log("the configs pass, but the GitHub environments are NOT restricted — refusing");
  return filesOk && branches.ok ? 0 : 1;
}

async function checkAccessCommand(values, deps) {
  const { run, log } = deps;
  if (values.env === undefined) throw new UsageError(`check-access needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const environment = environmentArg(values);
  const { domain } = siteSettings(values, run);
  // Everything about the arguments is settled before a credential is read or a request made.
  const production = environment === PREPROD ? null : productionAccessArgs(values);
  const cf = deployCf(values, deps);
  const apps = await listAccessApps(cf);
  const policies = await listAccessPolicies(cf);

  if (environment === PREPROD) {
    const host = preprodHost(domain);
    let tokens = null;
    try {
      tokens = await listServiceTokens(cf);
    } catch (err) {
      if (err.status !== 401 && err.status !== 403) throw err;
    }
    const found = inspectHostAccess(apps, policies, { host, policyName: POLICY_NAME, serviceTokens: tokens });
    for (const problem of found.problems) log(`✗ ${problem}`);
    for (const note of found.notes) log(`· ${note}`);
    if (found.problems.length === 0) {
      log(`✓ Access app "${found.app.name}" guards the whole of ${host}: sign-in by "${POLICY_NAME}", no Bypass, no other app on the host`);
      const token = (tokens ?? []).find((t) => t.name === SERVICE_TOKEN_NAME);
      if (found.serviceAuth && token) log(`${tokenExpiry(token) ? "!" : "✓"} service token "${SERVICE_TOKEN_NAME}" may pass it for machine checks; ${tokenExpiry(token) ?? "it never expires"}`);
      else if (found.serviceAuth) log(`· a Service Auth policy is attached; the deploy token cannot see which service token it admits, nor whether that token expires`);
      else log(`· no service token is attached: hosted checks of pre-prod need a signed-in browser`);
    }
    log(found.problems.length === 0 ? `${host} is behind its sign-in app` : `${host} is NOT safely behind sign-in — refusing`);
    return found.problems.length === 0 ? 0 : 1;
  }

  const result = checkProductionAccess(apps, policies, { domain, ...production });
  for (const line of result.lines) log(`✓ ${line}`);
  for (const problem of result.problems) log(`✗ ${problem}`);
  log(result.ok ? `${domain}${production.scope} has the sign-in layout it should` : `${domain}${production.scope} does NOT have the sign-in layout it should — refusing`);
  return result.ok ? 0 : 1;
}

/** What `check-access --env production` was told about the app: `{ scope, protectedPaths, publicDestinations, isPublic }`. */
function productionAccessArgs(values) {
  const scope = onePath(values, `check-access --env ${PRODUCTION}`);
  if (!scope || !/^\/[A-Za-z0-9._~/-]+$/.test(scope) || scope.endsWith("/")) throw new UsageError("check-access --env production needs --path /<path>, the app's own path");
  const destinations = (list, flag) => {
    for (const d of list) if (!/^\/[A-Za-z0-9._~/*-]*$/.test(d)) throw new UsageError(`${flag} ${d} must be a path starting with /`);
    return list;
  };
  const publicDestinations = destinations(values["public-path"] ?? [], "--public-path");
  if (values.public && (publicDestinations.length > 0 || (values["protected-path"] ?? []).length > 0)) {
    throw new UsageError("--public is an app for everyone: it takes no --public-path and no --protected-path");
  }
  const given = destinations(values["protected-path"] ?? [], "--protected-path");
  const protectedPaths = given.length > 0 || values.public ? given : [scope, `${scope}/portfolio-app-verify`];
  return { scope, protectedPaths, publicDestinations, isPublic: values.public };
}

/** What migrate and seed hand to wrangler: the token of `deployCf` in the child's environment. */
function dataContext(values, deps, contacts = null) {
  const cf = deployCf(values, deps);
  return { run: deps.run, env: { CLOUDFLARE_API_TOKEN: cf.token, CLOUDFLARE_ACCOUNT_ID: cf.accountId }, log: deps.log, cf, contacts };
}

/** The owner's address from the config on this machine, for a run no secret reached; null where there is no config. */
function ownerFromConfig(values, run) {
  const path = values.config ?? defaultConfigPath();
  if (!existsSync(path)) return null;
  const found = ownerAddress(loadConfig(path, run));
  if (found.problem) throw new Error(`${OWNER_EMAIL_SECRET} is not set, and ${found.problem}`);
  return found.value;
}

/**
 * The app's contact columns and the owner's address, settled before a credential is read or
 * anything is copied: a pre-prod seed that could not replace addresses must not start.
 */
const preprodContacts = (values, deps, cloneDir, configs) => loadContacts(cloneDir, configs, { env: deps.env ?? {}, ownerFromConfig: () => ownerFromConfig(values, deps.run) });

async function migrateCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`migrate needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const environment = environmentArg(values);
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  // In pre-prod a pending migration seeds first; whether one is pending is not known yet.
  const ctx = dataContext(values, deps, environment === PREPROD ? preprodContacts(values, deps, cloneDir, configs) : null);
  let applied = false;
  const done = new Set();
  for (const loaded of configs) applied = (await migrateConfig(ctx, loaded, { environment, cloneDir, done })) || applied;
  deps.log(`${environment}: ${applied ? "migrations applied" : "no migration to apply"}`);
  return 0;
}

async function seedCommand(values, deps) {
  environmentArg(values, { only: PREPROD });
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const ctx = dataContext(values, deps, preprodContacts(values, deps, cloneDir, configs));
  const done = new Set();
  for (const loaded of configs) await seedConfig(ctx, loaded, { cloneDir, done });
  if (done.size === 0) deps.log("no D1 database is bound in this repo's Worker configs — nothing to seed");
  return 0;
}

async function verifyDeployCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`verify-deploy needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const environment = environmentArg(values);
  const sha = shaArg(values.sha, "--sha");
  const { configs } = workerConfigs(values, deps.run);
  const { ok, results } = await verifyDeploy(deployCf(values, deps), workersOf(configs, environment).map((w) => w.worker), sha);
  for (const r of results) deps.log(`${r.ok ? "✓" : "✗"} ${r.reason}`);
  deps.log(ok ? `${environment} is running ${sha}` : `${environment} is NOT running ${sha} — refusing`);
  return ok ? 0 : 1;
}

/**
 * The guard a deploy job runs before it deploys (in production before migrate too): every Worker it is about to deploy must exist
 * already. A deploy must never be what creates a Worker (workers.mjs has the why).
 */
async function checkWorkersCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`check-workers needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const environment = environmentArg(values);
  const repo = values.repo === undefined ? "<owner/name>" : repoArg(values.repo, "check-workers");
  const { configs } = workerConfigs(values, deps.run);
  const { ok, results } = await checkWorkers({ cf: deployCf(values, deps), sleep: deps.sleep ?? sleep }, workersOf(configs, environment).map((w) => w.worker));
  for (const r of results) deps.log(`${r.ok ? "✓" : "✗"} ${r.reason}`);
  if (ok) {
    deps.log(`${environment}: every Worker this job deploys exists, so the deploy creates none`);
    return 0;
  }
  deps.log(`${environment}: refusing, before anything is deployed. A deploy must not be what creates a Worker: Cloudflare can answer "This Worker does not exist" about one it has just created, and wrangler stops there, after the database was migrated.`);
  deps.log(`Create it from the owner's machine, which waits until Cloudflare reports it, then run this job again:`);
  deps.log(environment === PREPROD
    ? `  portfolio-app bootstrap --env ${PREPROD} --repo ${repo} --clone <dir> --apply`
    : `  portfolio-app bootstrap --repo ${repo} --path /<prefix> --clone <dir> --apply   (with the app's other bootstrap flags, such as --public or --wrangler)`);
  return 1;
}

async function statusCommand(values, deps) {
  const environment = environmentArg(values);
  const { configs } = workerConfigs(values, deps.run);
  const cf = deployCf(values, deps);
  const runnings = [];
  for (const { worker } of workersOf(configs, environment)) runnings.push(await runningVersion(cf, worker));
  deps.log(`${environment}:`);
  for (const line of formatStatus(runnings)) deps.log(`  ${line}`);
  return 0;
}

/** `check-bindings`: what each pre-prod Worker is wired to now, asked of Cloudflare. Reads only. */
async function checkBindingsCommand(values, deps) {
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const repo = () => flagsRepo(values, deps.run, cloneDir, "check-bindings");
  const { ok, results } = await checkBindings(deployCf(values, deps), { configs, repo });
  for (const r of results) deps.log(`${r.ok ? "✓" : "✗"} ${r.reason}`);
  deps.log(ok ? `every ${PREPROD} Worker is wired to ${PREPROD} alone` : `a ${PREPROD} Worker reaches beyond ${PREPROD} — refusing`);
  return ok ? 0 : 1;
}

/** `audit-read`: the calls the pre-prod tokens made in the last 48 hours, against what a deploy job calls. Reads only. */
async function auditReadCommand(values, deps) {
  const now = (deps.now ?? Date.now)();
  const window = { since: new Date(now - 48 * 3600000).toISOString(), before: new Date(now).toISOString() };
  const found = await auditRead(deployCf(values, deps), { ...window, d1Keys: values["d1-key"] ?? [] });
  deps.log(formatAuditRead(found, window));
  return found.ok ? 0 : 1;
}

/**
 * `release-gate`: may this commit be released to live, under the version the release is started
 * with? It runs before anything is deployed. It reads GitHub, what pre-prod runs and the two
 * release records, and writes nothing.
 */
async function releaseGateCommand(values, deps) {
  const repo = repoArg(values.repo, "release-gate");
  const sha = shaArg(values.sha, "--sha");
  const version = values.version === undefined ? undefined : versionArg(values.version);
  const { configs } = workerConfigs(values, deps.run);
  const cf = deployCf(values, deps);
  const { ok, as, checks } = await askReleaseGate({ cf, run: deps.run, repo, configs, open: opener(deps, cf, { lost: lostArg(values) }) }, { sha, version });
  for (const c of checks) deps.log(`${c.ok ? "✓" : "✗"} ${c.reason}`);
  deps.log(ok ? `${sha} may be released to ${PRODUCTION}${as ? ` as ${as}` : ", without a version"}` : `${sha} may NOT be released — refusing`);
  return ok ? 0 : 1;
}

/**
 * Every rule of the release gate, for a release of `sha` started with `version` or with none:
 * `{ ok, as, checks: [{ ok, reason }] }`. `release-gate` and `flags report` both ask it here.
 */
async function askReleaseGate({ cf, run, repo, configs, open }, { sha, version }) {
  const { checks } = await releaseGate({ cf, run }, { repo, sha, workers: workersOf(configs, PREPROD).map((w) => w.worker) });
  try {
    checks.push(...(await checkBindings(cf, { configs, repo: () => repo })).results);
  } catch (err) {
    checks.push({ ok: false, reason: `what the ${PREPROD} Workers are wired to could not be read, so it is not known to be ${PREPROD} alone: ${withoutAccount(err.message)}` });
  }
  const versioned = await versionGate({ cf, repo, configs, open }, { sha, version });
  const all = [...checks, ...versioned.checks];
  return { ok: all.every((c) => c.ok), as: versioned.as, checks: all };
}

/**
 * The release gate's rule about the version: `{ as, checks: [{ ok, reason }] }`, `as` being the
 * version the release would be recorded under, or null. It asks releaseVersionRule about live,
 * as `flags release --env production` does after the deploy, so the version rule gives one answer
 * in both places. The release order (recordProblem) is asked only at the recording. It reads
 * live's release record and, for a version, pre-prod's.
 *
 * One case is decided without the record: no version is given, no Worker config binds the
 * switch store in live, and the token is refused the list of stores. That is an app with no
 * switches, whose token never needed the permission; it is taken to have no record.
 */
async function versionGate(ctx, { sha, version }) {
  let live;
  try {
    const store = await lookupStore(ctx.cf, { repo: ctx.repo, environment: PRODUCTION, configs: ctx.configs });
    live = store ? await readRecord(ctx.open(store, PRODUCTION)) : emptyRecord();
  } catch (err) {
    const bound = ctx.configs.some(({ config }) => (bindingsOf(config, PRODUCTION).kv_namespaces ?? []).some((entry) => entry?.binding === FLAGS_BINDING));
    if (version === undefined && err.permission && !bound) {
      return { as: null, checks: [{ ok: true, reason: `no version was given, and none is needed: no Worker config binds ${FLAGS_BINDING} in live and the deploy token may not read key-value stores, so the app is taken to have no switch store and no release record` }] };
    }
    return { as: null, checks: [{ ok: false, reason: `live's release record could not be read, so whether ${sha} may be released ${version ? `as ${version}` : "without a version"} is not known: ${withoutAccount(err.message)}` }] };
  }
  const { recordedAs, problems } = await releaseVersionRule(ctx, { environment: PRODUCTION, record: live, sha, version });
  if (problems.length > 0) {
    const start = recordedAs ? "" : `. Start the release with the version pre-prod's record holds ${sha} under (flags notes --env ${PREPROD} shows it). If it holds none, record the version and its notes on pre-prod first: portfolio-app flags release --env ${PREPROD} --sha ${sha} --version vX.Y.Z --by <name> --note "<one line>"`;
    return { as: null, checks: problems.map((problem) => ({ ok: false, reason: `${problem}${start}` })) };
  }
  return { as: recordedAs, checks: [{ ok: true, reason: recordedAs
    ? `pre-prod's release record holds ${sha} as ${recordedAs}, and live's holds it so or can take it`
    : `no version was given, and none is needed: live's release record holds no version yet` }] };
}

/**
 * `release-tag`: the tag vX.Y.Z of a release, on the app's repository, at the released commit.
 * It reads Cloudflare (what live runs, the two release records) and the repository's tags, and
 * with --apply creates the one tag and pushes it without force.
 */
async function releaseTagCommand(values, deps) {
  const sha = shaArg(values.sha, "--sha");
  if (values.version === undefined) throw new UsageError(`release-tag needs --version vX.Y.Z, the version this release was recorded under`);
  const version = versionArg(values.version);
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const repo = flagsRepo(values, deps.run, cloneDir, "release-tag");
  const cf = deployCf(values, deps);
  deps.log(`portfolio-app release-tag --sha ${sha} --version ${version} — ${repo} — ${values.apply ? "applying" : "plan only; nothing changes without --apply"}`);
  const refuse = (problems) => {
    for (const problem of problems) deps.log(`  ✗ ${problem}`);
    deps.log("no tag was created — refusing");
    return 1;
  };

  const running = await runningCommit(cf, workersOf(configs, PRODUCTION).map((w) => w.worker));
  if (running.sha !== sha) return refuse([`live is not running ${sha}: ${running.sha ? `it is running ${running.sha}` : running.problem}. A release is tagged after it has finished.`]);
  deps.log(`  ✓ live is running ${sha}`);

  const problems = await versionProblems({ cf, repo, configs, open: opener(deps, cf, { lost: lostArg(values) }) }, { sha, version, released: true });
  if (problems.length > 0) return refuse(problems);
  deps.log(`  ✓ recorded as ${version} in pre-prod, and live's record holds it so or can take it`);

  const plan = planReleaseTag(deps.run, cloneDir, { tag: version, sha });
  deps.log(`  ${{ ok: "✓", create: "+", conflict: "✗" }[plan.state]} ${plan.summary}`);
  if (plan.state === "conflict") {
    deps.log("no tag was created — refusing");
    return 1;
  }
  if (!values.apply || plan.state === "ok") return 0;
  applyReleaseTag(deps.run, cloneDir, { tag: version, sha, message: `${repo.split("/").pop()} ${version}` });
  deps.log(`created the tag ${version} at ${sha}`);
  return 0;
}

async function rollbackCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`rollback needs --env ${PREPROD} or --env ${PRODUCTION}`);
  if (values.version !== undefined) throw new UsageError(`rollback takes no --version: a rollback releases nothing new, and the release it returns to keeps the version it was recorded with`);
  const environment = environmentArg(values);
  const sha = shaArg(values.to, "--to");
  // A broken live release: the same rollback, and with it the switches and the report.
  if (values.broken !== undefined || values.seen !== undefined) return await brokenRollbackCommand(values, deps, { environment, sha });
  const { configs } = workerConfigs(values, deps.run);
  const cf = deployCf(values, deps);
  const actions = await planRollback(cf, workersOf(configs, environment).map((w) => w.worker), sha);
  const conflict = actions.some((a) => a.state === "conflict");
  const mark = { ok: "✓", create: "+", conflict: "✗" };
  deps.log(`portfolio-app rollback --env ${environment} --to ${sha} — ${values.apply && !conflict ? "applying" : "plan only; nothing changes without --apply"}`);
  for (const a of actions) deps.log(`  ${mark[a.state]} ${a.summary}`);
  if (conflict) return 2;
  if (!values.apply) return 0;
  await applyRollback({ cf, log: deps.log }, actions, sha);
  deps.log("done");
  return 0;
}

/**
 * What a rollback of a broken release to `sha` finds in the app's live switch store:
 * `{ store, state, then, record, notes, changes, kept }`, `{ store: null }` when the app has
 * none, or `{ unread }`, why it could not be read. `before` is what live ran before the rollback.
 */
async function readRollbackSwitches(ctx, { sha, before }) {
  const { cf, repo, environment, configs } = ctx;
  try {
    const store = await lookupStore(cf, { repo, environment, configs });
    if (!store) return { store: null };
    const docs = ctx.open(store, environment);
    const state = await readState(docs);
    const then = await lastLiveState(cf, store.id, sha);
    const shown = before.sound ? shownBy(before.sound, state) : new Set();
    return { store, docs, state, then, record: await readRecord(docs), notes: await readNotes(docs), ...rollbackSwitchOffs(state, then, shown) };
  } catch (err) {
    return { unread: withoutAccount(err.message), lost: err instanceof LostWrite ? err : null };
  }
}

async function logRollbackSwitches(deps, found, { repo, sha }) {
  const short = sha.slice(0, 7);
  if (found.unread) deps.log(`Switches: unknown, the switch store could not be read: ${found.unread}`);
  if (found.lost) await printLost(found.lost, deps);
  if (found.unread) return;
  if (!found.store) deps.log(`Switches: ${repo} has no switch store, so there is none to switch off`);
  else {
    deps.log(`Switches (store "${found.store.title}")`);
    deps.log(found.then.entry ? `  · live's log last saw ${short} live at entry ${found.then.entry}: what was stored as on then stays, everything turned on since goes off`
      : `  · live's log has no entry written while ${short} was live (its ${found.then.read} newest read), so nothing is known to have been on then: every switch stored as on goes off`);
    for (const change of found.changes) deps.log(`  - ${describeChange(change)}`);
    for (const name of found.kept) deps.log(`  = ${name}: stays as it is (stored as on when ${short} was last live)`);
    if (found.changes.length === 0 && found.kept.length === 0) deps.log(`  · no switch is stored as on`);
  }
}

/**
 * `rollback --env production --broken … --seen …`: a broken live release. It rolls each Worker
 * back as `rollback` does, then, in one write to the app's live switch store, switches off every
 * switch that was not on when the version returned to was last live, records the rollback, and
 * prints the report the owner is owed. It turns nothing on.
 *
 * The Workers go first and never wait for the store: a release that is broken is rolled back at
 * once. Whatever cannot be read or written after that is said, with the command that finishes
 * it, the report is printed all the same, and the exit code is 1.
 * A Worker keeps the switch states it read for up to about a minute, so for that long the older
 * code can still serve a switch that this command has switched off.
 */
async function brokenRollbackCommand(values, deps, { environment, sha }) {
  if (environment !== PRODUCTION) throw new UsageError(`--broken and --seen are for a broken live release (rollback --env ${PRODUCTION}); roll ${envName(environment)} back without them`);
  const request = flipRequest(values, deps, environment, "rolled-back");
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const repo = flagsRepo(values, deps.run, cloneDir, "rollback --broken");
  const cf = deployCf(values, deps);
  const lost = lostArg(values);
  const ctx = { environment, cloneDir, configs, repo, cf, open: opener(deps, cf, { lost, environment, pastGaps: true }) };
  const actions = await planRollback(cf, workersOf(configs, environment).map((w) => w.worker), sha);
  const before = await runningOrUnknown(ctx, deps.run);
  const conflict = actions.some((a) => a.state === "conflict");
  const mark = { ok: "✓", create: "+", conflict: "✗" };
  deps.log(`portfolio-app rollback --env ${environment} --to ${sha} — a BROKEN live release — ${values.apply && !conflict ? "applying" : "plan only; nothing changes without --apply"}`);
  for (const a of actions) deps.log(`  ${mark[a.state]} ${a.summary}`);
  if (conflict) return 2;
  if (!values.apply) {
    const planned = await readRollbackSwitches(ctx, { sha, before });
    await logRollbackSwitches(deps, planned, { repo, sha });
    if (planned.unread) deps.log(`  The Workers do not wait for it: with --apply they are rolled back all the same.`);
    return 0;
  }

  const rolled = actions.some((a) => a.state === "create");
  try {
    await applyRollback({ cf, log: deps.log }, actions, sha);
  } catch (err) {
    deps.log(`✗ ${withoutAccount(err.message)}`);
    deps.log(`  No switch was switched off and no report is printed yet: the same command does both once every Worker is back.`);
    return 1;
  }

  const running = await runningOrUnknown(ctx, deps.run);
  const found = await readRollbackSwitches(ctx, { sha, before });
  await logRollbackSwitches(deps, found, { repo, sha });
  const where = envName(environment);
  const by = JSON.stringify(request.by);
  const lostFlags = (ids) => ids.map((id) => ` --lost ${id}`).join("");
  const again = `portfolio-app rollback --env ${PRODUCTION} --to ${sha} --broken "<what broke>" --seen <what showed it> --by ${by} --apply${lostFlags([...lost, ...(found.lost?.lost ?? [])])}`;
  const confirmed = running.commit.sha === sha;
  if (!confirmed) deps.log(`! ${where} could not be confirmed to run ${sha} after the rollback (${running.commit.sha ? `it is running ${running.commit.sha}` : running.commit.problem}), so the release record is left as it is. Run the same command again: ${again}`);
  const logged = { released: sha, notes: [], rolled_back_from: before.commit.sha && before.commit.sha !== sha ? before.commit.sha : null, ...(rolled ? {} : { already_back: true }) };
  const printReport = (entry) => {
    for (const line of ["", ...formatAfterReport(entry, { repo })]) deps.log(line);
  };
  /** The report when no log entry holds it: `why` says so in it. */
  const printUnsaved = (state, extra, why) => printReport(draftEntry(writer(ctx, deps), { environment, kind: "rollback", state, declaration: running.sound, request, commit: running.commit, logged: { ...logged, ...extra, unsaved: why }, owed: true }));

  if (found.unread) {
    deps.log(`✗ the Workers are rolled back, but the switch store could NOT be read, so no switch was switched off and the rollback is not recorded`);
    deps.log(`  Once the store can be read, and before any other flags command, run the same command again: ${again}`);
    printUnsaved(emptyState(), { switches_unread: found.unread, finish_with: again }, "This report is not kept in the log: the store could not be read. Send it now.");
    return 1;
  }
  if (!found.store) {
    // No store, so no log to keep the report in: it is printed, and that is the whole record.
    if (!rolled) {
      deps.log(`${where} is already running ${sha}; nothing was changed`);
      return confirmed ? 0 : 1;
    }
    printUnsaved(emptyState(), { no_store: true }, "This report is not kept anywhere: the app has no switch store. Send it now.");
    deps.log(confirmed ? "done" : "rolled back, but not confirmed");
    return confirmed ? 0 : 1;
  }

  const placed = confirmed && found.record.live !== sha ? recordProblem(found.record, { sha, rollback: true, where }) : null;
  const moves = confirmed && found.record.live !== sha && !placed;
  if (placed) deps.log(`! ${placed}. The notes of the release that went away are still served until then.`);
  if (!rolled && found.changes.length === 0 && !moves) {
    const code = await finishUnchanged({ ...ctx, store: found.store, docs: found.docs }, deps, { said: `${where} is already running ${sha} and no switch is left to switch off`, state: found.state, record: found.record, notes: found.notes, running, request });
    return confirmed ? code : 1;
  }
  const why = `${where} was rolled back to ${sha}: ${request.broken}`;
  let written;
  try {
    written = await writeEntry(writer({ ...ctx, docs: found.docs }, deps), { store: found.store, environment, kind: "rollback", state: found.state, declaration: running.sound, changes: found.changes, request, commit: running.commit, owed: true,
      logged: { ...logged, ...(versionOf(found.record, sha) ? { release_version: versionOf(found.record, sha) } : {}), ...(found.then.entry ? { on_then: found.then.on, on_then_entry: found.then.entry } : { switches_note: `live's log has no entry from when ${sha.slice(0, 7)} was live, so every switch that was stored as on went off` }) },
      record: found.record, notes: found.notes, nextRecord: moves ? (stamp) => goLive(found.record, { sha, notes: [], why, ...stamp }) : null });
  } catch (err) {
    // The Workers are back; the store is not written. Say exactly what is left, and still give the report.
    const names = found.changes.map((c) => c.name);
    deps.log(`✗ the Workers are rolled back, but the switch store was NOT written: ${withoutAccount(err.message)}`);
    if (names.length > 0) deps.log(`  NOT switched off: ${names.join(", ")}. Do it now: portfolio-app flags off --env ${PRODUCTION} ${names.map((n) => `--flag ${n}`).join(" ")} --by ${by} --broken "<what broke>" --seen <what showed it>${lostFlags(lost)}`);
    deps.log(`  Then record the rollback: portfolio-app flags rolled-back --env ${PRODUCTION} --to ${sha} --by ${by} --broken "<what broke>" --seen <what showed it>${lostFlags(lost)}`);
    printUnsaved(found.state, { switches_note: names.length > 0 ? `NOT switched off, the store could not be written: ${names.join(", ")}` : "the store could not be written" }, "This report is not kept in the log: the store could not be written. Send it now.");
    return 1;
  }
  logWritten(ctx, deps, written);
  // The report is owed now: it does not wait for the store to show the write.
  printReport(written.entry);
  const code = await confirmWrite({ ...ctx, store: found.store, docs: found.docs }, deps, written);
  deps.log(code !== 0 ? "written, but not confirmed" : confirmed ? "done" : "rolled back, but not confirmed");
  return confirmed ? code : 1;
}

/** The flags.json in the clone as it is on disk, or the empty declaration when there is none. */
function declarationOnDisk(cloneDir) {
  const path = join(cloneDir, FLAGS_FILE);
  return existsSync(path) ? { ...parseFlagsFile(readFileSync(path, "utf8")), missing: false } : { declaration: emptyDeclaration(), problems: [], missing: true };
}

async function flagsCheckCommand(values, { run, log }) {
  const cloneDir = resolve(values.clone ?? ".");
  const found = declarationOnDisk(cloneDir);
  log(`portfolio-app flags check — ${found.missing ? `no ${FLAGS_FILE} in ${cloneDir}` : join(cloneDir, FLAGS_FILE)}`);
  const problems = [...found.problems];
  const notes = [];
  let scanned = 0;
  const listed = run("git", ["-C", cloneDir, "ls-files"]);
  if (listed.code !== 0) problems.push(`the tracked files of ${cloneDir} could not be listed, so which switches the code reads is unknown (run it in a checkout)`);
  else {
    const files = [];
    for (const file of listed.stdout.split("\n").filter((f) => f && isScanned(f))) {
      const path = join(cloneDir, file);
      if (existsSync(path) && statSync(path).isFile() && statSync(path).size <= 2 * 1024 * 1024) files.push({ path: file, text: readFileSync(path, "utf8") });
    }
    scanned = files.length;
    const usage = usageFindings(found.declaration, scanReads(files));
    problems.push(...usage.problems);
    notes.push(...usage.notes);
  }
  for (const problem of problems) log(`✗ ${problem}`);
  for (const note of notes) log(`· ${note}`);
  const count = Object.keys(found.declaration.flags).length;
  if (problems.length === 0) {
    log(`✓ ${count} switch${count === 1 ? "" : "es"} declared, ${found.declaration.retired.length} retired; every one is read and every read is declared (${scanned} source file${scanned === 1 ? "" : "s"} searched)`);
  }
  log(problems.length === 0 ? "the switches are declared soundly" : "the switches are NOT declared soundly — refusing");
  return problems.length === 0 ? 0 : 1;
}

/** What every flags command that talks to a store starts from. */
async function flagsContext(values, deps, command) {
  if (values.env === undefined) throw new UsageError(`flags ${command} needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const environment = environmentArg(values);
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const repo = flagsRepo(values, deps.run, cloneDir, `flags ${command}`);
  const cf = deployCf(values, deps);
  const store = await findStore(cf, { repo, environment, configs });
  const pastGaps = command === "off" && values.broken !== undefined && environment === PRODUCTION;
  const open = opener(deps, cf, { lost: lostArg(values), environment, pastGaps });
  return { environment, cloneDir, configs, repo, cf, store, open, docs: open(store, environment) };
}

/** `--lost`, as a list of log entry ids, or a usage error saying what one looks like. */
function lostArg(values) {
  const ids = [...new Set(values.lost ?? [])];
  for (const id of ids) if (!ENTRY_ID.test(id)) throw new UsageError(`--lost is the id of a log entry, as "flags log" prints it: got ${JSON.stringify(id)}`);
  return ids;
}

/**
 * How a command opens the documents of a store (flags-docs.mjs): `(store, environment) => docs`.
 * `lost` is what the caller gave with `--lost`. It answers for a lost write only in the store of
 * `environment`, the one the command writes, and for a gap in the copies in any. `pastGaps` is
 * for an emergency, which goes on past a gap without it. What the operator must see while a
 * document is read goes to stderr, on a `!` line.
 */
const opener = (deps, cf, { lost = [], environment: own, pastGaps = false } = {}) => (store, environment) => openStore(cf, store.id, { environment, lost, ours: environment === own, pastGaps, sleep: deps.sleep ?? sleep, warn: (line) => deps.error(`! ${line}`) });

/** After a refusal over a write that is not in a document: each such log entry, as `flags log --entry` prints it. */
async function printLost(err, deps) {
  for (const id of err.lost) {
    let entry = null;
    try {
      entry = await readKey(err.cf, err.storeId, `log/${id}`);
    } catch {
      // The refusal has named the entry; "flags log --entry" reads it when the store answers.
    }
    for (const line of entry ? formatEntry(entry) : [`${id}  (this entry could not be read)`]) deps.error(`  ${line}`);
  }
}

function flagsRepo(values, run, cloneDir, command) {
  if (values.repo) return repoArg(values.repo, command);
  const repo = cloneRepo(run, cloneDir);
  if (!repo) throw new UsageError(`${command} needs --repo <owner/name> (the clone at ${cloneDir} has no GitHub origin to read it from)`);
  return repo;
}

/**
 * The commit `environment` runs and the flags.json of that commit. When either cannot be
 * read, `declaration` is the clone's file and `from` is "clone": enough to show states and
 * to switch off, never to turn on. `sound` is the declaration when it is the running commit's
 * and passes the check, else null, and `doubt` then says why.
 */
async function runningDeclaration(ctx, run) {
  const running = await readRunningDeclaration(ctx, run);
  const where = envName(ctx.environment);
  const doubt = running.from !== "commit" ? `what ${where} is running could not be read: ${running.unread}`
    : running.problems.length > 0 ? `the ${FLAGS_FILE} of the commit ${where} runs does not pass "flags check": ${running.problems.join("; ")}` : null;
  return { ...running, doubt, sound: doubt ? null : running.declaration };
}

async function readRunningDeclaration({ cf, configs, environment, cloneDir }, run) {
  const commit = await runningCommit(cf, workersOf(configs, environment).map((w) => w.worker));
  if (commit.sha) {
    try {
      return { commit, ...declarationAt(run, cloneDir, commit.sha), from: "commit" };
    } catch (err) {
      return { commit, ...declarationOnDisk(cloneDir), from: "clone", unread: err.message };
    }
  }
  return { commit, ...declarationOnDisk(cloneDir), from: "clone", unread: commit.problem };
}

/** As runningDeclaration, with a failed read of Cloudflare as an unknown commit: for a rollback, which no read may stop half-way. */
async function runningOrUnknown(ctx, run) {
  try {
    return await runningDeclaration(ctx, run);
  } catch (err) {
    return { commit: { sha: null, problem: withoutAccount(err.message), deployedAt: null }, sound: null };
  }
}

async function flagsStatusCommand(values, deps) {
  const ctx = await flagsContext(values, deps, "status");
  const running = await runningDeclaration(ctx, deps.run);
  const state = await readState(ctx.docs, { lenient: true });
  for (const line of formatFlagStatus({ repo: ctx.repo, environment: ctx.environment, store: ctx.store, commit: running.commit, declaration: running.declaration, declarationFrom: running.from, state, now: (deps.now ?? Date.now)() })) deps.log(line);
  warnBehind(ctx.docs, deps);
  for (const problem of running.problems) deps.log(`✗ ${FLAGS_FILE}: ${problem}`);
  return 0;
}

/** `--by`, `--word`, `--broken`, `--seen`, `--reason` as one request, or a usage error saying what is missing. */
function flipRequest(values, deps, environment, to) {
  const request = { environment, to, word: values.word, broken: values.broken, seen: values.seen, reason: values.reason, checked: values.checked, run: values.run, by: values.by ?? deps.env?.PORTFOLIO_APP_OPERATOR };
  const problems = flipRequestProblems(request);
  if (problems.length > 0) throw new UsageError(problems.join("; "));
  return request;
}

/** For a command that shows a store: a `!` line for each key that answered with an older write than the one shown. */
function warnBehind(docs, deps) {
  for (const { key, id } of docs.behind()) deps.error(`! the store's "${key}" does not hold the newest write, that of log entry ${id}, which is what is shown here. The Workers and the page read that key, so they may serve what was there before. It can only be late, for a minute or more; if this is still said after three minutes, run the command that made that entry again: it writes the key again`);
}

/** The log entry of the emergency switch-off that the store's "state" does not show, whose report is owed still; null when there is none, or it cannot be read: that never holds up the switch-off. */
async function unshownSwitchOff(ctx) {
  const unshown = ctx.docs.behind().find(({ key }) => key === "state");
  if (!unshown) return null;
  try {
    const entry = await readKey(ctx.cf, ctx.store.id, `log/${unshown.id}`);
    return entry?.kind === "emergency-off" ? entry : null;
  } catch {
    return null;
  }
}

/**
 * The end of a command that found nothing to change, `said` being that. Nothing is written when
 * the store shows the newest write of each document whole. Otherwise (a write the store took in
 * part, or an entry gone past) those documents are written again, with an entry of kind
 * `rewrite`, and the command is done when the store shows it. The after-report of `switchedOff`, a
 * switch-off that takes effect only now, is printed before that wait.
 */
async function finishUnchanged(ctx, deps, { said, state, record, notes, running, request, switchedOff = null }) {
  const owed = ctx.docs.owed();
  if (owed.length === 0) {
    deps.log(`${said}; nothing was written`);
    return 0;
  }
  deps.log(`${said}, but ${owed.map(({ key }) => `"${key}"`).join(", ")} must be written again: the store does not show the newest write whole, or this command went on past an entry`);
  const written = await writeEntry(writer(ctx, deps), { store: ctx.store, environment: ctx.environment, kind: "rewrite", state, record, notes, declaration: running.sound, request, commit: running.commit });
  logWritten(ctx, deps, written);
  if (switchedOff) for (const line of ["", ...formatAfterReport({ ...switchedOff, at: written.entry.at }, { repo: ctx.repo }), ""]) deps.log(line);
  const code = await confirmWrite(ctx, deps, written);
  deps.log(code === 0 ? "done" : "written, but not confirmed");
  return code;
}

const writer = (ctx, deps) => ({ cf: ctx.cf, docs: ctx.docs, randomBytes: deps.randomBytes ?? randomBytes, now: deps.now ?? Date.now });
/** The state after `changes`, for showing what would be served; nothing is stamped. */
const nextStateOf = (state, changes) => nextState(state, changes, {});

/** Prints what was written, then waits for the store to show it: 0 when it does, 1 when it does not. */
async function reportWrite(ctx, deps, written) {
  logWritten(ctx, deps, written);
  return await confirmWrite(ctx, deps, written);
}

/** What a write recorded, as the store took it. That the store shows it is `confirmWrite`'s to say. */
function logWritten(ctx, deps, { entry }) {
  deps.log(`  recorded as ${entry.id} by ${entry.by}${entry.word ? `, on the owner's word: "${entry.word}"` : ""}; ${envName(ctx.environment)} was running ${entry.commit ?? "an unknown commit"}`);
  for (const id of entry.lost ?? []) deps.log(`  went on without what ${id} wrote`);
  for (const id of entry.unsure ?? []) deps.log(`  went on not knowing whether what ${id} wrote is in the store`);
  for (const note of entry.withdrawn ?? []) deps.log(`  no longer served: ${note}`);
  for (const note of entry.restored ?? []) deps.log(`  served again: ${note}`);
}

/**
 * Reads a write back: its log entry, and each document under its key and as its copy. The store
 * may answer a read with what a key held before, for a minute or more (flags-docs.mjs), so this
 * asks again until it shows the write or SEEN_WAIT has passed. Only then does a command say
 * that it is done: 0 when the store shows the write, 1 when it does not or cannot be read, and
 * 1 when it shows another write that did not see this one: one of the two is not in the store.
 */
async function confirmWrite(ctx, deps, { entry, wrote }) {
  const where = envName(ctx.environment);
  let seen;
  try {
    seen = await ctx.docs.confirm(entry.id, wrote, { onWait: () => deps.log(`  written. Waiting for the store to show it, up to ${SEEN_WAIT.forMs / 1000} seconds: a read can answer with what a key held before the write, for about a minute`) });
  } catch (err) {
    deps.log(`✗ it was written, but the store could not be read back: ${withoutAccount(err.message)}. Run "flags status" before relying on it`);
    return 1;
  }
  if (seen.others.length > 0) {
    deps.log(`✗ it was written, but what ${seen.others.join(" and ")} wrote and this write did not see each other, so the store does not hold both. Read ${seen.others.length > 1 ? "them" : "it"} below. Run the same command again: it works the release notes out again from both, or it refuses, says which write is not in the store, and how to go on`);
    await printLost({ cf: ctx.cf, storeId: ctx.store.id, lost: seen.others }, deps);
    return 1;
  }
  if (!seen.ok) {
    deps.log(`✗ it was written, but after ${seen.waited / 1000} seconds the store still does not show ${seen.missing.map((key) => `"${key}"`).join(", ")}. The next command reads what was written from its own copy where the store keeps one; run "flags status" and "flags log" before relying on it`);
    return 1;
  }
  if (seen.waited > 0) deps.log(`  the store shows it, after ${seen.waited / 1000} seconds`);
  if (entry.changes.some((c) => !c.by_release)) deps.log(`  ${where} now: ${describeOn(entry)}. A Worker serves the change within about a minute (it caches what it read).`);
  return 0;
}

/**
 * Live only: the pre-prod check each switch about to be turned on relies on, as
 * `[{ flag, entry, at, by, checked, on }]`. A switch with no check recorded for the commit live
 * runs, made with that switch on, is added to `problems`, and so is a record that cannot be read.
 */
async function turnOnChecks(ctx, { changes, commit, problems }) {
  const names = changes.filter((c) => c.to === "on" && !c.by_release).map((c) => c.name);
  if (ctx.environment !== PRODUCTION || names.length === 0 || problems.length > 0) return [];
  let records;
  try {
    const store = await findStore(ctx.cf, { repo: ctx.repo, environment: PREPROD, configs: ctx.configs });
    records = await readChecks(ctx.open(store, PREPROD), commit.sha);
  } catch (err) {
    problems.push(`the checks recorded on pre-prod could not be read, and a switch goes on in live only with one: ${err.message}`);
    return [];
  }
  const { relied, problems: missing } = requiredChecks(records, names, commit.sha);
  problems.push(...missing);
  return missing.length > 0 ? [] : relied;
}

/** One line for each check a turn-on relies on, and a note when live will serve another combination than was checked. */
function logChecks(deps, relied, servedAfter) {
  for (const check of relied) {
    deps.log(`  ✓ ${check.flag}: checked on pre-prod on this commit, recorded ${check.at}${check.by ? ` by ${check.by}` : ""}${check.checked ? ` ("${check.checked}")` : ""}`);
    if (servedAfter && JSON.stringify([...check.on].sort()) !== JSON.stringify(servedAfter)) {
      deps.log(`    · that check ran with ${check.on.join(", ") || "nothing"} on; live will have ${servedAfter.join(", ") || "nothing"} on. That exact combination was not checked.`);
    }
  }
}

async function flagsRecordCheckCommand(values, deps) {
  if (values.env === undefined || values.env !== PREPROD) throw new UsageError(`flags record-check needs --env ${PREPROD}: a check is recorded where it ran`);
  const request = flipRequest(values, deps, environmentArg(values), "check");
  const sha = shaArg(values.sha, "--sha");
  const names = [...new Set(values.flag ?? [])];
  const ctx = await flagsContext(values, deps, "record-check");
  const running = await runningDeclaration(ctx, deps.run);
  deps.log(`portfolio-app flags record-check --env ${ctx.environment} --sha ${sha} — ${ctx.repo} (store "${ctx.store.title}")`);
  const problems = [];
  if (running.commit.sha !== sha) problems.push(`pre-prod is not running ${sha}: ${running.commit.sha ? `it is running ${running.commit.sha}` : running.commit.problem}. A check is recorded for the commit pre-prod ran it on, while it still runs it.`);
  else if (running.doubt) problems.push(running.doubt);
  const state = await readState(ctx.docs);
  const on = running.sound ? servedOn(running.sound, state) : [];
  if (problems.length === 0) {
    for (const name of names.filter((n) => !on.includes(n))) {
      problems.push(name in running.sound.flags
        ? `"${name}" is off in pre-prod, so these checks were not of it: turn it on there (flags on --env ${PREPROD} --flag ${name}), run the checks again, then record them`
        : `"${name}" is not a switch the commit pre-prod runs declares in ${FLAGS_FILE}`);
    }
  }
  for (const problem of problems) deps.log(`✗ ${problem}`);
  if (problems.length > 0) {
    deps.log("nothing was recorded — refusing");
    return 1;
  }
  const records = await readChecks(ctx.docs, sha);
  const written = await writeEntry(writer(ctx, deps), {
    store: ctx.store, environment: ctx.environment, kind: "check", state, declaration: running.sound, request, commit: running.commit, withNotes: false,
    logged: { checked: request.checked, run: request.run ?? null },
    also: (entry) => [{ key: checksKey(sha), value: withCheck(sha, records, { entry: entry.id, at: entry.at, by: entry.by, run: entry.run, checked: entry.checked, on: entry.on_after }) }],
  });
  deps.log(`  checked: "${request.checked}"${request.run ? ` (${request.run})` : ""}`);
  deps.log(`  switches on in pre-prod, and so covered by this check: ${on.join(", ") || "none"}`);
  const code = await reportWrite(ctx, deps, written);
  deps.log(code === 0 ? `the check of ${sha} is recorded` : "written, but not confirmed");
  return code;
}

async function flagsFlipCommand(to, values, deps) {
  if (values.env === undefined) throw new UsageError(`flags ${to} needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const request = flipRequest(values, deps, environmentArg(values), to);
  const names = values.flag ?? [];
  if (names.length === 0) throw new UsageError(`flags ${to} needs --flag <name> (repeat it for more than one)`);
  const ctx = await flagsContext(values, deps, to);
  const running = await runningDeclaration(ctx, deps.run);
  const state = await readState(ctx.docs);
  const emergency = request.broken !== undefined;
  deps.log(`portfolio-app flags ${to} --env ${ctx.environment} — ${ctx.repo} (store "${ctx.store.title}")${emergency ? " — EMERGENCY switch-off" : ""}`);
  const plan = to === "on"
    ? planFlip({ declaration: running.sound, state, names, to, environment: ctx.environment })
    : planFlip({ declaration: running.declaration, state, names, to, environment: ctx.environment, emergency, withDependants: values["with-dependants"], ...(running.sound ? {} : { before: new Set() }) });
  if (running.doubt && to === "on") plan.problems.unshift(running.doubt);
  else if (running.doubt) deps.log(`! ${running.doubt}. A switch that depends on one named here may be missing from this plan.`);
  const checks = await turnOnChecks(ctx, { changes: plan.changes, commit: running.commit, problems: plan.problems });
  for (const problem of [...new Set(plan.problems)]) deps.log(`✗ ${problem}`);
  if (plan.problems.length > 0) {
    deps.log("nothing was changed — refusing");
    return 1;
  }
  for (const name of plan.already) deps.log(`  = ${name}: already ${to}`);
  for (const change of plan.changes) deps.log(`  ${change.to === "on" ? "+" : "-"} ${describeChange(change)}`);
  const notes = await readNotes(ctx.docs);
  // A flip takes nothing from the record but the lines of the notes, and never writes it: a record that is not whole does not stop a switch.
  const record = await readRecord(ctx.docs, { lenient: true });
  if (plan.changes.length === 0) {
    const switchedOff = emergency && ctx.environment === PRODUCTION ? await unshownSwitchOff(ctx) : null;
    return await finishUnchanged(ctx, deps, { said: "nothing to change", state, record, notes, running, request, switchedOff });
  }
  logChecks(deps, checks, running.sound ? servedOn(running.sound, nextStateOf(state, plan.changes)) : null);
  const written = await writeEntry(writer(ctx, deps), { store: ctx.store, environment: ctx.environment, kind: emergency ? "emergency-off" : "flip", state, notes, record, declaration: running.sound, changes: plan.changes, request, commit: running.commit,
    ...(checks.length > 0 ? { logged: { checks: checks.map(({ flag, entry, at }) => ({ flag, entry, at })) } } : {}) });
  logWritten(ctx, deps, written);
  // The report is owed now: it does not wait for the store to show the write.
  if (emergency && ctx.environment === PRODUCTION) for (const line of ["", ...formatAfterReport(written.entry, { repo: ctx.repo }), ""]) deps.log(line);
  const code = await confirmWrite(ctx, deps, written);
  deps.log(code === 0 ? "done" : "written, but not confirmed");
  return code;
}

/** `flags release` and `flags rolled-back`: records that a commit is live, after the fact. */
async function flagsLiveCommand(values, deps, { rollback }) {
  const command = rollback ? "rolled-back" : "release";
  if (values.env === undefined) throw new UsageError(`flags ${command} needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const request = flipRequest(values, deps, environmentArg(values), rollback ? "rolled-back" : "on");
  const sha = rollback ? shaArg(values.to, "--to") : shaArg(values.sha, "--sha");
  const notes = values.note ?? [];
  const names = values.flag ?? [];
  if (rollback && notes.length > 0) throw new UsageError(`flags rolled-back takes no --note: a rollback releases nothing new`);
  if (rollback && values.version !== undefined) throw new UsageError(`flags rolled-back takes no --version: a rollback releases nothing new, and the release it returns to keeps the version it was recorded with`);
  const version = values.version === undefined ? undefined : versionArg(values.version);
  if (names.length > 0 && request.broken !== undefined) throw new UsageError(`--flag needs the owner's words (--word): nothing is turned on by --broken and --seen`);
  for (const note of notes) {
    const problem = lineProblem(note);
    if (problem) throw new UsageError(`--note "${note}" ${problem}`);
  }
  const ctx = await flagsContext(values, deps, command);
  const where = envName(ctx.environment);
  const running = await runningDeclaration(ctx, deps.run);
  deps.log(`portfolio-app flags ${command} --env ${ctx.environment} ${rollback ? "--to" : "--sha"} ${sha} — ${ctx.repo} (store "${ctx.store.title}")`);
  const state = await readState(ctx.docs);
  const record = await readRecord(ctx.docs);
  const problems = [];
  if (running.commit.sha !== sha) problems.push(`${where} is not running ${sha}: ${running.commit.sha ? `it is running ${running.commit.sha}` : running.commit.problem}. Record a ${rollback ? "rollback" : "release"} after it has finished.`);
  else if (running.doubt) problems.push(running.doubt);
  const misplaced = rollback || ctx.environment === PRODUCTION ? recordProblem(record, { sha, rollback, where }) : null;
  if (misplaced) problems.push(misplaced);
  const own = versionOf(record, sha);
  const recordedAs = version ?? own;
  if (!rollback) problems.push(...(await releaseVersionRule(ctx, { environment: ctx.environment, record, sha, version })).problems);
  if (rollback && record.live === sha && names.length > 0) problems.push(`${sha} is already the release recorded as live in ${where}, so there is no rollback to record: turn the switch on with flags on --env ${ctx.environment} ${names.map((n) => `--flag ${n}`).join(" ")}`);
  let before;
  if (problems.length === 0 && record.live && record.live !== sha) {
    try {
      before = shownBy(declarationAt(deps.run, ctx.cloneDir, record.live).declaration, state);
    } catch (err) {
      problems.push(`what ${where} served before could not be read: ${err.message}`);
    }
  }
  const plan = problems.length === 0
    ? planFlip({ declaration: running.sound, state, names, to: "on", environment: ctx.environment, before })
    : { changes: [], already: [], problems: [] };
  problems.push(...plan.problems);
  // A switch turned on with a release, or after a rollback, is turned on: it needs its check as any other.
  const checks = await turnOnChecks(ctx, { changes: plan.changes, commit: running.commit, problems });
  for (const problem of problems) deps.log(`✗ ${problem}`);
  if (problems.length > 0) {
    deps.log("nothing was recorded — refusing");
    return 1;
  }
  if (rollback && record.live === sha) {
    return await finishUnchanged(ctx, deps, { said: `${sha} is already the release recorded as live in ${where}`, state, record, notes: await readNotes(ctx.docs), running, request });
  }
  if (recordedAs) {
    const holder = holderOf(record, recordedAs);
    deps.log(`  version: ${recordedAs}${own === recordedAs ? " (as it was recorded)" : own ? ` (it was ${own})` : ""}`);
    if (holder && holder !== sha) deps.log(`    moved from ${holder}, whose notes under it are withdrawn: give again, with --note, the ones that still hold`);
  }
  for (const note of notes) deps.log(`  note: ${note}`);
  for (const name of plan.already) deps.log(`  = ${name}: already on`);
  for (const change of plan.changes) deps.log(`  ${change.to === "on" ? "+" : "-"} ${describeChange(change)}`);
  logChecks(deps, checks, servedOn(running.sound, nextStateOf(state, plan.changes)));
  const why = `${where} was rolled back to ${sha}${request.broken ?? request.word ? `: ${request.broken ?? request.word}` : ""}`;
  const written = await writeEntry(writer(ctx, deps), {
    store: ctx.store, environment: ctx.environment, kind: rollback ? "rollback" : "release", state, record, declaration: running.sound, changes: plan.changes, request, commit: running.commit,
    notes: await readNotes(ctx.docs),
    nextRecord: (stamp) => goLive(record, { sha, notes, version: rollback || (own && ctx.environment === PRODUCTION) ? null : recordedAs, why, ...stamp }),
    logged: { released: sha, ...(recordedAs ? { release_version: recordedAs } : {}), notes, ...(checks.length > 0 ? { checks: checks.map(({ flag, entry, at }) => ({ flag, entry, at })) } : {}) },
  });
  const code = await reportWrite(ctx, deps, written);
  deps.log(code === 0 ? `the ${rollback ? "rollback" : "release"} of ${rollback ? `${where} to ${sha}` : `${sha} to ${where}`} is recorded${recordedAs ? `${rollback ? ", which is" : " as"} ${recordedAs}` : ""}` : "written, but not confirmed");
  return code;
}

/** `--version`, or a usage error saying what one looks like. */
function versionArg(raw) {
  if (!isVersion(raw)) throw new UsageError(`--version must be v and three numbers, as in v1.0.0, with nothing before or after: got ${JSON.stringify(raw)}`);
  return raw;
}

/**
 * The rule about the version of a release of `sha` in `environment`, started with `version` or
 * with none: `{ recordedAs, problems }`. `record` is that environment's own release record, and
 * `recordedAs` the version the release is recorded under: the one given, or the one the record
 * holds for `sha`, or null. With a version it is versionProblems; without one the release is
 * refused once the record holds any version.
 *
 * It is the one place the rule is written. `flags release` asks it when a release is recorded
 * and the release gate asks it, about live, before the release is deployed.
 */
async function releaseVersionRule(ctx, { environment, record, sha, version }) {
  const recordedAs = version ?? versionOf(record, sha);
  if (recordedAs) return { recordedAs, problems: await versionProblems(ctx, { sha, version: recordedAs, released: environment === PRODUCTION }) };
  return { recordedAs, problems: lastVersion(record) ? [`${envName(environment)} records its releases by version, and ${sha} has none: give it one with --version vX.Y.Z`] : [] };
}

/**
 * Why `sha` cannot be recorded, or tagged, as `version`: a list of problems. Live's record is the
 * only authority on versions: it must hold `sha` as `version` or be able to take it. For what is
 * `released` (a recording on live, a tag) pre-prod must also hold it as that now, so that what
 * was read there is what is released. A record that cannot be read is a problem.
 */
async function versionProblems({ cf, repo, configs, open }, { sha, version, released }) {
  const problems = [];
  const read = async (environment) => {
    try {
      const store = await lookupStore(cf, { repo, environment, configs });
      return store ? await readRecord(open(store, environment)) : emptyRecord();
    } catch (err) {
      problems.push(`${envName(environment)}'s release record could not be read, so whether ${sha} may be ${version} is not known: ${withoutAccount(err.message)}`);
      return null;
    }
  };
  const live = await read(PRODUCTION);
  const problem = live && versionProblem(live, { sha, version });
  if (problem) problems.push(problem);
  if (!released || problem) return problems;
  const preprod = await read(PREPROD);
  const label = preprod && versionOf(preprod, sha);
  if (preprod && label !== version) {
    problems.push(`pre-prod's release record ${label ? `holds ${sha} as ${label}, not ${version}` : `does not hold ${sha} as ${version}`}. Record it on pre-prod first, while pre-prod runs that commit, so that what is released is what was read there: portfolio-app flags release --env ${PREPROD} --sha ${sha} --version ${version} --by <name> [--note "<one line>"…]`);
  }
  return problems;
}

/** `flags before-notes`: lines for what changed before the app had versions. They belong to no release. */
async function flagsBeforeNotesCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`flags before-notes needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const request = flipRequest(values, deps, environmentArg(values), "before");
  const notes = [...new Set(values.note ?? [])];
  if (notes.length === 0) throw new UsageError(`flags before-notes needs --note "<one line>" (repeat it for more than one; they are shown in the order given)`);
  for (const given of ["sha", "to", "version", "flag"]) {
    if (values[given] !== undefined && values[given].length !== 0) throw new UsageError(`flags before-notes takes no --${given}: these lines belong to no release, and their heading is worked out from the first version recorded`);
  }
  for (const note of notes) {
    const problem = lineProblem(note);
    if (problem) throw new UsageError(`--note "${note}" ${problem}`);
  }
  const ctx = await flagsContext(values, deps, "before-notes");
  const where = envName(ctx.environment);
  const record = await readRecord(ctx.docs);
  deps.log(`portfolio-app flags before-notes --env ${ctx.environment} — ${ctx.repo} (store "${ctx.store.title}")`);
  const fresh = notes.filter((note) => !beforeLines(record).includes(note));
  for (const note of notes.filter((n) => !fresh.includes(n))) deps.log(`  = already recorded: ${note}`);
  const running = await runningDeclaration(ctx, deps.run);
  if (fresh.length === 0) return await finishUnchanged(ctx, deps, { said: "nothing to record", state: await readState(ctx.docs), record, notes: await readNotes(ctx.docs), running, request });
  for (const note of fresh) deps.log(`  + ${note}`);
  const written = await writeEntry(writer(ctx, deps), {
    store: ctx.store, environment: ctx.environment, kind: "before-notes", state: await readState(ctx.docs), record, declaration: running.sound, request, commit: running.commit,
    notes: await readNotes(ctx.docs),
    nextRecord: (stamp) => addBefore(record, { notes: fresh, ...stamp }),
    logged: { before: fresh },
  });
  const code = await reportWrite(ctx, deps, written);
  const first = written.notes.before?.version;
  deps.log(first ? `  ${where}'s release-notes page shows them last, under "Before ${first}"`
    : `  not shown yet: ${where} has recorded no version, so there is no true heading for them. They appear, under "Before vX.Y.Z", with the first release recorded with --version`);
  deps.log(code === 0 ? "done" : "written, but not confirmed");
  return code;
}

async function flagsWithdrawNoteCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`flags withdraw-note needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const request = flipRequest(values, deps, environmentArg(values), "withdraw");
  if (values.note?.length !== 1) throw new UsageError(`flags withdraw-note needs one --note "<the note, word for word>"`);
  const [note] = values.note;
  const ctx = await flagsContext(values, deps, "withdraw-note");
  const record = await readRecord(ctx.docs);
  deps.log(`portfolio-app flags withdraw-note --env ${ctx.environment} — ${ctx.repo} (store "${ctx.store.title}")`);
  const running = await runningDeclaration(ctx, deps.run);
  if (withdrewNote(record, note)) {
    const state = await readState(ctx.docs);
    const served = await readNotes(ctx.docs);
    if (ctx.docs.owed().length > 0) return await finishUnchanged(ctx, deps, { said: "that note was withdrawn already", state, record, notes: served, running, request });
  }
  if (!holdsNote(record, note)) {
    deps.log(`✗ no release of ${envName(ctx.environment)} has the note "${note}", nor is it one of its lines from before versions, or it was withdrawn already. A feature's line is not a note: it comes from ${FLAGS_FILE} and goes with its switch.`);
    deps.log("nothing was changed — refusing");
    return 1;
  }
  const written = await writeEntry(writer(ctx, deps), {
    store: ctx.store, environment: ctx.environment, kind: "note-withdrawn", state: await readState(ctx.docs), record, declaration: running.sound, request, commit: running.commit,
    notes: await readNotes(ctx.docs),
    nextRecord: (stamp) => withdrawNote(record, { note, why: request.reason, ...stamp }),
    logged: { reason: request.reason },
  });
  const code = await reportWrite(ctx, deps, written);
  deps.log(code === 0 ? "done" : "written, but not confirmed");
  return code;
}

async function flagsNotesCommand(values, deps) {
  const ctx = await flagsContext(values, deps, "notes");
  const running = await runningDeclaration(ctx, deps.run);
  const state = await readState(ctx.docs, { lenient: true });
  const served = servedNotes(await readNotes(ctx.docs), { declaration: running.declaration, state });
  if (running.doubt) deps.error(`! ${running.doubt}. The page may serve other lines than these.`);
  // What the page serves is printed whatever the record holds: the record only says what is waiting.
  let waiting = [];
  try {
    const record = await readRecord(ctx.docs, { lenient: true });
    if (!firstVersion(record)) waiting = beforeLines(record);
  } catch (err) {
    deps.error(`! the release record could not be read (${withoutAccount(err.message)}), so whether lines from before versions are waiting is not known`);
  }
  if (waiting.length > 0) {
    deps.error(`! not shown: the lines from before versions. ${envName(ctx.environment)} has recorded no version to head them with ("Before vX.Y.Z"). They are:`);
    for (const line of waiting) deps.error(`!   ${line}`);
  }
  warnBehind(ctx.docs, deps);
  deps.log(JSON.stringify(served, null, 2));
  return 0;
}

async function flagsLogCommand(values, deps) {
  const ctx = await flagsContext(values, deps, "log");
  if (values.entry !== undefined) {
    if (!/^[0-9TZ:-]+-[0-9a-f]{8}$/.test(values.entry)) throw new UsageError(`--entry is an id as "flags log" prints it`);
    const entry = await readKey(ctx.cf, ctx.store.id, `log/${values.entry}`);
    if (entry === null) {
      deps.log(`no log entry ${values.entry} in ${envName(ctx.environment)}`);
      return 1;
    }
    for (const line of formatEntry(entry)) deps.log(line);
    if ((entry.kind === "emergency-off" || entry.kind === "rollback") && entry.report_owed && entry.environment === PRODUCTION) for (const line of ["", ...formatAfterReport(entry, { repo: ctx.repo })]) deps.log(line);
    return 0;
  }
  const entries = await readLog(ctx.cf, ctx.store.id);
  deps.log(`${ctx.repo}: the newest entries in ${envName(ctx.environment)} (store "${ctx.store.title}")`);
  if (entries.length === 0) deps.log("  none yet");
  for (const entry of entries) for (const line of formatEntry(entry)) deps.log(`  ${line}`);
  return 0;
}

async function flagsReportCommand(values, deps) {
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const repo = flagsRepo(values, deps.run, cloneDir, "flags report");
  const cf = deployCf(values, deps);
  const open = opener(deps, cf);
  const side = async (environment) => {
    const ctx = { cf, configs, environment, cloneDir, store: await findStore(cf, { repo, environment, configs }) };
    const running = await runningDeclaration(ctx, deps.run);
    // A commit whose flags.json cannot be read, or leaves out a faulty entry, is not described.
    const commit = running.sound ? running.commit : { ...running.commit, sha: null, problem: running.doubt };
    const docs = open(ctx.store, environment);
    return { store: ctx.store, docs, commit, declaration: running.declaration, state: await readState(docs, { lenient: true }) };
  };
  const preprod = await side(PREPROD);
  const live = await side(PRODUCTION);
  for (const { docs } of [preprod, live]) warnBehind(docs, deps);
  let merged = null;
  let gate = null;
  if (preprod.commit.sha && live.commit.sha && preprod.commit.sha !== live.commit.sha) {
    const listed = deps.run("git", ["-C", cloneDir, "log", "--first-parent", `--format=${MERGED_FORMAT}`, `${live.commit.sha}..${preprod.commit.sha}`]);
    if (listed.code === 0) merged = parseMerged(listed.stdout);
    try {
      const sha = preprod.commit.sha;
      const shown = await readRecord(preprod.docs);
      const version = versionOf(shown, sha) ?? undefined;
      const { ok, as, checks } = await askReleaseGate({ cf, run: deps.run, repo, configs, open }, { sha, version });
      gate = { ok, as, unrecorded: version === undefined && lastVersion(shown) !== null, reasons: checks.filter((c) => !c.ok).map((c) => c.reason) };
    } catch (err) {
      gate = { ok: false, as: null, unrecorded: false, reasons: [`it could not be read: ${withoutAccount(err.message)}`] };
    }
  }
  let sinceRelease = null;
  try {
    sinceRelease = sinceLastRelease(await readLog(cf, live.store.id, { limit: 50 }));
  } catch {
    // The view says the log could not be read.
  }
  let checks = null;
  try {
    if (preprod.commit.sha) checks = await readChecks(preprod.docs, preprod.commit.sha);
  } catch {
    // The view says the recorded checks could not be read.
  }
  let host = null;
  try {
    host = preprodHost(siteSettings(values, deps.run).domain);
  } catch {
    // Without the site's hostname the view gives paths to look at, not addresses.
  }
  for (const line of formatReport({ repo, preprod, live, merged, gate, sinceRelease, host, checks, now: (deps.now ?? Date.now)() })) deps.log(line);
  return 0;
}

/** A read of the backup bucket, with the permission named when the setup token is refused it. */
async function fromBucket(read) {
  try {
    return await read();
  } catch (err) {
    if (err.status !== 401 && err.status !== 403) throw err;
    throw new Error(`the setup token may not read the bucket "${BACKUP_BUCKET}" — add "Workers R2 Storage: Edit" to it (${withoutAccount(err.message)})`);
  }
}

/**
 * `flags restore`: an app's switch store as one of the backup's snapshots has it. It does not go
 * through flagsContext: the store may be gone, or hold what no other command can read. All of it
 * is done with the setup token, on the owner's machine: the deploy token is in every app's CI,
 * which must not be able to read the account's buckets.
 */
async function flagsRestoreCommand(values, deps) {
  if (values.env === undefined) throw new UsageError(`flags restore needs --env ${PREPROD} or --env ${PRODUCTION}`);
  const environment = environmentArg(values);
  if (!/^\d{4}-\d\d-\d\d$/.test(values.from ?? "")) throw new UsageError("flags restore needs --from <YYYY-MM-DD>, the day of the snapshot");
  // Only a write needs to be asked for by name, and in live on the owner's word.
  const request = values.apply ? flipRequest(values, deps, environment, "restore") : null;
  const { cloneDir, configs } = workerConfigs(values, deps.run);
  const repo = flagsRepo(values, deps.run, cloneDir, "flags restore");
  const config = loadConfig(values.config ?? defaultConfigPath(), deps.run);
  const cf = { fetch: deps.fetch, accountId: config.accountId, token: keychainRead(deps.run, SETUP_TOKEN_ACCOUNT) };
  const title = storeName(repo, environment);
  let store;
  try {
    store = (await listStores(cf)).find((s) => s.title === title) ?? null;
  } catch (err) {
    throw permissionError(err, { token: "setup token", doing: "read the account's key-value stores" });
  }
  deps.log(`portfolio-app flags restore --env ${environment} --from ${values.from} — ${repo} (store "${title}") — ${values.apply ? "applying" : "plan only; nothing changes without --apply"}`);
  const picked = pickSnapshot(await fromBucket(() => listSnapshots(cf, title)), values.from, title);
  if (picked.problem) {
    deps.log(`✗ ${picked.problem}`);
    return 1;
  }
  const snapshot = picked.snapshot.name;
  const keys = await fromBucket(() => readSnapshot(cf, snapshot, title));
  const running = await runningOrUnknown({ cf, configs, environment, cloneDir }, deps.run);
  const plan = await planRestore(cf, { store, keys, declaration: running.sound });
  deps.log(`  snapshot ${snapshot}: ${Object.keys(keys).length} key(s)`);
  if (!store) deps.log(`  + the store "${title}" does not exist: it is created, with a new id`);
  if (!running.sound) deps.log(`! ${running.doubt ?? `what ${envName(environment)} is running could not be read: ${running.commit.problem}`}. Switches are named as they are stored; which of them are served is not known`);
  for (const line of formatRestorePlan(plan)) deps.log(line);
  const toWrite = plan.documents.length + plan.once.length;
  if (store && toWrite === 0) {
    deps.log("the store holds everything the snapshot holds; nothing to restore");
    return 0;
  }
  if (!values.apply) {
    deps.log(`${toWrite} key(s) to write; with the owner's word, run it again with --apply`);
    return 0;
  }

  const created = !store;
  if (created) {
    try {
      store = await createStore(cf, title);
    } catch (err) {
      throw permissionError(err, { token: "setup token", doing: `create the store "${title}"` });
    }
    deps.log(`  + created key-value store "${title}" (id ${store.id})`);
  }
  const { entry, pairs } = await applyRestore({ cf, randomBytes: deps.randomBytes ?? randomBytes, now: deps.now ?? Date.now }, { store, plan, snapshot, environment, declaration: running.sound, request, commit: running.commit });
  deps.log(`  recorded as ${entry.id} by ${entry.by}${entry.word ? `, on the owner's word: "${entry.word}"` : ""}`);
  deps.log(`  written. Waiting for the store to show it, up to ${SEEN_WAIT.forMs / 1000} seconds`);
  let confirmed = false;
  try {
    const unshown = await confirmRestore({ cf, sleep: deps.sleep ?? sleep }, { store, pairs });
    confirmed = unshown.length === 0;
    if (!confirmed) deps.log(`✗ it was written, but the store still does not show ${unshown.map((k) => `"${k}"`).join(", ")}. Run "flags status" and this plan again before relying on it`);
  } catch (err) {
    deps.log(`✗ it was written, but the store could not be read back: ${withoutAccount(err.message)}. Run "flags status" and this plan again before relying on it`);
  }
  const bound = configs.flatMap(({ file, config }) => (bindingsOf(config, environment).kv_namespaces ?? [])
    .filter((e) => e?.binding === FLAGS_BINDING && e.id !== store.id).map(() => file));
  if (created || bound.length > 0) {
    deps.log(`! the store's id is ${store.id}${bound.length > 0 ? `, and ${bound.join(", ")} binds another` : ""}. Until every Worker config of the app holds this id as ${FLAGS_BINDING} and is released, its Workers read every switch as off and the release notes as empty`);
    deps.log(`! then, on the owner's machine, run "portfolio-app bootstrap-site --env ${PREPROD}" and again with --apply, so that the backup copies this store`);
  }
  deps.log(confirmed ? "done" : "written, but not confirmed");
  return confirmed ? 0 : 1;
}

const FLAGS_COMMANDS = {
  check: flagsCheckCommand,
  status: flagsStatusCommand,
  on: (values, deps) => flagsFlipCommand("on", values, deps),
  off: (values, deps) => flagsFlipCommand("off", values, deps),
  "record-check": flagsRecordCheckCommand,
  report: flagsReportCommand,
  release: (values, deps) => flagsLiveCommand(values, deps, { rollback: false }),
  "rolled-back": (values, deps) => flagsLiveCommand(values, deps, { rollback: true }),
  "before-notes": flagsBeforeNotesCommand,
  "withdraw-note": flagsWithdrawNoteCommand,
  notes: flagsNotesCommand,
  log: flagsLogCommand,
  restore: flagsRestoreCommand,
};

/**
 * The switch-store step of a bootstrap, planned and printed: `{ actions, conflict }`, or null
 * when this bootstrap has no such step (the repo declares no switches). `only` is
 * `bootstrap --flags-only`, which always has it.
 */
async function planFlagStoreStep(values, deps, { environment, repo, cloneDir, setupCf, only }) {
  if (!only && !usesFlags(cloneDir)) return null;
  let configs;
  try {
    configs = loadWorkerConfigs(deps.run, cloneDir, [].concat(values.wrangler ?? []));
  } catch (err) {
    throw new UsageError(err.message);
  }
  const problem = configProblem(configs);
  if (problem) throw new UsageError(problem.message);
  let deployToken = null;
  const actions = await planFlagStore({ cf: setupCf, deployCf: () => (deployToken ??= deployCf(values, deps)) }, { repo, environment, configs });
  const conflict = actions.some((a) => a.state === "conflict");
  deps.log(formatFlagStorePlan(actions, { repo, environment, apply: values.apply && !conflict, only }));
  return { actions, conflict };
}

async function bootstrapFlagsOnlyCommand(values, deps) {
  const repo = repoArg(values.repo, "bootstrap --flags-only");
  for (const flag of ["public", "public-path", "d1", "path", "access-vars"]) {
    const given = Array.isArray(values[flag]) ? values[flag].length > 0 : Boolean(values[flag]);
    if (given) throw new UsageError(`--${flag} does not go with --flags-only, which sets up the switch store and nothing else`);
  }
  const environment = environmentArg(values);
  const config = loadConfig(values.config ?? defaultConfigPath(), deps.run);
  const setupCf = { fetch: deps.fetch, accountId: config.accountId, token: keychainRead(deps.run, SETUP_TOKEN_ACCOUNT) };
  const step = await planFlagStoreStep(values, deps, { environment, repo, cloneDir: resolve(values.clone ?? "."), setupCf, only: true });
  if (step.conflict) return 2;
  if (!values.apply) return 0;
  deps.log("applying:");
  await applyFlagStore({ cf: setupCf, log: deps.log }, step.actions);
  await applyStoreBackup({ cf: setupCf, log: deps.log }, step.actions);
  deps.log("done");
  return 0;
}

async function bootstrapSiteCommand(values, { fetch, run, log }) {
  environmentArg(values, { only: PREPROD });
  const config = loadConfig(values.config ?? defaultConfigPath(), run);
  const cf = { fetch, accountId: config.accountId, token: keychainRead(run, SETUP_TOKEN_ACCOUNT) };
  const actions = [...await planSite({ cf, run, fetch }, { config }), ...await planBackup({ cf })];
  const hasConflict = actions.some((a) => a.state === "conflict");
  log(formatSitePlan(actions, { config, apply: values.apply && !hasConflict }));
  if (hasConflict) return 2;
  if (!values.apply) return 0;
  log("applying:");
  await applySite({ cf, run, log }, actions.filter((a) => a.step !== "backup"));
  await applyBackup({ cf, log }, actions.filter((a) => a.step === "backup"));
  log("done");
  return 0;
}

async function bootstrapPreprodCommand(values, deps) {
  const { fetch, run, log } = deps;
  const repo = repoArg(values.repo, "bootstrap");
  for (const flag of ["public", "public-path", "d1", "path"]) {
    const given = Array.isArray(values[flag]) ? values[flag].length > 0 : Boolean(values[flag]);
    if (given) throw new UsageError(`--${flag} does not go with --env ${PREPROD}: pre-prod has one sign-in app for the whole host, and every name is derived`);
  }
  const cloneDir = resolve(values.clone ?? ".");
  const config = loadConfig(values.config ?? defaultConfigPath(), run);
  const cf = { fetch, accountId: config.accountId, token: keychainRead(run, SETUP_TOKEN_ACCOUNT) };
  let deployToken = null;
  const lazyDeployCf = () => (deployToken ??= deployCf(values, deps));
  const opts = { repo, cloneDir, wranglers: values.wrangler ?? [], accessVars: values["access-vars"], config };
  const actions = await planPreprodBootstrap({ cf, deployCf: lazyDeployCf, run }, opts);
  // Each of these environments holds a Cloudflare credential, so each takes jobs from main only.
  const creating = actions.filter((a) => a.kind === "gh-environment" && a.state === "create").map((a) => a.environment);
  const database = actions.some((a) => a.environment === PREPROD_DATA);
  const branches = planBranchRestriction(run, repo, { creating, environments: restrictedEnvironments({ database }) });
  const hasConflict = actions.some((a) => a.state === "conflict");
  log(formatPreprodPlan(actions, { repo, apply: values.apply && !hasConflict }));
  log(`Branch restriction (GitHub environments of ${repo})`);
  for (const a of branches) log(`  ${{ ok: "✓", create: "+", warn: "!" }[a.state]} ${a.summary}`);
  const store = await planFlagStoreStep(values, deps, { environment: PREPROD, repo, cloneDir, setupCf: cf, only: false });
  if (hasConflict || store?.conflict) return 2;
  if (!values.apply) return 0;
  log("applying:");
  const restrict = (environment) => applyBranchRestriction({ run, log }, branches.filter((a) => a.environment === environment), repo);
  await applyPreprodBootstrap({ cf, deployCf: lazyDeployCf, run, restrict, randomBytes: deps.randomBytes ?? randomBytes, sleep: deps.sleep ?? sleep, now: deps.now, log }, actions, opts);
  restrict(PRODUCTION);
  if (store) {
    await applyFlagStore({ cf, log }, store.actions);
    await applyStoreBackup({ cf, log }, store.actions);
  }
  log("done");
  return 0;
}

function repoArg(repo, command) {
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError(`${command} needs --repo <owner/name>`);
  return repo;
}

function shaArg(raw, flag) {
  try {
    return fullSha(raw);
  } catch (err) {
    throw new UsageError(`${flag}: ${err.message}`);
  }
}

async function verifyCommand(values, { fetch, run, log }) {
  if (!values.path) throw new UsageError("verify needs --path /<prefix>");
  const prefix = prefixArg(values.path);
  const publicPaths = publicPathsArg(values, prefix);
  let { domain, team } = values;
  if (!domain) {
    const configPath = values.config ?? defaultConfigPath();
    if (!existsSync(configPath)) throw new UsageError("verify needs --domain <host> (or a config file that names one)");
    const config = loadConfig(configPath, run);
    domain = config.domain;
    team ??= config.team;
  }
  const { ok, results } = await verifyPath({ fetch, domain, prefix, team, publicPaths });
  for (const r of results) log(`${r.ok ? "✓" : "✗"} ${r.url} ${r.reason}`);
  if (publicPaths.length > 0) {
    log(ok ? `${domain}${prefix} is behind Cloudflare Access, and its ${publicPaths.length} public path(s) answer signed out`
      : `${domain}${prefix} is NOT set up as a mixed app (sign-in except ${publicPaths.join(", ")}) — refusing`);
  } else {
    log(ok ? `${domain}${prefix} is behind Cloudflare Access` : `${domain}${prefix} is NOT behind Cloudflare Access — refusing`);
  }
  return ok ? 0 : 1;
}

/**
 * The Workers step of a live `bootstrap`: the clone's live Workers, each against what
 * Cloudflare reports. It is planned before the plan is printed, because it also decides one
 * line of the route step: a route is not attached to a Worker that is still the placeholder.
 * Returns `{ actions, deployCf }`.
 */
async function planLiveWorkersStep(values, deps, { cloneDir, config, actions: plan }) {
  let token = null;
  // The config is already read: the deploy token comes from the job's environment or the keychain, as for every other command.
  const lazyDeployCf = () => (token ??= { fetch: deps.fetch, ...deployCredentials({ run: deps.run, env: deps.env }, () => config) });
  const note = (state, summary) => ({ step: "workers", kind: "worker", state, summary });
  let actions;
  if (plan.some((a) => a.state === "conflict")) {
    actions = [note("info", "not looked at while the plan above has a conflict")];
  } else {
    const { names, notes } = liveWorkerNames(deps.run, cloneDir, values.wrangler);
    actions = [...notes.map((n) => note("warn", n)), ...(await planWorkers({ deployCf: lazyDeployCf }, names))];
    for (const route of plan.filter((a) => a.kind === "route" && a.state === "create" && a.script)) {
      const found = actions.find((a) => a.name === route.script);
      // The route step saw the Worker in the account's list, which is no evidence that the app is deployed.
      if (!found || found.unread || found.serves === "deploy") continue;
      Object.assign(route, { state: "info", later: true, ownRoute: false,
        summary: `Worker "${route.script}" ${found.serves === "placeholder" ? "is still the placeholder bootstrap created" : found.serves === "unlisted" ? "serves a version that cannot be told from the placeholder" : "has no deploy the tool can confirm"}, and a route can only name a deployed Worker — re-run with --public after its first deploy to add ${route.pattern}` });
    }
  }
  return { actions, deployCf: lazyDeployCf };
}

async function bootstrapCommand(values, deps) {
  const { fetch, run, log } = deps;
  if (!values.repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(values.repo)) {
    throw new UsageError("bootstrap needs --repo <owner/name>");
  }
  if (!values.path) throw new UsageError("bootstrap needs --path /<prefix>");
  const prefix = prefixArg(values.path);
  const publicPaths = publicPathsArg(values, prefix);
  if (values["access-vars"] && values.public) {
    throw new UsageError("--access-vars needs an Access app: --public has none, so there is no AUD tag to set");
  }
  const cloneDir = resolve(values.clone ?? ".");
  try {
    if (values.wrangler !== undefined) resolveWranglerPath(cloneDir, values.wrangler);
  } catch (err) {
    throw new UsageError(err.message);
  }
  const config = loadConfig(values.config ?? defaultConfigPath(), run);
  const cf = { fetch, accountId: config.accountId, token: keychainRead(run, SETUP_TOKEN_ACCOUNT) };
  const opts = { repo: values.repo, prefix, cloneDir, d1Flag: values.d1, wrangler: values.wrangler, accessVars: values["access-vars"],
    public: values.public, publicPaths, config };

  const actions = await planBootstrap({ cf, run, fetch }, opts);
  // An app's first deploy must not create its Workers: they are made here, where waiting for Cloudflare is safe.
  let workers;
  try {
    workers = await planLiveWorkersStep(values, deps, { cloneDir, config, actions });
  } catch (err) {
    // The plan of everything else is still worth reading when Cloudflare fails to answer about a Worker.
    const unread = { step: "workers", kind: "worker", state: "conflict", summary: `the Workers could not be looked at: ${withoutAccount(err.message)}` };
    log(formatPlan([...actions, unread], { ...opts, apply: false }));
    throw err;
  }
  // "production" holds the deploy token, so it takes jobs from main only (the owner's rule of 2026-12-29).
  const creating = actions.some((a) => a.kind === "gh-environment" && a.state === "create") ? [PRODUCTION] : [];
  const branches = planBranchRestriction(run, values.repo, { creating, environments: [PRODUCTION] });
  const whole = [...actions, ...workers.actions];
  const hasConflict = whole.some((a) => a.state === "conflict");
  log(formatPlan(whole, { ...opts, apply: values.apply && !hasConflict }));
  log(`Branch restriction (GitHub environment "${PRODUCTION}" of ${values.repo})`);
  for (const a of branches) log(`  ${{ ok: "✓", create: "+", warn: "!" }[a.state]} ${a.summary}`);
  // A repo that declares switches also gets its live switch store; any other repo gets what it always got.
  const store = await planFlagStoreStep(values, deps, { environment: PRODUCTION, repo: values.repo, cloneDir, setupCf: cf, only: false });
  if (hasConflict || store?.conflict) return 2;
  if (!values.apply) return 0;

  log("applying:");
  await applyBootstrap({ cf, run, fetch, sleep: deps.sleep ?? sleep, log }, actions, opts);
  applyBranchRestriction({ run, log }, branches, values.repo);
  if (store) await applyFlagStore({ cf, log }, store.actions);
  await applyWorkers({ deployCf: workers.deployCf, sleep: deps.sleep ?? sleep, now: deps.now, log }, workers.actions);
  if (store) await applyStoreBackup({ cf, log }, store.actions);
  log("done");
  return 0;
}

/** `key-watch [--config <settings file>] [--apply]`: the key watch's two Workers. */
function keyWatchCommand(values, deps) {
  const path = values.config ?? defaultSettingsPath();
  if (!existsSync(path)) throw new UsageError(`no key-watch settings at ${path} — see the README, "key-watch" (or pass --config)`);
  if (isInsideGitWorkTree(deps.run, path)) throw new UsageError(`${path} is inside a git work tree; keep it outside any repo so it cannot be committed`);
  const { accountId } = loadConfig(defaultConfigPath(), deps.run);
  return deployWatch(deps, { settings: parseSettings(readFileSync(path, "utf8"), path), accountId, apply: values.apply });
}

/** Every option of every command, as `parseArgs` takes them. An action's inputs are named after them. */
export const OPTIONS = {
  repo: { type: "string" },
  path: { type: "string", multiple: true },
  d1: { type: "string" },
  public: { type: "boolean", default: false },
  "public-path": { type: "string", multiple: true },
  clone: { type: "string" },
  wrangler: { type: "string", multiple: true },
  "access-vars": { type: "boolean", default: false },
  config: { type: "string" },
  domain: { type: "string" },
  team: { type: "string" },
  apply: { type: "boolean", default: false },
  env: { type: "string" },
  "allow-cron": { type: "string", multiple: true },
  "allowed-destination": { type: "string", multiple: true },
  "protected-path": { type: "string", multiple: true },
  sha: { type: "string" },
  version: { type: "string" },
  to: { type: "string" },
  flag: { type: "string", multiple: true },
  by: { type: "string" },
  word: { type: "string" },
  broken: { type: "string" },
  seen: { type: "string" },
  "with-dependants": { type: "boolean", default: false },
  note: { type: "string", multiple: true },
  reason: { type: "string" },
  entry: { type: "string" },
  from: { type: "string" },
  lost: { type: "string", multiple: true },
  checked: { type: "string" },
  run: { type: "string" },
  "d1-key": { type: "string", multiple: true },
  "flags-only": { type: "boolean", default: false },
  "files-only": { type: "boolean", default: false },
};

/**
 * `--path` and `--wrangler` are repeatable for the pre-prod commands. bootstrap and verify
 * on the live site take one of each and, as before, the last one given wins.
 */
const single = (values) => ({ ...values, path: values.path?.at(-1), wrangler: values.wrangler?.at(-1) });

const COMMANDS = {
  "bootstrap-site": bootstrapSiteCommand,
  "check-env": checkEnvCommand,
  "check-access": checkAccessCommand,
  "check-workers": checkWorkersCommand,
  migrate: migrateCommand,
  seed: seedCommand,
  "verify-deploy": verifyDeployCommand,
  status: statusCommand,
  "release-gate": releaseGateCommand,
  "release-tag": releaseTagCommand,
  rollback: rollbackCommand,
  "check-bindings": checkBindingsCommand,
  "audit-read": auditReadCommand,
  "key-watch": keyWatchCommand,
};

/**
 * The commands a deploy job runs, each published as an action under `actions/`. bootstrap,
 * bootstrap-site and flags restore are not among them: they need the setup token, which CI never holds. Nor is
 * verify: it requests pages signed out, and Cloudflare has answered GitHub's runners with a
 * bare 403 there, so from CI the question goes to the API instead (check-access).
 */
export const ACTION_COMMANDS = ["check-env", "check-access", "check-workers", "migrate", "seed", "verify-deploy", "status", "release-gate", "release-tag", "rollback", "flags-check", "flags-record-check"];
/** An action whose command is two words on the command line. */
const ACTION_ARGV = { "flags-check": ["flags", "check"], "flags-record-check": ["flags", "record-check"] };

/**
 * `keys renew`. It parses its own arguments: the parser's messages quote what it was given,
 * and someone may give it the key.
 */
async function keysCommand(args, deps) {
  if (args.includes("--help") || args.includes("-h")) {
    deps.log(USAGE);
    return 0;
  }
  const [sub, ...rest] = args;
  let values = null;
  try {
    ({ values } = parseArgs({ args: rest, options: { config: { type: "string" }, keys: { type: "string" } } }));
  } catch {
    // Said below, without the argument.
  }
  if (sub !== "renew" || !values) throw new UsageError("use: keys renew [--config <file>] [--keys <file>]. A key is never given on the command line: it is pasted at the prompt");
  const { accountId } = loadConfig(values.config ?? defaultConfigPath(), deps.run);
  const path = values.keys ?? defaultKeysPath();
  if (!existsSync(path)) throw new UsageError(`no key settings at ${path}: it says which repos hold each pre-prod key (README, "keys renew")`);
  if (isInsideGitWorkTree(deps.run, path)) throw new UsageError(`${path} is inside a git work tree; keep it outside any repo so it cannot be committed`);
  const keys = parseKeys(readFileSync(path, "utf8"), path);
  return renewKeys({ sleep, now: Date.now, prompt: readHidden, ...deps }, { accountId, keys });
}

export async function main(argv, deps) {
  const [command, ...rest] = argv;
  try {
    if (command === "keys") return await keysCommand(rest, deps);
    const { values } = parseArgs({
      args: command === "action" || command === "flags" ? rest.slice(rest[0]?.startsWith("-") ? 0 : 1) : rest,
      options: {
        ...OPTIONS,
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help || command === "help" || command === "--help" || command === "-h" || !command) {
      deps.log(USAGE);
      return command ? 0 : 2;
    }
    if (command === "action") {
      // A GitHub action's inputs arrive as INPUT_* variables; they become this command's flags.
      const [wrapped] = rest;
      if (!ACTION_COMMANDS.includes(wrapped)) throw new UsageError(`action needs one of: ${ACTION_COMMANDS.join(", ")}`);
      let flags;
      try {
        flags = argvFromInputs(deps.env ?? {}, OPTIONS);
      } catch (err) {
        throw new UsageError(err.message);
      }
      return await main([...(ACTION_ARGV[wrapped] ?? [wrapped]), ...flags], deps);
    }
    if (command === "flags") {
      const [sub] = rest;
      if (!Object.hasOwn(FLAGS_COMMANDS, sub ?? "")) throw new UsageError(`flags needs one of: ${Object.keys(FLAGS_COMMANDS).join(", ")}`);
      return await FLAGS_COMMANDS[sub](values, deps);
    }
    // bootstrap and verify without --env are the live site's commands, as they always were.
    const environment = values.env === undefined ? null : environmentArg(values);
    if (command === "verify") return environment === PREPROD ? await verifyHostCommand(values, deps) : await verifyCommand(single(values), deps);
    if (command === "bootstrap" && values["flags-only"]) return await bootstrapFlagsOnlyCommand(values, deps);
    if (command === "bootstrap") return environment === PREPROD ? await bootstrapPreprodCommand(values, deps) : await bootstrapCommand(single(values), deps);
    if (command in COMMANDS) return await COMMANDS[command](values, deps);
    throw new UsageError(`unknown command "${command}"`);
  } catch (err) {
    deps.error(`portfolio-app: ${withoutAccount(err.message)}`);
    if (err instanceof LostWrite) await printLost(err, deps);
    if (err instanceof UsageError || err.code?.startsWith("ERR_PARSE_ARGS")) {
      deps.error(USAGE);
      return 2;
    }
    return 1;
  }
}

// Run only when executed (directly or through the npm bin link), not when imported by tests.
const invoked = process.argv[1] && resolve(process.argv[1]);
if (invoked && existsSync(invoked) && realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))) {
  const code = await main(process.argv.slice(2), {
    fetch: globalThis.fetch,
    run: runProcess,
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    env: process.env,
  });
  process.exitCode = code;
}
