// Invites (SPEC.md §3.4): an admin creates a single-use link, and whoever opens it enrolls
// a passkey with it. A `new` invite creates a player under the name the admin gave; a
// `reenroll` one gives an existing player a new passkey (a lost device) and revokes their
// old passkeys and sessions. The token travels in the link's fragment, which no browser
// sends to a server, and only its SHA-256 is stored.
import {
  type Actor,
  ADMINS_ONLY,
  type AdminResult,
  isAdmin,
  NO_PLAYER,
  revokeLinksBy,
  revokeLinksFor,
} from "../admin/access";
import { recordAudit } from "../admin/audit";
import type { LeagueContext } from "../http/context";
import {
  type ActivePlayer,
  activePlayerById,
  createPlayer,
  DISPLAY_NAME_ERROR,
  displayNameKey,
  insertPasskey,
  keyInUse,
  parseDisplayName,
  RESERVED_NAME_ERROR,
  reservedName,
  revokeCredentials,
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

// An open invite is unused, unrevoked and unexpired. Only an open invite can be redeemed
// or revoked, and only an open one reserves its name. Binds one parameter: now.
const OPEN = "used_at IS NULL AND revoked_at IS NULL AND expires_at > ?";

interface OpenInviteRow extends Record<string, SqlStorageValue> {
  id: number;
  kind: string;
  display_name: string | null;
  player_id: number | null;
}

// Every redemption runs this, valid token or not: the token_hash index keeps it to one
// row (test/migrations.test.ts).
function openInvite(sql: SqlStorage, tokenHash: Uint8Array, now: number) {
  return sql
    .exec<OpenInviteRow>(
      `SELECT id, kind, display_name, player_id FROM invites WHERE token_hash = ? AND ${OPEN}`,
      tokenHash,
      now,
    )
    .toArray()[0];
}

// Who an open invite enrolls: a new player under the name the admin gave, or an active
// player again, under their own name and WebAuthn user handle.
export type Invitee =
  | { inviteId: number; kind: "new"; displayName: string }
  | { inviteId: number; kind: "reenroll"; player: ActivePlayer };

// The invite's invitee, or null if the invite isn't open or its player was removed.
function findInvitee(sql: SqlStorage, tokenHash: Uint8Array, now: number): Invitee | null {
  const invite = openInvite(sql, tokenHash, now);
  if (!invite) return null;
  if (invite.kind === "new" && invite.display_name !== null) {
    return { inviteId: invite.id, kind: "new", displayName: invite.display_name };
  }
  const player =
    invite.kind === "reenroll" && invite.player_id !== null
      ? activePlayerById(sql, invite.player_id)
      : null;
  return player && { inviteId: invite.id, kind: "reenroll", player };
}

function inviteeName(invitee: Invitee): string {
  return invitee.kind === "new" ? invitee.displayName : invitee.player.displayName;
}

// A player's name (another's, given `exceptPlayerId`), or an open invite's. Open invites
// are few, so their keys are computed here rather than stored.
export function nameTaken(
  sql: SqlStorage,
  key: string,
  now: number,
  exceptPlayerId?: number,
): boolean {
  if (keyInUse(sql, key, exceptPlayerId)) return true;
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

// A new-player invite, created by `actor`, for the name the admin entered.
export async function createInvite(
  league: LeagueContext,
  actor: Actor,
  displayName: unknown,
): Promise<AdminResult<CreatedInvite>> {
  const token = randomBytes(32);
  const tokenHash = await sha256(token);
  // No await from here: the checks and the insert run as one, and commit together.
  return league.storage.transactionSync((): AdminResult<CreatedInvite> => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const name = parseDisplayName(displayName);
    if (name === null) return { ok: false, status: 400, error: DISPLAY_NAME_ERROR };
    if (reservedName(name)) return { ok: false, status: 400, error: RESERVED_NAME_ERROR };
    if (nameTaken(sql, displayNameKey(name), now)) {
      return { ok: false, status: 409, error: "That display name is already in use." };
    }
    const expiresAt = now + INVITE_TTL_MS;
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO invites (token_hash, kind, display_name, created_by, created_at, expires_at)
         VALUES (?, 'new', ?, ?, ?, ?) RETURNING id`,
        tokenHash,
        name,
        actor.id,
        now,
        expiresAt,
      )
      .one();
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "invite.create",
      target: `invite:${id}`,
    });
    return { ok: true, token: toBase64url(token), displayName: name, expiresAt };
  });
}

// A re-enroll invite for an active player who lost their device. A player has at most one
// open at a time, as a name has at most one open new-player invite.
export async function createReenrollInvite(
  league: LeagueContext,
  actor: Actor,
  playerId: number,
): Promise<AdminResult<CreatedInvite>> {
  const token = randomBytes(32);
  const tokenHash = await sha256(token);
  // No await from here: the checks and the insert run as one, and commit together.
  return league.storage.transactionSync((): AdminResult<CreatedInvite> => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const player = activePlayerById(sql, playerId);
    if (!player) return NO_PLAYER;
    const open = sql
      .exec(
        `SELECT 1 FROM invites WHERE kind = 'reenroll' AND player_id = ? AND ${OPEN}`,
        playerId,
        now,
      )
      .toArray();
    if (open.length > 0) {
      return {
        ok: false,
        status: 409,
        error: "That player already has an open re-enroll link: revoke it first.",
      };
    }
    const expiresAt = now + INVITE_TTL_MS;
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO invites (token_hash, kind, player_id, created_by, created_at, expires_at)
         VALUES (?, 'reenroll', ?, ?, ?, ?) RETURNING id`,
        tokenHash,
        playerId,
        actor.id,
        now,
        expiresAt,
      )
      .one();
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "invite.create",
      target: `invite:${id}`,
    });
    return { ok: true, token: toBase64url(token), displayName: player.displayName, expiresAt };
  });
}

export interface OpenInvite {
  id: number;
  kind: "new" | "reenroll";
  displayName: string;
  expiresAt: number;
}

// For the admin page: the invites that can still be used, oldest first.
export function listOpenInvites(
  league: LeagueContext,
  actor: Actor,
): AdminResult<{ invites: OpenInvite[] }> {
  const { sql } = league;
  if (!isAdmin(sql, actor, league.now())) return ADMINS_ONLY;
  const invites = sql
    .exec<{ id: number; kind: string; name: string | null; expires_at: number }>(
      `SELECT invites.id, invites.kind, invites.expires_at,
              COALESCE(invites.display_name, players.display_name) AS name
       FROM invites LEFT JOIN players ON players.id = invites.player_id
       WHERE invites.used_at IS NULL AND invites.revoked_at IS NULL AND invites.expires_at > ?
       ORDER BY invites.id`,
      league.now(),
    )
    .toArray()
    .map(
      (row): OpenInvite => ({
        id: row.id,
        kind: row.kind === "reenroll" ? "reenroll" : "new",
        displayName: row.name ?? "",
        expiresAt: row.expires_at,
      }),
    );
  return { ok: true, invites };
}

export function revokeInvite(league: LeagueContext, actor: Actor, inviteId: number) {
  return league.storage.transactionSync((): AdminResult => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const revoked = sql
      .exec(
        `UPDATE invites SET revoked_at = ? WHERE id = ? AND ${OPEN} RETURNING id`,
        now,
        inviteId,
        now,
      )
      .toArray();
    if (revoked.length > 0) {
      recordAudit(sql, {
        at: now,
        actorId: actor.id,
        action: "invite.revoke",
        target: `invite:${inviteId}`,
      });
      return { ok: true };
    }
    const exists = sql.exec("SELECT 1 FROM invites WHERE id = ?", inviteId).toArray().length > 0;
    return exists
      ? { ok: false, status: 409, error: "That invite was already used, revoked or had expired." }
      : { ok: false, status: 404, error: "There is no such invite." };
  });
}

export type InviteCheck =
  | { result: "ok"; tokenHash: Uint8Array; invitee: Invitee }
  | { result: "invalid" }
  | { result: "limited"; retryAfterMs: number };

// A valid invite is always accepted: the failure count is global, so an attacker could
// otherwise stop new players joining. Every other token (unknown, malformed, used,
// revoked, expired, or for a removed player) is counted, and past the limit gets 429
// instead of 403. That is a signal to clients, not a defence: the token's 256 bits stop
// guessing.
export async function checkInviteToken(league: LeagueContext, token: string): Promise<InviteCheck> {
  const bytes = fromBase64url(token);
  const tokenHash = bytes?.length === 32 ? await sha256(bytes) : null;
  // Synchronous from here, so no other request runs between the check and the count.
  const now = league.now();
  const invitee = tokenHash && findInvitee(league.sql, tokenHash, now);
  if (tokenHash && invitee) return { result: "ok", tokenHash, invitee };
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
// league's: invites exist only after setup, which pins it. A re-enrolling player keeps
// their user handle, so their device replaces any passkey it still holds for them.
export function startInvite(
  league: LeagueContext,
  origin: string,
  tokenHash: Uint8Array,
  invitee: Invitee,
) {
  const now = league.now();
  const challenge = randomBytes(32);
  const userId = invitee.kind === "reenroll" ? invitee.player.webauthnUserId : randomBytes(16);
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
  return creationOptions({
    challenge,
    rpId: new URL(origin).hostname,
    userId,
    displayName: inviteeName(invitee),
  });
}

// Verifies the invitee's passkey and uses up the invite: a new player is created, or a
// re-enrolling player's old passkeys and sessions are replaced by the new passkey. Returns
// the new session's token, or null if the invite was used, revoked or expired since its
// options were issued (or its player removed). Throws WebAuthnError when a check fails;
// the invite stays usable.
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
    const invitee = findInvitee(sql, fromBase64url(context.inviteHash) ?? new Uint8Array(), now);
    if (!invitee) return null;
    sql.exec("UPDATE invites SET used_at = ? WHERE id = ?", now, invitee.inviteId);
    let playerId: number;
    if (invitee.kind === "new") {
      playerId = createPlayer(sql, {
        displayName: invitee.displayName,
        webauthnUserId: fromBase64url(context.userId) ?? new Uint8Array(),
        isAdmin: false,
        passkey: registered,
        now,
      });
    } else {
      // The passkey was created for the player's own user handle (startInvite), which
      // never changes, so it signs in as them. Whoever had the lost device may have made
      // links with it, so those go with the old passkeys.
      playerId = invitee.player.id;
      revokeCredentials(sql, playerId);
      revokeLinksFor(sql, playerId, now);
      revokeLinksBy(sql, playerId, now);
      insertPasskey(sql, playerId, registered, now);
      recordAudit(sql, {
        at: now,
        actorId: playerId,
        action: "player.reenrolled",
        target: `player:${playerId}`,
      });
    }
    insertSession(sql, session, playerId, now);
    return session.token;
  });
}
