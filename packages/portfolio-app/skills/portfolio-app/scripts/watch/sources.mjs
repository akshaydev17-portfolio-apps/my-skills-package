// What the key watch reads besides Cloudflare's API: GitHub's runs and runner addresses, and
// the names of the backup bucket's objects. Every call here is a GET.

const GITHUB = "https://api.github.com";
/** How far GitHub's clock and Cloudflare's may disagree. */
const CLOCKS = 60_000;
/** A hosted job's longest run: one still running has its deployment last updated at its start. */
const LONGEST_JOB = 6 * 3_600_000;

async function github(fetch, token, path) {
  const res = await fetch(`${GITHUB}${path}`, {
    headers: {
      Accept: "application/vnd.github+json", "User-Agent": "site-key-watch", "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub GET ${path.split("?")[0]} failed with HTTP ${res.status}`);
  return res.json();
}

export const runnerRanges = async (fetch, token) => (await github(fetch, token, "/meta")).actions ?? [];

/**
 * The jobs that used `environment` in `owner/repo` and could cover one of `times` (milliseconds):
 * every job a deployment's statuses name, so a re-run's earlier attempt is kept.
 */
export async function environmentJobs(fetch, token, { owner, repo, environment, times, now }) {
  const base = `/repos/${owner}/${repo}`;
  const deployments = await github(fetch, token, `${base}/deployments?environment=${encodeURIComponent(environment)}&per_page=100`);
  const ids = new Set();
  for (const d of deployments) {
    const from = Date.parse(d.created_at) - CLOCKS;
    const to = Date.parse(d.updated_at) + LONGEST_JOB;
    if (!times.some((t) => !(t < from) && !(t > to))) continue;
    for (const status of await github(fetch, token, `${base}/deployments/${d.id}/statuses?per_page=100`)) {
      const match = /\/job\/(\d+)/.exec(status.log_url || status.target_url || "");
      if (match) ids.add(match[1]);
    }
  }
  const jobs = [];
  for (const id of ids) {
    const job = await github(fetch, token, `${base}/actions/jobs/${id}`);
    if (!job.started_at) continue;
    jobs.push({ repo, environment, start: Date.parse(job.started_at), end: job.completed_at ? Date.parse(job.completed_at) : now });
  }
  return jobs;
}

// --- R2, through its S3 list call (a key scoped to one bucket is not accepted by the REST API) ---

const encoder = new TextEncoder();
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
async function hmac(key, text) {
  const imported = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(text)));
}
const encode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The headers of a signed GET (AWS Signature Version 4, empty body). */
export async function signedGet({ host, path, query, accessKeyId, secretAccessKey, region, now, headers = {} }) {
  const date = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`;
  const payload = await sha256("");
  const all = { host, "x-amz-content-sha256": payload, "x-amz-date": date, ...headers };
  const names = Object.keys(all).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), v]));
  const search = Object.entries(query).map(([k, v]) => `${encode(k)}=${encode(v)}`).sort().join("&");
  const request = ["GET", path, search, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), payload].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, await sha256(request)].join("\n");
  let key = `AWS4${secretAccessKey}`;
  for (const part of scope.split("/")) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  const { host: _host, ...sent } = all;
  return {
    url: `https://${host}${path}${search ? `?${search}` : ""}`,
    headers: { ...sent, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` },
  };
}

const unescapeXml = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tag = (xml, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

/** Every object name in the bucket. The S3 credentials come from an API token: its id, and the SHA-256 of its value. */
export async function bucketNames(fetch, { accountId, bucket, tokenId, token, now }) {
  const names = [];
  const secretAccessKey = await sha256(token);
  for (let cursor = null; ;) {
    const { url, headers } = await signedGet({
      host: `${accountId}.r2.cloudflarestorage.com`, path: `/${bucket}`, region: "auto", now,
      query: { "list-type": "2", ...(cursor ? { "continuation-token": cursor } : {}) },
      accessKeyId: tokenId, secretAccessKey,
    });
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`listing the backup bucket failed with HTTP ${res.status}`);
    const xml = await res.text();
    for (const [, name] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) names.push(unescapeXml(name));
    if (tag(xml, "IsTruncated") !== "true") return names;
    const next = unescapeXml(tag(xml, "NextContinuationToken") ?? "");
    if (!next || next === cursor) throw new Error("the backup bucket was not listed to its end");
    cursor = next;
  }
}
