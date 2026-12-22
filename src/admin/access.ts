// What every admin action shares (SPEC.md §3.4 "Authorization"): its result type, and
// the admin check the service layer repeats inside the transaction that writes.

// What an admin action returns: its result, or why it was refused, with the HTTP status.
export type AdminResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; status: 400 | 403 | 404 | 409 | 429; error: string };

export type Refusal = Extract<AdminResult, { ok: false }>;

export const ADMINS_ONLY = { ok: false, status: 403, error: "admins only" } as const;
export const NO_PLAYER = { ok: false, status: 404, error: "There is no such player." } as const;

// Who an action comes from: the signed-in player, and the session their request carried.
// A SessionPlayer (src/auth/session.ts) is one.
export interface Actor {
  id: number;
  sessionHash: Uint8Array;
}

// An active admin acting through a live session. Checked by the service as well as by
// the route guard: the guard read the session before this request's awaits, and since
// then a demotion or removal may have landed, or a recovery or re-enrollment may have
// revoked the session while the request body was still arriving.
export function isAdmin(sql: SqlStorage, actor: Actor, now: number): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM sessions JOIN players ON players.id = sessions.player_id
         WHERE sessions.token_hash = ? AND sessions.expires_at > ?
           AND players.id = ? AND players.is_admin = 1 AND players.status = 'active'`,
        actor.sessionHash,
        now,
        actor.id,
      )
      .toArray().length > 0
  );
}

export function activeAdminCount(sql: SqlStorage): number {
  return sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM players WHERE is_admin = 1 AND status = 'active'",
    )
    .one().count;
}

// An open invite is unused, unrevoked and unexpired; the clause binds `now` as ?1.
const OPEN = "used_at IS NULL AND revoked_at IS NULL AND expires_at > ?1";

// Open links that could give back access a player just lost: re-enroll links for them.
// Run when their credentials are revoked (recovery, re-enroll) or they are removed.
export function revokeLinksFor(sql: SqlStorage, playerId: number, now: number): void {
  sql.exec(
    `UPDATE invites SET revoked_at = ?1 WHERE kind = 'reenroll' AND player_id = ?2 AND ${OPEN}`,
    now,
    playerId,
  );
}

// Open links a player created as admin. Run when they stop being one (demotion,
// removal), and when their credentials are revoked (recovery, re-enroll): whoever had the
// lost device or session could have made them.
export function revokeLinksBy(sql: SqlStorage, playerId: number, now: number): void {
  sql.exec(`UPDATE invites SET revoked_at = ?1 WHERE created_by = ?2 AND ${OPEN}`, now, playerId);
}
