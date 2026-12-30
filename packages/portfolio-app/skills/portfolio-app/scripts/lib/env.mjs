// The names the pre-prod base fixes. Every one is derived from the live name; none is
// chosen per app, so two apps cannot disagree and a new app has nothing to decide.
//
//   thing                 live                     pre-prod
//   hostname              <domain>                 preprod.<domain>
//   wrangler environment  top level                env.preprod
//   Worker                <name>                   <name>-preprod   (wrangler appends it)
//   route                 <domain>/<path>          preprod.<domain>/<path>
//   D1 database           <db>                     <db>-preprod
//   R2 bucket             <bucket>                 <bucket>-preprod
//   service binding       <service>                <service>-preprod
//   GitHub environment    production               preprod
//
// A third GitHub environment, `preprod-data`, holds the token of the job that makes pre-prod's
// copy of the data. It is not an `--env` value: no Worker and no wrangler environment has it.

export const PRODUCTION = "production";
export const PREPROD = "preprod";
export const ENVIRONMENTS = [PRODUCTION, PREPROD];
export const PREPROD_SUFFIX = `-${PREPROD}`;
export const PREPROD_DATA = "preprod-data";

/** The keychain accounts the pre-prod tokens are pasted into: one for each app's deploy token, one for the data token. */
export const preprodTokenAccount = (repo) => `cloudflare-preprod-token-${repo.split("/")[1]}`;
export const PREPROD_DATA_TOKEN_ACCOUNT = "cloudflare-preprod-data-token";

/** The one sign-in app that covers the whole pre-prod hostname, and the token machines use to pass it. */
export const PREPROD_APP_NAME = "preprod (all apps)";
export const SERVICE_TOKEN_NAME = "preprod-checks";
export const SERVICE_POLICY_NAME = "portfolio-app preprod-checks";
/** The GitHub secrets (and, with the keychain prefix below, the keychain accounts) holding the service token. */
export const SERVICE_TOKEN_SECRETS = { id: "CF_ACCESS_CLIENT_ID", secret: "CF_ACCESS_CLIENT_SECRET" };
export const SERVICE_TOKEN_KEYCHAIN = { id: "preprod-checks-client-id", secret: "preprod-checks-client-secret" };

/**
 * The Worker that holds the pre-prod hostname as a Custom Domain, so every pre-prod path no
 * app claims has somewhere to land. It is the one Worker `check-env` lets hold that route.
 */
export const SHELL_WORKER = "site-shell";

/** `--env` as given, or "production" when it was not given; throws on anything else. */
export function parseEnvironment(raw) {
  if (raw === undefined || raw === null) return PRODUCTION;
  if (!ENVIRONMENTS.includes(raw)) throw new Error(`--env must be ${ENVIRONMENTS.join(" or ")}, not "${raw}"`);
  return raw;
}

export const preprodHost = (domain) => `${PREPROD}.${domain}`;
export const twinName = (name) => `${name}${PREPROD_SUFFIX}`;
/** A Worker's (or database's, or bucket's) name in `environment`. */
export const nameFor = (name, environment) => (environment === PREPROD ? twinName(name) : name);
