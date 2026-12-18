// Sessions (SPEC.md §3.4): a random 32-byte token in a __Host- cookie, stored only as
// its SHA-256. Sliding expiry and sign-out arrive in S3.
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { fromBase64url, randomBytes, sha256, toBase64url } from "./webauthn";

export const SESSION_TTL_MS = 90 * 86_400_000;
// Sent as __Host-bd_session: Secure, Path=/ and no Domain, so no subdomain can set it.
const COOKIE = "bd_session";

export interface SessionPlayer {
  id: number;
  displayName: string;
  isAdmin: boolean;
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
export function insertSession(
  sql: SqlStorage,
  session: NewSession,
  playerId: number,
  now: number,
): void {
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

// Stores a new session for the player and returns its token.
export async function createSession(
  sql: SqlStorage,
  playerId: number,
  now: number,
): Promise<string> {
  const session = await newSession();
  insertSession(sql, session, playerId, now);
  return session.token;
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, COOKIE, token, {
    prefix: "host",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

// The signed-in player, or null for no cookie, an unknown or expired session, or a
// removed player.
export async function findSession(
  c: Context,
  sql: SqlStorage,
  now: number,
): Promise<SessionPlayer | null> {
  const value = getCookie(c, COOKIE, "host");
  const token = value === undefined ? null : fromBase64url(value);
  if (token?.length !== 32) return null;
  const row = sql
    .exec<{ id: number; display_name: string; is_admin: number }>(
      `SELECT players.id, players.display_name, players.is_admin
       FROM sessions JOIN players ON players.id = sessions.player_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND players.status = 'active'`,
      await sha256(token),
      now,
    )
    .toArray()[0];
  return row ? { id: row.id, displayName: row.display_name, isAdmin: row.is_admin === 1 } : null;
}
