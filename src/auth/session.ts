// Sessions (SPEC.md §3.4): a random 32-byte token in a __Host- cookie, stored only as
// its SHA-256. They last 90 days and slide; sign-out deletes the row and the cookie.
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { fromBase64url, randomBytes, sha256, toBase64url } from "./webauthn";

export const SESSION_TTL_MS = 90 * 86_400_000;
// A session is extended once this long has passed since it was last seen, so an active
// player stays signed in with at most one write a day.
export const SESSION_SLIDE_AFTER_MS = 86_400_000;
// Sent as __Host-bd_session: Secure, Path=/ and no Domain, so no subdomain can set it.
const COOKIE = "bd_session";
const COOKIE_OPTIONS = {
  prefix: "host",
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
  path: "/",
} as const;

export interface SessionPlayer {
  id: number;
  displayName: string;
  isAdmin: boolean;
  // The session the request came with, so the service layer can check it is still live
  // when it writes (src/admin/access.ts).
  sessionHash: Uint8Array;
}

export interface NewSession {
  // For the cookie only; never stored.
  token: string;
  hash: Uint8Array;
}

export async function newSession(): Promise<NewSession> {
  const token = randomBytes(32);
  return { token: toBase64url(token), hash: await sha256(token) };
}

// Synchronous, so it can run inside a transactionSync with the writes it belongs to.
// Deletes expired sessions first, so their rows and timestamps don't outlive them. The
// sessions_expires index (migration 4) keeps that to the expired rows.
export function insertSession(
  sql: SqlStorage,
  session: NewSession,
  playerId: number,
  now: number,
): void {
  sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);
  sql.exec(
    `INSERT INTO sessions (token_hash, player_id, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
    session.hash,
    playerId,
    now,
    now + SESSION_TTL_MS,
    now,
  );
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, COOKIE, token, { ...COOKIE_OPTIONS, maxAge: SESSION_TTL_MS / 1000 });
}

// The session cookie's token and the hash it is stored under, or null if the request
// has no cookie that could be one.
async function cookieToken(c: Context): Promise<{ value: string; hash: Uint8Array } | null> {
  const value = getCookie(c, COOKIE, "host");
  if (value === undefined) return null;
  const token = fromBase64url(value);
  return token?.length === 32 ? { value, hash: await sha256(token) } : null;
}

// The signed-in player, or null for no cookie, an unknown or expired session, or a
// removed player. Slides the session's expiry when it is due.
export async function findSession(
  c: Context,
  sql: SqlStorage,
  now: number,
): Promise<SessionPlayer | null> {
  const token = await cookieToken(c);
  if (!token) return null;
  const row = sql
    .exec<{ id: number; display_name: string; is_admin: number; last_seen_at: number }>(
      `SELECT players.id, players.display_name, players.is_admin, sessions.last_seen_at
       FROM sessions JOIN players ON players.id = sessions.player_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND players.status = 'active'`,
      token.hash,
      now,
    )
    .toArray()[0];
  if (!row) return null;
  if (now - row.last_seen_at > SESSION_SLIDE_AFTER_MS) {
    sql.exec(
      "UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?",
      now,
      now + SESSION_TTL_MS,
      token.hash,
    );
    // The browser drops the cookie at its own Max-Age, so it is extended to match.
    setSessionCookie(c, token.value);
  }
  return {
    id: row.id,
    displayName: row.display_name,
    isAdmin: row.is_admin === 1,
    sessionHash: token.hash,
  };
}

// The player is active and the request's session is still live. Checked by the service
// layer inside the transaction that writes, as isAdmin (src/admin/access.ts) is for
// admins: the route guard read the session before the request's awaits, and since then
// a sign-out, re-enrollment, recovery or removal may have ended it.
export function sessionLive(
  sql: SqlStorage,
  actor: { id: number; sessionHash: Uint8Array },
  now: number,
): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM sessions JOIN players ON players.id = sessions.player_id
         WHERE sessions.token_hash = ? AND sessions.expires_at > ?
           AND players.id = ? AND players.status = 'active'`,
        actor.sessionHash,
        now,
        actor.id,
      )
      .toArray().length > 0
  );
}

// Signs this browser out: deletes its session row, so the token is dead even if the
// cookie survives, and the cookie. The player's other sessions stay.
export async function endSession(c: Context, sql: SqlStorage): Promise<void> {
  const token = await cookieToken(c);
  if (token) sql.exec("DELETE FROM sessions WHERE token_hash = ?", token.hash);
  deleteCookie(c, COOKIE, COOKIE_OPTIONS);
}
