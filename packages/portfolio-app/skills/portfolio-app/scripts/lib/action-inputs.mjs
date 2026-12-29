// How a GitHub action hands its inputs to the tool: as environment variables, never as
// text pasted into a shell line. `uses: …/actions/check-env@v2.0.0` runs
// `portfolio-app action check-env`, and each input `domain` arrives as `INPUT_DOMAIN`.
// An input that is empty is an input that was not given. A repeatable option takes one
// value per line. Each value is passed as `--name=value`, so a value that starts with a
// dash stays a value.

/** `allow-cron` → `INPUT_ALLOW_CRON`. */
export const inputVariable = (option) => `INPUT_${option.toUpperCase().replace(/-/g, "_")}`;

/** The argv the inputs in `env` stand for, given the CLI's `parseArgs` options. Throws on a boolean that is neither true nor false. */
export function argvFromInputs(env, options) {
  const argv = [];
  for (const [name, spec] of Object.entries(options)) {
    const raw = env[inputVariable(name)];
    if (raw === undefined || raw.trim() === "") continue;
    if (spec.type === "boolean") {
      const value = raw.trim().toLowerCase();
      if (value !== "true" && value !== "false") throw new Error(`input ${name} must be true or false, not "${raw.trim()}"`);
      if (value === "true") argv.push(`--${name}`);
    } else if (spec.multiple) {
      for (const line of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) argv.push(`--${name}=${line}`);
    } else {
      argv.push(`--${name}=${raw.trim()}`);
    }
  }
  return argv;
}
