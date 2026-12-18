import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type ConfigEnv, readConfig } from "../../src/config";
import type { League } from "../../src/league";
import {
  type AuthenticateOptions,
  type AuthenticationResponseJSON,
  type CreationOptionsJSON,
  type RegistrationResponseJSON,
  type RequestOptionsJSON,
  SoftAuthenticator,
  toBase64url,
} from "./soft-authenticator";

export const ORIGIN = "https://league.test";
// Every fresh league's injected clock starts here.
export const T0 = Date.UTC(2026, 11, 17, 20, 0, 0);
export const MINUTE = 60_000;
export const DAY = 86_400_000;

export interface FetchInit extends RequestInit {
  // The Origin header on non-GET/HEAD requests: ORIGIN unless given; null sends none.
  origin?: string | null;
}

export interface TestLeague {
  readonly stub: DurableObjectStub<League>;
  // The DO's clock reads this, so a test moves time by assigning `now`.
  readonly clock: { now: number };
  // A path is resolved against ORIGIN; a full URL is used as given.
  fetch(pathOrUrl: string, init?: FetchInit): Promise<Response>;
  query<T extends Record<string, SqlStorageValue>>(
    sql: string,
    ...bindings: (SqlStorageValue | Uint8Array)[]
  ): Promise<T[]>;
}

// A league on its own new database, configured as if its env held `settings`. Tests
// inject the configuration the way they inject the clock: the vitest pool has one set
// of bindings per run, and these tests need several.
export async function freshLeague(settings: Partial<ConfigEnv> = {}): Promise<TestLeague> {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  const clock = { now: T0 };
  await runInDurableObject(stub, (instance: League) => {
    instance.now = () => clock.now;
    instance.config = readConfig({
      RUNTIME: "cloudflare",
      SETUP_TOKEN: null,
      PUBLIC_ORIGIN: null,
      ...settings,
    });
  });
  return {
    stub,
    clock,
    fetch(pathOrUrl, { origin = ORIGIN, ...init } = {}) {
      const url = /^https?:/.test(pathOrUrl) ? pathOrUrl : `${ORIGIN}${pathOrUrl}`;
      const headers = new Headers(init.headers);
      const method = (init.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && origin !== null && !headers.has("Origin")) {
        headers.set("Origin", origin);
      }
      // Manual, so a test sees the 303 or 308 itself rather than where it leads.
      return stub.fetch(new Request(url, { redirect: "manual", ...init, headers }));
    },
    query<T extends Record<string, SqlStorageValue>>(
      sql: string,
      ...bindings: (SqlStorageValue | Uint8Array)[]
    ): Promise<T[]> {
      return runInDurableObject(stub, (_instance, state) =>
        state.storage.sql.exec<T>(sql, ...bindings).toArray(),
      );
    },
  };
}

// A throwaway setup token: random per test, never a real credential.
export function randomToken(): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function jsonPost(value: unknown, init: FetchInit = {}): FetchInit {
  return {
    ...init,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  };
}

export function startSetup(
  league: TestLeague,
  token: string,
  displayName = "Ada",
): Promise<Response> {
  return league.fetch("/setup/options", jsonPost({ token, displayName }));
}

export async function setupOptions(
  league: TestLeague,
  token: string,
  displayName = "Ada",
): Promise<CreationOptionsJSON> {
  const response = await startSetup(league, token, displayName);
  if (response.status !== 200) {
    throw new Error(`setup options: ${response.status} ${await response.text()}`);
  }
  return response.json<CreationOptionsJSON>();
}

export interface AdminSetup {
  response: Response;
  // The Cookie request header that carries the session.
  cookie: string;
  sessionToken: string;
  options: CreationOptionsJSON;
  credential: RegistrationResponseJSON;
  authenticator: SoftAuthenticator;
}

// The whole first-admin setup, as public/app.js runs it.
export async function setupAdmin(
  league: TestLeague,
  {
    token,
    displayName = "Ada",
    authenticator = new SoftAuthenticator(),
  }: { token: string; displayName?: string; authenticator?: SoftAuthenticator },
): Promise<AdminSetup> {
  const options = await setupOptions(league, token, displayName);
  const credential = await authenticator.register(options, { origin: ORIGIN });
  const response = await league.fetch("/setup/register", jsonPost(credential));
  const sessionToken = sessionTokenOf(response);
  return {
    response,
    cookie: `__Host-bd_session=${sessionToken}`,
    sessionToken,
    options,
    credential,
    authenticator,
  };
}

// The session token a response's Set-Cookie carries, or "" if it sets none.
export function sessionTokenOf(response: Response): string {
  const setCookie = response.headers.get("set-cookie") ?? "";
  return /^__Host-bd_session=([^;]*)/.exec(setCookie)?.[1] ?? "";
}

export async function signinOptions(league: TestLeague): Promise<RequestOptionsJSON> {
  const response = await league.fetch("/signin/options", jsonPost({}));
  if (response.status !== 200) {
    throw new Error(`sign-in options: ${response.status} ${await response.text()}`);
  }
  return response.json<RequestOptionsJSON>();
}

export interface SignIn {
  response: Response;
  // The Cookie request header that carries the new session.
  cookie: string;
  options: RequestOptionsJSON;
  credential: AuthenticationResponseJSON;
}

// The whole passkey sign-in, as public/app.js runs it.
export async function signIn(
  league: TestLeague,
  authenticator: SoftAuthenticator,
  tamper: Partial<AuthenticateOptions> = {},
): Promise<SignIn> {
  const options = await signinOptions(league);
  const credential = await authenticator.authenticate(options, { origin: ORIGIN, ...tamper });
  const response = await league.fetch("/signin/verify", jsonPost(credential));
  return {
    response,
    cookie: `__Host-bd_session=${sessionTokenOf(response)}`,
    options,
    credential,
  };
}

// SQLite BLOBs come back as ArrayBuffers.
export function blob(value: SqlStorageValue | undefined): Uint8Array {
  if (!(value instanceof ArrayBuffer)) throw new Error(`not a BLOB: ${String(value)}`);
  return new Uint8Array(value);
}
