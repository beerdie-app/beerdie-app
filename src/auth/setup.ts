// First-admin setup and recovery (SPEC.md §3.4): whoever holds SETUP_TOKEN registers the
// league's first admin passkey. Once that has run, rotating the token reopens setup once,
// to register a new passkey for an active player and make them admin. Import during setup
// is S15.
import { revokeLinksBy, revokeLinksFor } from "../admin/access";
import { recordAudit } from "../admin/audit";
import { getMeta, setMeta } from "../db/meta";
import type { LeagueContext } from "../http/context";
import {
  type ActivePlayer,
  activePlayerById,
  createPlayer,
  insertPasskey,
  revokeCredentials,
} from "../players";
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

// open: setup hasn't run. recovery: it has, and SETUP_TOKEN is one it never used.
// closed: it has, and the token is unset or one that setup or a recovery used: each opens
// setup once, so going back to an old token (a dropped one-off override, say) never
// reopens it. unconfigured: the token is too weak to open either, or unset before setup.
export type SetupState = "open" | "recovery" | "closed" | "unconfigured";

// The state, given the SHA-256 of the current SETUP_TOKEN (null when it is unset).
// Synchronous, so a transaction can check it again with a hash computed before it.
export function setupStateFor(league: LeagueContext, tokenHash: Uint8Array | null): SetupState {
  const token = league.config.setupToken;
  const { sql } = league;
  if (getMeta(sql, "setup_token_hash") === null) {
    return token !== null && strongEnough(token) ? "open" : "unconfigured";
  }
  if (token === null || tokenHash === null) return "closed";
  const used = sql.exec("SELECT 1 FROM setup_tokens WHERE token_hash = ?", tokenHash).toArray();
  if (used.length > 0) return "closed";
  return strongEnough(token) ? "recovery" : "unconfigured";
}

// Setup and every recovery record the token they used, which closes setup to it for good.
function useToken(sql: SqlStorage, tokenHash: Uint8Array): void {
  setMeta(sql, "setup_token_hash", tokenHash);
  sql.exec("INSERT OR IGNORE INTO setup_tokens (token_hash) VALUES (?)", tokenHash);
}

export async function setupState(league: LeagueContext): Promise<SetupState> {
  const token = league.config.setupToken;
  return setupStateFor(league, token === null ? null : await sha256(token));
}

export type TokenCheck =
  | { result: "ok"; tokenHash: Uint8Array }
  | { result: "wrong" }
  | { result: "limited"; retryAfterMs: number };

// Compares SHA-256 digests in constant time. The correct token is always accepted: the
// failure count is global, so an attacker could otherwise keep the owner locked out of
// setup and recovery. Wrong tokens are counted, and past the limit get 429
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

// Stored with the challenge, so registration needs nothing from the client but the
// credential. A recovery names the player it is for.
interface SetupContext {
  origin: string;
  displayName: string;
  userId: string;
  tokenHash: string;
  playerId?: number;
}

function issueChallenge(league: LeagueContext, context: SetupContext, userId: Uint8Array) {
  const now = league.now();
  const challenge = randomBytes(32);
  league.sql.exec("DELETE FROM challenges WHERE expires_at <= ?", now);
  league.sql.exec(
    "INSERT INTO challenges (challenge, purpose, context, expires_at) VALUES (?, 'setup', ?, ?)",
    challenge,
    JSON.stringify(context),
    now + CHALLENGE_TTL_MS,
  );
  return creationOptions({
    challenge,
    rpId: new URL(context.origin).hostname,
    userId,
    displayName: context.displayName,
  });
}

// Creation options for the admin's passkey, after the token check. `origin` is the
// league's origin as this request sees it.
export function startSetup(
  league: LeagueContext,
  origin: string,
  displayName: string,
  tokenHash: Uint8Array,
) {
  const userId = randomBytes(16);
  return issueChallenge(
    league,
    { origin, displayName, userId: toBase64url(userId), tokenHash: toBase64url(tokenHash) },
    userId,
  );
}

// Creation options for a recovered admin's new passkey, after the token check. The
// player keeps their user handle, so their device replaces any passkey it still holds.
export function startRecovery(
  league: LeagueContext,
  origin: string,
  player: ActivePlayer,
  tokenHash: Uint8Array,
) {
  return issueChallenge(
    league,
    {
      origin,
      displayName: player.displayName,
      userId: toBase64url(player.webauthnUserId),
      tokenHash: toBase64url(tokenHash),
      playerId: player.id,
    },
    player.webauthnUserId,
  );
}

// Verifies the admin's passkey, then creates the league or, for a recovery, replaces the
// player's passkeys and sessions with the new passkey and makes them admin. Returns the new
// session's token, or null if another setup or recovery finished first, or the player was
// removed since. Throws WebAuthnError when a check fails.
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
  const currentToken = league.config.setupToken;
  const currentHash = await sha256(currentToken ?? "");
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
    const state = setupStateFor(league, currentToken === null ? null : currentHash);
    const now = league.now();
    if (context.playerId !== undefined) {
      if (state !== "recovery") return null;
      const player = activePlayerById(sql, context.playerId);
      if (!player) return null;
      // Whoever had the lost device or session may have made links with it: a re-enroll
      // link for this player would undo the recovery.
      revokeCredentials(sql, player.id);
      revokeLinksFor(sql, player.id, now);
      revokeLinksBy(sql, player.id, now);
      insertPasskey(sql, player.id, registered, now);
      sql.exec("UPDATE players SET is_admin = 1 WHERE id = ?", player.id);
      // Closes setup again until the next rotation.
      useToken(sql, tokenHash);
      recordAudit(sql, {
        at: now,
        actorId: null,
        action: "admin.recover",
        target: `player:${player.id}`,
      });
      insertSession(sql, session, player.id, now);
      return session.token;
    }
    if (state !== "open") return null;
    const id = createPlayer(sql, {
      displayName: context.displayName,
      webauthnUserId: fromBase64url(context.userId) ?? new Uint8Array(),
      isAdmin: true,
      passkey: registered,
      now,
    });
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
    useToken(sql, tokenHash);
    if (league.config.publicOrigin === null) setMeta(sql, "origin", context.origin);
    insertSession(sql, session, id, now);
    return session.token;
  });
}
