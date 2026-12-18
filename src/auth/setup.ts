// First-admin setup (SPEC.md §3.4): whoever holds SETUP_TOKEN registers the league's first
// admin passkey. Recovery by rotating the token is S5; import during setup is S15.
import { getMeta, setMeta } from "../db/meta";
import type { LeagueContext } from "../http/context";
import { limitedFor, recordFailure, SETUP_LIMIT } from "./rate-limit";
import { insertSession, newSession } from "./session";
import {
  CHALLENGE_TTL_MS,
  creationOptions,
  decodeClientData,
  equalBytes,
  fromBase64url,
  type RegistrationJSON,
  randomBytes,
  sha256,
  toBase64url,
  verifyRegistration,
  WebAuthnError,
} from "./webauthn";

// Guessing is stopped by the token's size, not by the failure count, which anyone can
// fill (SPEC.md §3.4). The variety rule catches repeated words; no rule can tell a
// random token from "1234567890…", so the docs say to generate one.
export const MIN_SETUP_TOKEN_LENGTH = 32;
export const MIN_SETUP_TOKEN_DISTINCT = 8;

export function strongEnough(token: string): boolean {
  const characters = [...token];
  return (
    characters.length >= MIN_SETUP_TOKEN_LENGTH &&
    new Set(characters).size >= MIN_SETUP_TOKEN_DISTINCT
  );
}

// closed: setup has run. unconfigured: SETUP_TOKEN is unset or too weak.
export type SetupState = "open" | "closed" | "unconfigured";

export function setupState(league: LeagueContext): SetupState {
  if (getMeta(league.sql, "setup_token_hash") !== null) return "closed";
  const token = league.config.setupToken;
  return token !== null && strongEnough(token) ? "open" : "unconfigured";
}

export type TokenCheck =
  | { result: "ok"; tokenHash: Uint8Array }
  | { result: "wrong" }
  | { result: "limited"; retryAfterMs: number };

// Compares SHA-256 digests in constant time. The correct token is always accepted: the
// failure count is global, so an attacker could otherwise keep the owner locked out of
// setup and, from S5, recovery. Wrong tokens are counted, and past the limit get 429
// instead of 403. That is a signal to clients, not a brute-force defence: the token's
// strength is (strongEnough).
export async function checkSetupToken(
  league: LeagueContext,
  submitted: string,
): Promise<TokenCheck> {
  const [submittedHash, tokenHash] = await Promise.all([
    sha256(submitted),
    sha256(league.config.setupToken ?? ""),
  ]);
  if (equalBytes(submittedHash, tokenHash)) return { result: "ok", tokenHash };
  // Synchronous from here, so no other request runs between the check and the count.
  const now = league.now();
  const retryAfterMs = limitedFor(league.sql, SETUP_LIMIT, now);
  if (retryAfterMs !== null) return { result: "limited", retryAfterMs };
  recordFailure(league.sql, SETUP_LIMIT, now);
  return { result: "wrong" };
}

// 1-24 characters after trimming, no control characters (SPEC.md §3.13).
export function parseDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  const length = [...name].length;
  return length >= 1 && length <= 24 && !/\p{Cc}/u.test(name) ? name : null;
}

// Stored with the challenge, so registration needs nothing from the client but the
// credential.
interface SetupContext {
  origin: string;
  displayName: string;
  userId: string;
  tokenHash: string;
}

// Creation options for the admin's passkey, after the token check. `origin` is the
// league's origin as this request sees it.
export function startSetup(
  league: LeagueContext,
  origin: string,
  displayName: string,
  tokenHash: Uint8Array,
) {
  const now = league.now();
  const challenge = randomBytes(32);
  const userId = randomBytes(16);
  const context: SetupContext = {
    origin,
    displayName,
    userId: toBase64url(userId),
    tokenHash: toBase64url(tokenHash),
  };
  league.sql.exec("DELETE FROM challenges WHERE expires_at <= ?", now);
  league.sql.exec(
    "INSERT INTO challenges (challenge, purpose, context, expires_at) VALUES (?, 'setup', ?, ?)",
    challenge,
    JSON.stringify(context),
    now + CHALLENGE_TTL_MS,
  );
  return creationOptions({ challenge, rpId: new URL(origin).hostname, userId, displayName });
}

// Verifies the admin's passkey and creates the league. Returns the new session's token,
// or null if another setup finished first. Throws WebAuthnError when a check fails.
export async function finishSetup(
  league: LeagueContext,
  origin: string,
  credential: RegistrationJSON,
): Promise<string | null> {
  const { sql } = league;
  const clientData = decodeClientData(credential.response.clientDataJSON);
  // Deleted on first use, so a challenge never gets a second try, even after a failure.
  const challenge = sql
    .exec<{ context: string; expires_at: number }>(
      "DELETE FROM challenges WHERE challenge = ? AND purpose = 'setup' RETURNING context, expires_at",
      clientData.challenge,
    )
    .toArray()[0];
  if (!challenge) throw new WebAuthnError("unknown challenge");
  if (challenge.expires_at <= league.now()) throw new WebAuthnError("challenge expired");
  const context = JSON.parse(challenge.context) as SetupContext;
  // Started on one host, finished on another: the origin the challenge was issued for.
  if (context.origin !== origin) throw new WebAuthnError("unexpected origin");
  const tokenHash = fromBase64url(context.tokenHash) ?? new Uint8Array();
  const currentHash = await sha256(league.config.setupToken ?? "");
  if (!equalBytes(tokenHash, currentHash)) {
    throw new WebAuthnError("setup token changed");
  }

  const registered = await verifyRegistration(credential, clientData, {
    origin: context.origin,
    rpId: new URL(context.origin).hostname,
  });
  const session = await newSession();

  // No await from here: the check and the writes run as one, and commit together.
  return league.storage.transactionSync(() => {
    if (setupState(league) !== "open") return null;
    const now = league.now();
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO players (display_name, webauthn_user_id, is_admin, created_at)
         VALUES (?, ?, 1, ?) RETURNING id`,
        context.displayName,
        fromBase64url(context.userId),
        now,
      )
      .one();
    sql.exec(
      `INSERT INTO passkeys (player_id, credential_id, public_key_jwk, alg, sign_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      registered.id,
      JSON.stringify(registered.publicKeyJwk),
      registered.alg,
      registered.signCount,
      now,
    );
    sql.exec(
      "INSERT INTO seasons (name, started_at, started_by) VALUES ('Season 1', ?, ?)",
      now,
      id,
    );
    // The defaults (SPEC.md §3.6): target 7, win by 2, sinks are a tally only.
    sql.exec(
      `INSERT INTO rules (target, win_by, sink_rule, sink_points, created_by, created_at)
       VALUES (7, 2, 'tally', NULL, ?, ?)`,
      id,
      now,
    );
    setMeta(sql, "setup_token_hash", tokenHash);
    if (league.config.publicOrigin === null) setMeta(sql, "origin", context.origin);
    insertSession(sql, session, id, now);
    return session.token;
  });
}
