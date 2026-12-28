// Reads the Worker configs of a clone for the commands that work on a whole repo:
// check-env, bootstrap --env preprod, migrate, seed, verify-deploy, status, release-gate
// and rollback.
//
// By default that is every tracked `wrangler.jsonc` / `wrangler.json`, so a repo cannot
// leave one of its Workers out of a check by forgetting it. `--wrangler` (repeatable) names
// them instead; the order given is kept, and it is the order `rollback` works in.

import { existsSync, readFileSync } from "node:fs";
import { PREPROD, nameFor } from "./env.mjs";
import { discoverWranglerFiles, parseJsonc, resolveWranglerPath } from "./wrangler-config.mjs";

/** `[{ file, path, config } | { file, path, problem }]`, one per Worker config. Throws if there is none. */
export function loadWorkerConfigs(run, cloneDir, wranglers = []) {
  const files = wranglers.length > 0 ? wranglers : discoverWranglerFiles(run, cloneDir);
  if (files.length === 0) throw new Error(`no wrangler.jsonc found in ${cloneDir}; pass --clone <dir>, or --wrangler <path> for each Worker config`);
  return files.map((file) => {
    let path;
    try {
      path = resolveWranglerPath(cloneDir, file);
    } catch (err) {
      return { file, path: null, problem: err.message };
    }
    if (file.endsWith(".toml")) return { file, path, problem: `${file} is TOML, which this tool does not read; write the Worker config as wrangler.jsonc` };
    if (!existsSync(path)) return { file, path, problem: `${path} does not exist` };
    try {
      return { file, path, config: parseJsonc(readFileSync(path, "utf8")) };
    } catch (err) {
      return { file, path, problem: `${path}: ${err.message}` };
    }
  });
}

/** The first problem among loaded configs as an Error, or null. */
export function configProblem(configs) {
  const bad = configs.find((c) => c.problem);
  return bad ? new Error(bad.problem) : null;
}

/** The part of a config that describes `environment`'s bindings: the top level, or `env.preprod`. */
export const bindingsOf = (config, environment) => (environment === PREPROD ? config.env?.[PREPROD] ?? {} : config);

/** The Worker each config deploys in `environment`: `[{ file, path, worker }]`. */
export function workersOf(configs, environment) {
  return configs.map(({ file, path, config }) => ({ file, path, worker: nameFor(config.name, environment) }));
}

/**
 * The D1 databases a config binds in `environment`, one per database name:
 * `[{ name, id, migrationsDir, migrationsTable }]`.
 */
export function databasesOf(config, environment) {
  const seen = new Map();
  for (const entry of bindingsOf(config, environment).d1_databases ?? []) {
    if (!entry?.database_name || seen.has(entry.database_name)) continue;
    seen.set(entry.database_name, {
      name: entry.database_name,
      id: entry.database_id ?? null,
      migrationsDir: entry.migrations_dir ?? "migrations",
      migrationsTable: entry.migrations_table ?? "d1_migrations",
    });
  }
  return [...seen.values()];
}
