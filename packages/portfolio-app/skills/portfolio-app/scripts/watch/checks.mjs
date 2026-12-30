// The key watch's three checks, as functions of what was read. Nothing here reaches the
// network or a clock: ./worker.mjs reads and sends. Each mail is `{ template, subject, data }`,
// rendered by the Jinja templates in ./render/templates.

import { logPath, verifiesOwnRoll } from "../lib/audit-read.mjs";
import { newEnd } from "../lib/key-dates.mjs";

export const DATA_ENVIRONMENT = "preprod-data";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A run stops this long before now, so records that arrive late are not skipped. */
export const LOG_LAG = 30 * MINUTE;
/** Each run reads back two of its 4-hour intervals: one missed run loses nothing, and a finding is mailed twice. */
export const READ_BACK = 8 * 60 * MINUTE;
/** The hour (UTC) of the one run a day that also checks renewal and the backups. */
export const DAILY_HOUR = 5;
const SLACK = 5_000;
export const SNAPSHOT_MAX_AGE_HOURS = 26;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const day = (ms) => {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
export const moment = (ms) => `${day(ms)}, ${new Date(ms).toISOString().slice(11, 16)} UTC`;

const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

// --- addresses ---

function addressValue(text) {
  if (!text.includes(":")) {
    const parts = text.split(".");
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
    return { bits: 32, value: parts.reduce((v, p) => (v << 8n) | BigInt(p), 0n) };
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (half) => (half ? half.split(":") : []);
  const [head, tail] = [groups(halves[0]), groups(halves[1])];
  const zeros = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const all = [...head, ...Array(Math.max(zeros, 0)).fill("0"), ...tail];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { bits: 128, value: all.reduce((v, g) => (v << 16n) | BigInt(`0x${g}`), 0n) };
}

/** Whether an address is in one of the CIDR ranges. */
export function addressRanges(cidrs) {
  const ranges = [];
  for (const cidr of cidrs) {
    const [address, length] = String(cidr).split("/");
    const at = addressValue(address);
    if (!at) continue;
    const shift = BigInt(at.bits - Number(length));
    ranges.push({ bits: at.bits, shift, prefix: at.value >> shift });
  }
  return (address) => {
    const at = addressValue(String(address ?? ""));
    return Boolean(at) && ranges.some((r) => r.bits === at.bits && at.value >> r.shift === r.prefix);
  };
}

// --- the leak check ---

const shortPath = (path) => path.replace(/^\/accounts\/[^/]+/, "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{32}/g, "…");

/**
 * The calls watched keys made that no real run accounts for.
 *
 * `records` are the audit records to judge, as Cloudflare sends them (the key is `actor.token.id`;
 * its name is often absent); a roll that excuses a verify is looked for in `log`. `keys` maps a token id to `{ name, environment, repos, d1 }`. `jobs` are
 * `{ repo, environment, start, end }` in milliseconds. `fromGitHub(address)` says whether an
 * address is one of GitHub's runners'. `allowed(name, method, path, options)` is audit-read's
 * `withinRule`. `unread` holds `repo\nenvironment` for each pair whose jobs were not all read: a
 * call of such a key that only those jobs could account for comes back `unchecked`, not judged.
 */
export function leakFindings({ records, log = records, keys, jobs, unread = new Map(), fromGitHub, allowed }) {
  const d1Keys = [...keys.values()].filter((k) => k.d1).map((k) => k.name);
  const calls = records
    .map((r) => ({
      record: r, id: r.actor?.token?.id, ip: r.actor?.ip_address ?? null, time: Date.parse(r.action?.time),
      method: String(r.raw?.method ?? "").toUpperCase(), path: logPath(r.raw?.uri), status: r.raw?.status_code,
    }));

  const findings = [];
  for (const [id, key] of keys) {
    const own = calls.filter((c) => c.id === id);
    const runs = jobs.filter((j) => j.environment === key.environment && key.repos.includes(j.repo));
    const during = (c) => runs.filter((j) => c.time >= j.start - SLACK && c.time <= j.end + SLACK);
    const flag = (c, why) => findings.push({ id, ...c, why });
    const partial = key.repos.some((repo) => unread.has(`${repo}\n${key.environment}`));
    const leave = (c) => findings.push({ id, ...c, unchecked: true });

    // One job, one address. A call is reported only when no sharing of the jobs covers it
    // together with the calls already fitted; the addresses with the most calls are fitted first.
    const byAddress = new Map();
    for (const c of own) byAddress.set(c.ip, [...(byAddress.get(c.ip) ?? []), c]);
    const needs = [];
    const fits = new Map();
    for (const [ip, list] of [...byAddress].sort((a, b) => b[1].length - a[1].length)) {
      for (const c of list) {
        const verify = c.method === "GET" && /\/tokens\/verify$/.test(c.path);
        // The one exception to the job rule, shared with `audit-read`: `keys renew` verifying what it rolled.
        if (verify && verifiesOwnRoll(c.record, log)) continue;
        const open = during(c);
        if (open.length === 0 && !partial) {
          flag(c, verify ? "a check of the key, with no run and no renewal to explain it." : `no ${key.environment} job was running at that time.`);
        } else if (!fromGitHub(ip)) {
          flag(c, "the address is not one of GitHub's runners'.");
        } else if (!verify && !allowed(key.name, c.method, c.path, { d1Keys })) {
          flag(c, "no deploy job makes this call.");
        } else if (open.length === 0) {
          leave(c);
        } else {
          const need = `${ip}\n${open.map((j) => runs.indexOf(j)).join()}`;
          if (!fits.has(need)) {
            fits.set(need, canShare([...needs, { ip, jobs: open }]));
            if (fits.get(need)) needs.push({ ip, jobs: open });
          }
          if (!fits.get(need)) {
            if (partial) leave(c);
            else flag(c, "a second address used the key during one run.");
          }
        }
      }
    }
  }
  return findings;
}

/** Whether each job can be given to one address so that every need has a job of its own address. */
function canShare(needs, owners = new Map()) {
  const unmet = needs.filter((n) => !n.jobs.some((j) => owners.get(j) === n.ip));
  if (unmet.length === 0) return true;
  const [next] = unmet
    .map((n) => ({ ip: n.ip, free: n.jobs.filter((j) => !owners.has(j)) }))
    .sort((a, b) => a.free.length - b.free.length);
  return next.free.some((job) => {
    owners.set(job, next.ip);
    const shared = canShare(unmet, owners);
    owners.delete(job);
    return shared;
  });
}

const usedBy = (key) => `${key.repos.join(", ") || "no repo named in the settings"} · environment ${key.environment}`;

/** One alert for each key with a finding. */
export function leakMails({ findings, keys, owner }) {
  const mails = [];
  for (const [id, key] of keys) {
    const own = findings.filter((f) => f.id === id).sort((a, b) => a.time - b.time);
    if (own.length === 0) continue;
    const groups = new Map();
    for (const f of own) {
      const at = `${f.ip}\n${f.why}`;
      const group = groups.get(at) ?? { time: moment(f.time), ip: f.ip ?? "an unknown address", why: f.why, call: `${f.method} ${shortPath(f.path)}`, count: 0 };
      group.count += 1;
      groups.set(at, group);
    }
    mails.push({
      template: "leak",
      subject: `ALERT: ${key.name} used outside a real run`,
      data: {
        owner,
        cloudflare_url: TOKENS_PAGE,
        findings: [...groups.values()],
        key: {
          name: key.name, data: key.environment === DATA_ENVIRONMENT || Boolean(key.d1), environment: key.environment,
          repos: key.repos, used_by: listed(key.repos) ?? "any app that holds it", ends: key.expires ? day(key.expires) : "the date it had",
        },
      },
    });
  }
  return mails;
}

export const TOKENS_PAGE = "https://dash.cloudflare.com/?to=/:account/settings/api-tokens";

// --- the yearly renewal ---

const utcDay = (ms) => Math.floor(ms / DAY);

/**
 * A mail 5 days before the keys end, at 2 days, on the day, and every 3 days after while undone.
 * `githubOwner` and `settingsKeys` are the settings file's: what `keys renew` reads from it.
 */
export function renewalMails({ keys, now, owner, githubOwner = owner, settingsKeys = {} }) {
  const dated = [...keys.values()]
    .filter((k) => k.expires)
    .map((k) => ({ ...k, days: utcDay(k.expires) - utcDay(now) }))
    .sort((a, b) => a.days - b.days);
  const ending = dated.filter((k) => k.days <= 7);
  if (!ending.some(({ days }) => days === 5 || days === 2 || (days <= 0 && days % 3 === 0))) return [];
  const [first] = ending;
  const file = {
    githubOwner,
    keys: Object.fromEntries(Object.entries(settingsKeys).map(([name, { repos, environment }]) => [name, { repos, environment }])),
  };
  return [{
    template: "renew",
    subject: `Yearly key renewal is ${first.days > 0 ? `due in ${first.days} days` : first.days === 0 ? "due today" : "overdue"}`,
    data: {
      owner, cloudflare_url: TOKENS_PAGE, days: first.days, ends: day(first.expires),
      new_end: day(newEnd(dated.map((k) => k.expires), now)),
      command: "portfolio-app keys renew",
      // `keys renew` renews every pre-prod key, not only the ones ending now.
      keys: [...keys.values()].map((k) => ({ name: k.name, used_by: usedBy(k) })),
      unlisted: [...keys.values()].map((k) => k.name).filter((name) => !settingsKeys[name]),
      settings_file: JSON.stringify(file, null, 2),
    },
  }];
}

// --- backup freshness ---

const SNAPSHOT = /^(.+)\.(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})Z(\.partial)?\.json$/;

/**
 * One mail when a store's newest complete snapshot is older than it should be, or there is none.
 * The stores judged are `stores` and any other with a snapshot, less the `retired` ones.
 */
export function backupMails({ names, stores, retired = [], now }) {
  const newest = new Map(stores.map((s) => [s, {}]));
  for (const name of names) {
    const match = SNAPSHOT.exec(name);
    if (!match) continue;
    const [, store, date, h, m, s, partial] = match;
    const at = Date.parse(`${date}T${h}:${m}:${s}Z`);
    const seen = newest.get(store) ?? {};
    const kind = partial ? "partial" : "complete";
    if (!seen[kind] || at > seen[kind]) seen[kind] = at;
    newest.set(store, seen);
  }
  for (const store of retired) newest.delete(store);
  const rows = [...newest].sort(([a], [b]) => a.localeCompare(b)).map(([name, { complete, partial }]) => ({
    name,
    stale: !complete || now - complete > SNAPSHOT_MAX_AGE_HOURS * 60 * MINUTE,
    newest: complete ? moment(complete) : "none",
    partial: partial && (!complete || partial > complete) ? moment(partial) : null,
  }));
  if (rows.length > 0 && !rows.some((r) => r.stale)) return [];
  return [{
    template: "backup",
    subject: "Settings backup is out of date",
    data: { max_age_hours: SNAPSHOT_MAX_AGE_HOURS, stores: rows },
  }];
}
