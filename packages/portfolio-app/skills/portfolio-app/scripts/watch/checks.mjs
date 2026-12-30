// The key watch's three checks, as functions of what was read. Nothing here reaches the
// network or a clock: ./worker.mjs reads and sends. Each mail is `{ template, subject, data }`,
// rendered by the Jinja templates in ./render/templates.

import { logPath } from "../lib/audit-read.mjs";

export const DATA_ENVIRONMENT = "preprod-data";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A run stops this long before now, so records that arrive late are not skipped. */
export const LOG_LAG = 30 * MINUTE;
/** Each run reads back two of its 4-hour intervals: one missed run loses nothing, and a finding is mailed twice. */
export const READ_BACK = 8 * 60 * MINUTE;
/** The hour (UTC) of the one run a day that also checks renewal and the backups. */
export const DAILY_HOUR = 5;
/** How long after a key is rolled its new value may be verified from the roller's address. */
const ROLL_VERIFY = 15 * MINUTE;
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
 * The calls watched keys made that no real run accounts for, and the rolls seen.
 *
 * `records` are audit records as Cloudflare sends them (the key is `actor.token.id`; its name
 * is often absent). `keys` maps a token id to `{ name, environment, repos, d1 }`. `jobs` are
 * `{ repo, environment, start, end }` in milliseconds. `fromGitHub(address)` says whether an
 * address is one of GitHub's runners'. `allowed(name, method, path, options)` is audit-read's
 * `withinRule`.
 */
export function leakFindings({ records, keys, jobs, fromGitHub, allowed }) {
  const d1Keys = [...keys.values()].filter((k) => k.d1).map((k) => k.name);
  const calls = records
    .filter((r) => r.actor?.context === "api_token")
    .map((r) => ({
      id: r.actor.token?.id, ip: r.actor.ip_address ?? null, time: Date.parse(r.action?.time),
      method: String(r.raw?.method ?? "").toUpperCase(), path: logPath(r.raw?.uri), status: r.raw?.status_code,
    }));

  const rolls = [];
  for (const c of calls) {
    const match = c.method === "PUT" && c.status === 200 && /\/tokens\/([^/]+)\/value$/.exec(c.path);
    if (match && keys.has(match[1])) rolls.push({ id: match[1], name: keys.get(match[1]).name, time: c.time, ip: c.ip });
  }

  const findings = [];
  for (const [id, key] of keys) {
    const own = calls.filter((c) => c.id === id);
    const runs = jobs.filter((j) => j.environment === key.environment && key.repos.includes(j.repo));
    const during = (c) => runs.filter((j) => c.time >= j.start - SLACK && c.time <= j.end + SLACK);
    const flag = (c, why) => findings.push({ id, ...c, why });

    // One job, one address: the address with the most calls claims a job first.
    const byAddress = new Map();
    for (const c of own) byAddress.set(c.ip, [...(byAddress.get(c.ip) ?? []), c]);
    const taken = new Map();
    for (const [ip, list] of [...byAddress].sort((a, b) => b[1].length - a[1].length)) {
      for (const c of list) {
        const verify = c.method === "GET" && /\/tokens\/verify$/.test(c.path);
        if (verify && rolls.some((r) => r.id === id && r.ip === ip && c.time >= r.time && c.time - r.time <= ROLL_VERIFY)) continue;
        const open = during(c);
        if (open.length === 0) {
          flag(c, verify ? "a check of the key, with no run and no renewal to explain it." : `no ${key.environment} job was running at that time.`);
        } else if (!fromGitHub(ip)) {
          flag(c, "the address is not one of GitHub's runners'.");
        } else if (!verify && !allowed(key.name, c.method, c.path, { d1Keys })) {
          flag(c, "no deploy job makes this call.");
        } else {
          const job = open.find((j) => taken.get(j) === ip) ?? open.find((j) => !taken.has(j));
          if (job) taken.set(job, ip);
          else flag(c, "a second address used the key during one run.");
        }
      }
    }
  }
  return { findings, rolls };
}

const usedBy = (key) => `${key.repos.join(", ")} · environment ${key.environment}`;

/** One alert for each key with a finding, and one short notice for each roll. */
export function leakMails({ findings, rolls, keys, owner }) {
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
          repos: key.repos, used_by: listed(key.repos), ends: key.expires ? day(key.expires) : "the date it had",
        },
      },
    });
  }
  for (const roll of rolls) {
    mails.push(notice(`${roll.name} was rolled`, "A key was rolled", "If this was not you, someone can manage your account's keys: sign in, delete keys you do not know, and change your password.", [
      `${roll.name}, ${moment(roll.time)}, from ${roll.ip ?? "an unknown address"}`,
    ]));
  }
  return mails;
}

export const TOKENS_PAGE = "https://dash.cloudflare.com/?to=/:account/settings/api-tokens";

export const notice = (subject, heading, summary, lines, colour = "#0f172a") => ({
  template: "notice", subject, data: { heading, summary, lines, colour },
});

// --- the yearly renewal ---

const utcDay = (ms) => Math.floor(ms / DAY);

/** A mail 5 days before the keys end, at 2 days, on the day, and every 3 days after while undone. */
export function renewalMails({ keys, now, owner }) {
  const ending = [...keys.values()]
    .filter((k) => k.expires)
    .map((k) => ({ ...k, days: utcDay(k.expires) - utcDay(now) }))
    .filter((k) => k.days <= 7)
    .sort((a, b) => a.days - b.days);
  if (!ending.some(({ days }) => days === 5 || days === 2 || (days <= 0 && days % 3 === 0))) return [];
  const [first] = ending;
  const next = new Date(first.expires);
  next.setUTCFullYear(next.getUTCFullYear() + 1);
  return [{
    template: "renew",
    subject: first.days > 0 ? `Yearly key renewal is due in ${first.days} days` : "Yearly key renewal is overdue",
    data: {
      owner, cloudflare_url: TOKENS_PAGE, days: first.days, ends: day(first.expires), new_end: day(next.getTime()),
      command: "portfolio-app keys renew", keys: ending.map((k) => ({ name: k.name, used_by: usedBy(k) })),
    },
  }];
}

// --- backup freshness ---

const SNAPSHOT = /^(.+)\.(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})Z(\.partial)?\.json$/;

/** One mail when a store's newest complete snapshot is older than it should be, or there is none. */
export function backupMails({ names, stores, now }) {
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
