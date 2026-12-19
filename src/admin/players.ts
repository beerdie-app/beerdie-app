// Managing players (SPEC.md §2 "Admin"): promote, demote and remove, optionally
// anonymizing. Each action checks its actor and its target, makes its change and writes
// its audit row in one transaction. The last admin can't be demoted or removed (§3.13
// #19), so the league always has someone who can manage it.
import { nameTaken } from "../auth/invites";
import type { LeagueContext } from "../http/context";
import { displayNameKey } from "../players";
import {
  type Actor,
  ADMINS_ONLY,
  type AdminResult,
  activeAdminCount,
  isAdmin,
  NO_PLAYER,
  revokeLinksBy,
  revokeLinksFor,
} from "./access";
import { recordAudit } from "./audit";

interface TargetRow extends Record<string, SqlStorageValue> {
  id: number;
  display_name: string;
  display_name_key: string | null;
  is_admin: number;
}

function activeTarget(sql: SqlStorage, playerId: number): TargetRow | undefined {
  return sql
    .exec<TargetRow>(
      `SELECT id, display_name, display_name_key, is_admin FROM players
       WHERE id = ? AND status = 'active'`,
      playerId,
    )
    .toArray()[0];
}

export function promote(league: LeagueContext, actor: Actor, playerId: number): AdminResult {
  return league.storage.transactionSync((): AdminResult => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const target = activeTarget(sql, playerId);
    if (!target) return NO_PLAYER;
    if (target.is_admin === 1) {
      return { ok: false, status: 409, error: "That player is already an admin." };
    }
    sql.exec("UPDATE players SET is_admin = 1 WHERE id = ?", playerId);
    // A re-enroll link issued for a member would now take over an admin's account.
    revokeLinksFor(sql, playerId, now);
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "player.promote",
      target: `player:${playerId}`,
    });
    return { ok: true };
  });
}

// Also revokes the open links the admin created: a re-enroll link kept past a demotion
// would take over another player's account, a new-player one make a new account.
export function demote(league: LeagueContext, actor: Actor, playerId: number): AdminResult {
  return league.storage.transactionSync((): AdminResult => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const target = activeTarget(sql, playerId);
    if (!target) return NO_PLAYER;
    if (target.is_admin !== 1) {
      return { ok: false, status: 409, error: "That player is not an admin." };
    }
    if (activeAdminCount(sql) <= 1) {
      return { ok: false, status: 409, error: "The last admin cannot be demoted." };
    }
    sql.exec("UPDATE players SET is_admin = 0 WHERE id = ?", playerId);
    revokeLinksBy(sql, playerId, now);
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "player.demote",
      target: `player:${playerId}`,
    });
    return { ok: true };
  });
}

// For the confirmation page: the active player about to be removed.
export function removalTarget(
  league: LeagueContext,
  actor: Actor,
  playerId: number,
): AdminResult<{ id: number; displayName: string }> {
  const { sql } = league;
  if (!isAdmin(sql, actor, league.now())) return ADMINS_ONLY;
  const target = activeTarget(sql, playerId);
  if (!target) return NO_PLAYER;
  return { ok: true, id: target.id, displayName: target.display_name };
}

// Removes a player: they can't sign in, and they hold no role. Their sessions, the open
// links for and by them, and any recovery started for them end at once. Their results
// stay, so everyone else's standings do too. Anonymizing renames them "Former player N"
// everywhere their name was stored.
export function removePlayer(
  league: LeagueContext,
  actor: Actor,
  playerId: number,
  anonymize: boolean,
): AdminResult {
  return league.storage.transactionSync((): AdminResult => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const target = activeTarget(sql, playerId);
    if (!target) return NO_PLAYER;
    if (target.is_admin === 1 && activeAdminCount(sql) <= 1) {
      return { ok: false, status: 409, error: "The last admin cannot be removed." };
    }
    sql.exec(
      "UPDATE players SET status = 'removed', removed_at = ?, is_admin = 0 WHERE id = ?",
      now,
      playerId,
    );
    sql.exec("DELETE FROM sessions WHERE player_id = ?", playerId);
    revokeLinksFor(sql, playerId, now);
    revokeLinksBy(sql, playerId, now);
    // A recovery for them could never finish, and its challenge holds their name.
    sql.exec(
      "DELETE FROM challenges WHERE purpose = 'setup' AND json_extract(context, '$.playerId') = ?",
      playerId,
    );
    if (anonymize) anonymizePlayer(sql, target, now);
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "player.remove",
      target: `player:${playerId}`,
      detail: { anonymized: anonymize },
    });
    return { ok: true };
  });
}

// "Former player N", N the player's id. Such names are reserved (src/players.ts), but a
// player or open invite may have taken one before they were: then the first free suffix,
// as in "Former player 3 (2)" (SPEC.md §3.13 #18).
function anonymousName(sql: SqlStorage, playerId: number, now: number): string {
  const base = `Former player ${playerId}`;
  for (let suffix = 1; ; suffix++) {
    const name = suffix === 1 ? base : `${base} (${suffix})`;
    if (!nameTaken(sql, displayNameKey(name), now, playerId)) return name;
  }
}

function anonymizePlayer(sql: SqlStorage, target: TargetRow, now: number): void {
  const name = anonymousName(sql, target.id, now);
  sql.exec(
    "UPDATE players SET display_name = ?, display_name_key = ?, anonymized = 1 WHERE id = ?",
    name,
    displayNameKey(name),
    target.id,
  );
  // The new-player invites that carried the old name: the one the player joined with, and
  // any earlier ones that were revoked or expired. None can be open, since the player's
  // name was taken while they existed. Matched by key, computed here as for nameTaken.
  const oldKey = target.display_name_key ?? displayNameKey(target.display_name);
  const invites = sql
    .exec<{ id: number; display_name: string }>(
      "SELECT id, display_name FROM invites WHERE kind = 'new'",
    )
    .toArray();
  for (const invite of invites) {
    if (displayNameKey(invite.display_name) === oldKey) {
      sql.exec("UPDATE invites SET display_name = ? WHERE id = ?", name, invite.id);
    }
  }
}
