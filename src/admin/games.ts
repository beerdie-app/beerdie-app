// Voiding a confirmed game (SPEC.md §3.5 "Voiding"): admins only, with a required reason. A
// confirmed game is never edited, only voided and recorded again. The void leaves every
// standing and stat: migration 9's games_confirmed_update clears the kept pass and
// histories in the same transaction, so nothing here does. That migration's
// games_closed_update lets the row change only this way: status to 'voided' and the
// voided_* columns set, every other column as it was.
import { countToday, usedToday } from "../auth/rate-limit";
import {
  CONFIRMED_ONLY,
  expireGames,
  type GameActionResult,
  type GameStatus,
  NO_GAME,
  NOT_PENDING,
} from "../games/service";
import { parseReason } from "../games/validate";
import type { LeagueContext } from "../http/context";
import { type Actor, ADMINS_ONLY, isAdmin } from "./access";
import { recordAudit } from "./audit";

// Games the league may void in a UTC day (found by S12's security review). Each void clears
// the kept pass and every player's history, and the next view passes over every confirmed
// game again. A game is voided once, but that bounds voids only by the league's whole
// history, not by the day: an admin session scripting voids could use up the daily quotas,
// which stops every write in the league until midnight UTC. League-wide rather than per
// admin, as season starts are, since an admin can promote others. Counted only when a void
// succeeds.
export const VOIDS_PER_DAY = 10;
export const DAILY_VOIDS = `${VOIDS_PER_DAY} games have been voided today, the most allowed in a day. Void this one after midnight UTC.`;
const VOIDS = "voids";

// Checks the actor, the game, the reason and the day's count, then voids the game, counts it
// and writes the audit row, in one transaction. A refusal writes nothing beyond the expiry
// every read of games runs.
export function voidGame(
  league: LeagueContext,
  actor: Actor,
  gameId: number,
  reason: string,
): GameActionResult {
  return league.storage.transactionSync((): GameActionResult => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    expireGames(sql, now);
    const game = sql
      .exec<{ status: GameStatus }>("SELECT status FROM games WHERE id = ?", gameId)
      .toArray()[0];
    if (!game) return { ok: false, status: 404, error: NO_GAME };
    if (game.status !== "confirmed") {
      const error = game.status === "voided" ? NOT_PENDING.voided : CONFIRMED_ONLY;
      return { ok: false, status: 409, error };
    }
    const parsed = parseReason(reason, { required: true });
    if (!parsed.ok) return { ok: false, status: 400, errors: [parsed.error] };
    if (usedToday(sql, VOIDS, now) >= VOIDS_PER_DAY) {
      return { ok: false, status: 429, error: DAILY_VOIDS };
    }
    sql.exec(
      `UPDATE games SET status = 'voided', voided_by = ?, voided_at = ?, void_reason = ?
       WHERE id = ?`,
      actor.id,
      now,
      parsed.reason,
      gameId,
    );
    countToday(sql, VOIDS, now);
    recordAudit(sql, { at: now, actorId: actor.id, action: "game.void", target: `game:${gameId}` });
    return { ok: true };
  });
}
