// The key watch Worker: a timer, four read-only secrets and a mail binding. No route, no
// workers.dev address, and no binding to any database, bucket or store. The Jinja templates
// are rendered by the second Worker behind RENDER (./render/entry.py).

import { run } from "./run.mjs";
import { deliver } from "./mail.mjs";
import { listAuditLogs } from "../lib/cloudflare.mjs";
import { withinRule } from "../lib/audit-read.mjs";

export default {
  async scheduled(controller, env) {
    const fetcher = (url, init) => fetch(url, init);
    await run(JSON.parse(env.SETTINGS), {
      cf: { fetch: fetcher, token: env.CLOUDFLARE_READ_TOKEN, accountId: env.ACCOUNT_ID },
      fetch: fetcher,
      now: controller.scheduledTime,
      githubToken: env.GITHUB_TOKEN,
      backupToken: env.BACKUP_TOKEN,
      deliver: (mail) => deliver(env, mail),
      listAuditLogs,
      allowed: withinRule,
    });
  },
};
