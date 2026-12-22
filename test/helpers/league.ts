import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { insertSession, newSession } from "../../src/auth/session";
import { type ConfigEnv, readConfig } from "../../src/config";
import { LATEST_VERSION } from "../../src/db/migrations";
import type { LeagueContext } from "../../src/http/context";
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

// A plain HTML form post, as a browser sends one: urlencoded fields, with the session
// cookie if given.
export function formPost(fields: Record<string, string>, cookie?: string): FetchInit {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (cookie !== undefined) headers.Cookie = cookie;
  return { method: "POST", headers, body: new URLSearchParams(fields).toString() };
}

export interface LeagueWithAdmin {
  league: TestLeague;
  token: string;
  admin: AdminSetup;
}

// A league after setup, with Ada as its admin.
export async function adminLeague(): Promise<LeagueWithAdmin> {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const admin = await setupAdmin(league, { token });
  if (admin.response.status !== 200) throw new Error(`setup: ${admin.response.status}`);
  return { league, token, admin };
}

export interface CreatedInvite {
  response: Response;
  html: string;
  // The token from the link the page shows, or "" if it shows none.
  token: string;
}

// The admin page's invite form, as a browser posts it.
export async function createInvite(
  league: TestLeague,
  cookie: string,
  displayName: string,
): Promise<CreatedInvite> {
  const response = await league.fetch("/admin/invites", formPost({ displayName }, cookie));
  const html = await response.text();
  const token = /\/invite#([A-Za-z0-9_-]{43})"/.exec(html)?.[1] ?? "";
  return { response, html, token };
}

export function revokeInvite(league: TestLeague, cookie: string, id: number | string) {
  return league.fetch(`/admin/invites/${id}/revoke`, formPost({}, cookie));
}

// The re-enroll button in the admin page's players table, as a browser posts it.
export async function createReenroll(
  league: TestLeague,
  cookie: string,
  playerId: number | string,
): Promise<CreatedInvite> {
  const response = await league.fetch(`/admin/players/${playerId}/reenroll`, formPost({}, cookie));
  const html = await response.text();
  const token = /\/invite#([A-Za-z0-9_-]{43})"/.exec(html)?.[1] ?? "";
  return { response, html, token };
}

export function promote(league: TestLeague, cookie: string, playerId: number | string) {
  return league.fetch(`/admin/players/${playerId}/promote`, formPost({}, cookie));
}

export function demote(league: TestLeague, cookie: string, playerId: number | string) {
  return league.fetch(`/admin/players/${playerId}/demote`, formPost({}, cookie));
}

// The remove confirmation page's form; its checkbox sends anonymize=1 when ticked.
export function removePlayer(
  league: TestLeague,
  cookie: string,
  playerId: number | string,
  { anonymize = false }: { anonymize?: boolean } = {},
) {
  const fields: Record<string, string> = anonymize ? { anonymize: "1" } : {};
  return league.fetch(`/admin/players/${playerId}/remove`, formPost(fields, cookie));
}

// The anonymize confirmation page's form, for a player removed without the box ticked.
export function anonymize(league: TestLeague, cookie: string, playerId: number | string) {
  return league.fetch(`/admin/players/${playerId}/anonymize`, formPost({}, cookie));
}

// The admin page's start-a-season form (S11), as a browser posts it.
export function startSeason(league: TestLeague, cookie: string, name: string) {
  return league.fetch("/admin/seasons", formPost({ name }, cookie));
}

// What the hosting-account holder does to recover admin: set a new SETUP_TOKEN (or
// unset it with null). The rest of the configuration stays.
export async function rotateSetupToken(league: TestLeague, token: string | null): Promise<void> {
  await runInDurableObject(league.stub, (instance: League) => {
    instance.config = readConfig({
      RUNTIME: instance.config.runtime,
      SETUP_TOKEN: token,
      PUBLIC_ORIGIN: instance.config.publicOrigin,
    });
  });
}

// What public/app.js posts once it has read the token from the link's fragment.
export function startInvite(league: TestLeague, token: string): Promise<Response> {
  return league.fetch("/invite/options", jsonPost({ token }));
}

export async function inviteOptions(
  league: TestLeague,
  token: string,
): Promise<CreationOptionsJSON> {
  const response = await startInvite(league, token);
  if (response.status !== 200) {
    throw new Error(`invite options: ${response.status} ${await response.text()}`);
  }
  return response.json<CreationOptionsJSON>();
}

export interface AcceptedInvite {
  response: Response;
  // The Cookie request header that carries the new player's session.
  cookie: string;
  options: CreationOptionsJSON;
  credential: RegistrationResponseJSON;
  authenticator: SoftAuthenticator;
}

// The invitee's whole enrollment, as public/app.js runs it.
export async function acceptInvite(
  league: TestLeague,
  token: string,
  authenticator = new SoftAuthenticator(),
): Promise<AcceptedInvite> {
  const options = await inviteOptions(league, token);
  const credential = await authenticator.register(options, { origin: ORIGIN });
  const response = await league.fetch("/invite/register", jsonPost(credential));
  return {
    response,
    cookie: `__Host-bd_session=${sessionTokenOf(response)}`,
    options,
    credential,
    authenticator,
  };
}

export interface LeagueWithPlayers<Name extends string> extends LeagueWithAdmin {
  // Each invited player's enrollment, by name.
  players: Record<Name, AcceptedInvite>;
}

// A league after setup, with Ada as its admin and each of `names` enrolled through an
// invite: the first gets player id 2, the next 3, and so on.
export async function leagueWithPlayers<const Name extends string>(
  names: readonly Name[],
): Promise<LeagueWithPlayers<Name>> {
  const { league, token, admin } = await adminLeague();
  const players = {} as Record<Name, AcceptedInvite>;
  for (const name of names) {
    const invite = await createInvite(league, admin.cookie, name);
    if (invite.response.status !== 200)
      throw new Error(`invite ${name}: ${invite.response.status}`);
    const accepted = await acceptInvite(league, invite.token);
    if (accepted.response.status !== 200) {
      throw new Error(`enroll ${name}: ${accepted.response.status}`);
    }
    players[name] = accepted;
  }
  return { league, token, admin, players };
}

// A new session for `playerId`, and the actor a handler would pass the service layer
// for a request that came with it.
export async function sessionActor(
  league: TestLeague,
  playerId: number,
): Promise<{ id: number; sessionHash: Uint8Array }> {
  const session = await newSession();
  await runInDurableObject(league.stub, (_instance, state) =>
    insertSession(state.storage.sql, session, playerId, league.clock.now),
  );
  return { id: playerId, sessionHash: session.hash };
}

// What the DO gives a handler, for calling the service layer directly.
export function leagueContext(instance: League, state: DurableObjectState): LeagueContext {
  return {
    storage: state.storage,
    sql: state.storage.sql,
    config: instance.config,
    schemaVersion: LATEST_VERSION,
    now: () => instance.now(),
  };
}

// SQLite BLOBs come back as ArrayBuffers.
export function blob(value: SqlStorageValue | undefined): Uint8Array {
  if (!(value instanceof ArrayBuffer)) throw new Error(`not a BLOB: ${String(value)}`);
  return new Uint8Array(value);
}
