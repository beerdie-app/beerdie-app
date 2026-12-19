// Deployment settings, read once from the env. SETUP_TOKEN and PUBLIC_ORIGIN are typed
// here rather than in wrangler.jsonc: on Cloudflare they are optional secrets or vars,
// and standalone workerd gives null for a missing one (docker/config.capnp).
export interface ConfigEnv {
  RUNTIME: string;
  SETUP_TOKEN?: string | null;
  PUBLIC_ORIGIN?: string | null;
}

export interface Config {
  runtime: string;
  setupToken: string | null;
  // The league's origin from PUBLIC_ORIGIN, e.g. "https://league.example".
  publicOrigin: string | null;
  // Why this instance can't serve, or null. Names the variable, never its value.
  error: string | null;
}

// docker-compose.yml passes "" for an unset variable and workerd gives null for a
// missing one, so both mean "not configured" (SPEC.md §3.4).
function setting(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === "" ? null : value;
}

// A bare http(s) origin, normalized; null if `value` is anything else.
function parseOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const bare =
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  return bare ? url.origin : null;
}

export function readConfig(env: ConfigEnv): Config {
  const runtime = env.RUNTIME;
  // Trimmed: a secret stored with `echo "$TOKEN" | wrangler secret put`, or read from a
  // CRLF .env, ends in a newline or CR. That is still the token setup used, and must keep
  // /setup closed rather than reopen it for recovery (SPEC.md §3.4).
  const setupToken = setting(env.SETUP_TOKEN?.trim());
  const rawOrigin = setting(env.PUBLIC_ORIGIN);
  if (rawOrigin === null) {
    // On Cloudflare the first setup pins the origin; in Docker request.url can't be
    // trusted (TLS ends at a proxy), so the origin must be configured.
    const error = runtime === "docker" ? "PUBLIC_ORIGIN is not set" : null;
    return { runtime, setupToken, publicOrigin: null, error };
  }
  const publicOrigin = parseOrigin(rawOrigin);
  return {
    runtime,
    setupToken,
    publicOrigin,
    error:
      publicOrigin === null
        ? "PUBLIC_ORIGIN must be an origin such as https://league.example"
        : null,
  };
}
