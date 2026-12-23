// Managing players (SPEC.md §2 "Admin"): promote, demote and remove, optionally
// anonymizing, then or later. Each action checks its actor and its target, makes its
// change and writes its audit row in one transaction. The last admin can't be demoted or
// removed (§3.13 #19), so the league always has someone who can manage it.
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

// A removed player who still has their name: the box at removal is easy to miss, and a
// player who has left may ask later for their name to go (SPEC.md §4 "Privacy"). An
// active player is anonymized by removing them.
function namedRemovedTarget(sql: SqlStorage, playerId: number): AdminResult<{ row: TargetRow }> {
  const row = sql
    .exec<TargetRow & { status: string; anonymized: number }>(
      `SELECT id, display_name, display_name_key, is_admin, status, anonymized FROM players
       WHERE id = ?`,
      playerId,
    )
    .toArray()[0];
  if (!row) return NO_PLAYER;
  if (row.status !== "removed") {
    return {
      ok: false,
      status: 409,
      error: "Only a removed player can be anonymized: remove them first.",
    };
  }
  if (row.anonymized === 1) {
    return { ok: false, status: 409, error: "That player is already anonymized." };
  }
  return { ok: true, row };
}

// For the confirmation page: the removed player about to be anonymized.
export function anonymizationTarget(
  league: LeagueContext,
  actor: Actor,
  playerId: number,
): AdminResult<{ id: number; displayName: string }> {
  const { sql } = league;
  if (!isAdmin(sql, actor, league.now())) return ADMINS_ONLY;
  const target = namedRemovedTarget(sql, playerId);
  if (!target.ok) return target;
  return { ok: true, id: target.row.id, displayName: target.row.display_name };
}

// Anonymizes a player removed without it. Their access already ended with the removal,
// links for and by them included, so this changes names only.
export function anonymizeRemoved(
  league: LeagueContext,
  actor: Actor,
  playerId: number,
): AdminResult {
  return league.storage.transactionSync((): AdminResult => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const target = namedRemovedTarget(sql, playerId);
    if (!target.ok) return target;
    anonymizePlayer(sql, target.row, now);
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "player.anonymize",
      target: `player:${playerId}`,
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

// What a void reason the player wrote becomes when they are anonymized. A voided game must
// keep a reason (migration 8's CHECK), and migration 12's games_closed_update allows this
// text alone, written out there as well, since a migration never calls code that may change.
export const ANONYMIZED_VOID_REASON = "Removed when its author was anonymized.";

function anonymizePlayer(sql: SqlStorage, target: TargetRow, now: number): void {
  const name = anonymousName(sql, target.id, now);
  sql.exec(
    "UPDATE players SET display_name = ?, display_name_key = ?, anonymized = 1 WHERE id = ?",
    name,
    displayNameKey(name),
    target.id,
  );
  // The reasons they wrote are their own words, so they go too (S9's note, decided with the
  // user). Their dispute reasons: only an open, withdrawn or expired game has one, since an
  // edit clears it and only a pending game is confirmed. Their void reasons: the
  // placeholder, which games_closed_update allows now that they are anonymized (above). A
  // name inside someone else's reason can't be found reliably, so it stays (SPEC.md §4).
  // Each runs once per player, so neither needs an index on who wrote it.
  sql.exec(
    "UPDATE games SET dispute_reason = NULL WHERE dispute_by = ? AND dispute_reason IS NOT NULL",
    target.id,
  );
  sql.exec(
    `UPDATE games SET void_reason = ?1
     WHERE voided_by = ?2 AND status = 'voided' AND void_reason IS NOT ?1`,
    ANONYMIZED_VOID_REASON,
    target.id,
  );
  // The new-player invites that carried the old name: the one the player joined with, and
  // any earlier ones that were revoked or expired. Matched by key, computed here as for
  // nameTaken. This relies on the name staying taken from the moment the player joined,
  // removal included: keyInUse ignores status, and the players table's unique name
  // columns enforce it. So no invite for someone else can carry the name, and none can
  // be open. Anything that frees a removed player's name must also stop renaming
  // invites created after the removal, or anonymizing later would rename them.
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
