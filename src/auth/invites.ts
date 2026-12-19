// Invites (SPEC.md §3.4): an admin creates a single-use link for a new player, and the
// invitee enrolls a passkey with it. The token travels in the link's fragment, which no
// browser sends to a server, and only its SHA-256 is stored. Re-enroll invites are S5.
import type { LeagueContext } from "../http/context";
import {
  createPlayer,
  DISPLAY_NAME_ERROR,
  displayNameKey,
  keyInUse,
  parseDisplayName,
} from "../players";
import { INVITE_LIMIT, limitedFor, recordFailure } from "./rate-limit";
import { insertSession, newSession } from "./session";
import {
  CHALLENGE_TTL_MS,
  creationOptions,
  decodeClientData,
  fromBase64url,
  type RegistrationJSON,
  randomBytes,
  sha256,
  toBase64url,
  verifyRegistration,
  WebAuthnError,
} from "./webauthn";

export const INVITE_TTL_MS = 7 * 86_400_000;

// What an admin action returns: its result, or why it was refused, with the HTTP status.
export type AdminResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; status: 400 | 403 | 404 | 409; error: string };

const ADMINS_ONLY = { ok: false, status: 403, error: "admins only" } as const;

// Checked here as well as by the route guard, inside the transaction that writes: the
// guard read the session before this request's awaits, and a demotion (S5) may have
// landed since.
function isAdmin(sql: SqlStorage, playerId: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM players WHERE id = ? AND is_admin = 1 AND status = 'active'", playerId)
      .toArray().length > 0
  );
}

// An open invite is unused, unrevoked and unexpired. Only an open invite can be redeemed
// or revoked, and only an open one reserves its name. Binds one parameter: now.
const OPEN = "used_at IS NULL AND revoked_at IS NULL AND expires_at > ?";

interface OpenInviteRow extends Record<string, SqlStorageValue> {
  id: number;
  display_name: string;
}

// Every redemption runs this, valid token or not: the token_hash index keeps it to one
// row (test/migrations.test.ts).
function openInvite(sql: SqlStorage, tokenHash: Uint8Array, now: number) {
  return sql
    .exec<OpenInviteRow>(
      `SELECT id, display_name FROM invites WHERE token_hash = ? AND kind = 'new' AND ${OPEN}`,
      tokenHash,
      now,
    )
    .toArray()[0];
}

// A player's name, or an open invite's. Open invites are few, so their keys are computed
// here rather than stored.
function nameTaken(sql: SqlStorage, key: string, now: number): boolean {
  if (keyInUse(sql, key)) return true;
  return sql
    .exec<{ display_name: string }>(
      `SELECT display_name FROM invites WHERE kind = 'new' AND ${OPEN}`,
      now,
    )
    .toArray()
    .some(({ display_name }) => displayNameKey(display_name) === key);
}

export interface CreatedInvite {
  // Shown to the admin once, in the link; never stored.
  token: string;
  displayName: string;
  expiresAt: number;
}

// A new-player invite, created by `actorId`, for the name the admin entered.
export async function createInvite(
  league: LeagueContext,
  actorId: number,
  displayName: unknown,
): Promise<AdminResult<CreatedInvite>> {
  const token = randomBytes(32);
  const tokenHash = await sha256(token);
  // No await from here: the checks and the insert run as one, and commit together.
  return league.storage.transactionSync((): AdminResult<CreatedInvite> => {
    const { sql } = league;
    if (!isAdmin(sql, actorId)) return ADMINS_ONLY;
    const name = parseDisplayName(displayName);
    if (name === null) return { ok: false, status: 400, error: DISPLAY_NAME_ERROR };
    const now = league.now();
    if (nameTaken(sql, displayNameKey(name), now)) {
      return { ok: false, status: 409, error: "That display name is already in use." };
    }
    const expiresAt = now + INVITE_TTL_MS;
    sql.exec(
      `INSERT INTO invites (token_hash, kind, display_name, created_by, created_at, expires_at)
       VALUES (?, 'new', ?, ?, ?, ?)`,
      tokenHash,
      name,
      actorId,
      now,
      expiresAt,
    );
    return { ok: true, token: toBase64url(token), displayName: name, expiresAt };
  });
}

export interface OpenInvite {
  id: number;
  displayName: string;
  expiresAt: number;
}

// For the admin page: the invites that can still be used, oldest first.
export function listOpenInvites(
  league: LeagueContext,
  actorId: number,
): AdminResult<{ invites: OpenInvite[] }> {
  const { sql } = league;
  if (!isAdmin(sql, actorId)) return ADMINS_ONLY;
  const invites = sql
    .exec<{ id: number; display_name: string; expires_at: number }>(
      `SELECT id, display_name, expires_at FROM invites WHERE kind = 'new' AND ${OPEN} ORDER BY id`,
      league.now(),
    )
    .toArray()
    .map((row) => ({ id: row.id, displayName: row.display_name, expiresAt: row.expires_at }));
  return { ok: true, invites };
}

export function revokeInvite(league: LeagueContext, actorId: number, inviteId: number) {
  return league.storage.transactionSync((): AdminResult => {
    const { sql } = league;
    if (!isAdmin(sql, actorId)) return ADMINS_ONLY;
    const now = league.now();
    const revoked = sql
      .exec(
        `UPDATE invites SET revoked_at = ? WHERE id = ? AND ${OPEN} RETURNING id`,
        now,
        inviteId,
        now,
      )
      .toArray();
    if (revoked.length > 0) return { ok: true };
    const exists = sql.exec("SELECT 1 FROM invites WHERE id = ?", inviteId).toArray().length > 0;
    return exists
      ? { ok: false, status: 409, error: "That invite was already used, revoked or had expired." }
      : { ok: false, status: 404, error: "There is no such invite." };
  });
}

export type InviteCheck =
  | { result: "ok"; tokenHash: Uint8Array; displayName: string }
  | { result: "invalid" }
  | { result: "limited"; retryAfterMs: number };

// A valid invite is always accepted: the failure count is global, so an attacker could
// otherwise stop new players joining. Every other token (unknown, malformed, used,
// revoked, expired) is counted, and past the limit gets 429 instead of 403. That is a
// signal to clients, not a defence: the token's 256 bits stop guessing.
export async function checkInviteToken(league: LeagueContext, token: string): Promise<InviteCheck> {
  const bytes = fromBase64url(token);
  const tokenHash = bytes?.length === 32 ? await sha256(bytes) : null;
  // Synchronous from here, so no other request runs between the check and the count.
  const now = league.now();
  const invite = tokenHash && openInvite(league.sql, tokenHash, now);
  if (tokenHash && invite) return { result: "ok", tokenHash, displayName: invite.display_name };
  const retryAfterMs = limitedFor(league.sql, INVITE_LIMIT, now);
  if (retryAfterMs !== null) return { result: "limited", retryAfterMs };
  recordFailure(league.sql, INVITE_LIMIT, now);
  return { result: "invalid" };
}

// Stored with the challenge. The invite is found again by its hash when the passkey
// arrives, since it may have been used, revoked or expired in the meantime.
interface InviteContext {
  inviteHash: string;
  userId: string;
}

// Creation options for the invitee's passkey, after the token check. `origin` is the
// league's: invites exist only after setup, which pins it.
export function startInvite(
  league: LeagueContext,
  origin: string,
  tokenHash: Uint8Array,
  displayName: string,
) {
  const now = league.now();
  const challenge = randomBytes(32);
  const userId = randomBytes(16);
  const context: InviteContext = {
    inviteHash: toBase64url(tokenHash),
    userId: toBase64url(userId),
  };
  league.sql.exec("DELETE FROM challenges WHERE expires_at <= ?", now);
  league.sql.exec(
    "INSERT INTO challenges (challenge, purpose, context, expires_at) VALUES (?, 'invite', ?, ?)",
    challenge,
    JSON.stringify(context),
    now + CHALLENGE_TTL_MS,
  );
  return creationOptions({ challenge, rpId: new URL(origin).hostname, userId, displayName });
}

// Verifies the invitee's passkey, creates the player and uses up the invite. Returns the
// new session's token, or null if the invite was used, revoked or expired since its
// options were issued. Throws WebAuthnError when a check fails; the invite stays usable.
export async function finishInvite(
  league: LeagueContext,
  origin: string,
  credential: RegistrationJSON,
): Promise<string | null> {
  const { sql } = league;
  const clientData = decodeClientData(credential.response.clientDataJSON);
  // Deleted on first use, so a challenge never gets a second try, even after a failure.
  const challenge = sql
    .exec<{ context: string; expires_at: number }>(
      "DELETE FROM challenges WHERE challenge = ? AND purpose = 'invite' RETURNING context, expires_at",
      clientData.challenge,
    )
    .toArray()[0];
  if (!challenge) throw new WebAuthnError("unknown challenge");
  if (challenge.expires_at <= league.now()) throw new WebAuthnError("challenge expired");
  const context = JSON.parse(challenge.context) as InviteContext;

  const registered = await verifyRegistration(credential, clientData, {
    origin,
    rpId: new URL(origin).hostname,
  });
  const session = await newSession();

  // No await from here: the invite is checked again and used up with the writes, so two
  // ceremonies from one link can't both finish.
  return league.storage.transactionSync(() => {
    const now = league.now();
    const invite = openInvite(sql, fromBase64url(context.inviteHash) ?? new Uint8Array(), now);
    if (!invite) return null;
    const id = createPlayer(sql, {
      displayName: invite.display_name,
      webauthnUserId: fromBase64url(context.userId) ?? new Uint8Array(),
      isAdmin: false,
      passkey: registered,
      now,
    });
    sql.exec("UPDATE invites SET used_at = ? WHERE id = ?", now, invite.id);
    insertSession(sql, session, id, now);
    return session.token;
  });
}
