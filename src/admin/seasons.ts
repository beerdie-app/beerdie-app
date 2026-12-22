// Starting a season (SPEC.md §3.7 "Seasons"): it begins now, and games recorded from then on
// take it. Games already recorded keep the season they were submitted in, and each season's
// standings start everyone at 1000. Migration 11's trigger clears the kept pass in the same
// transaction, so the next view writes the new season's row.
import { countToday, usedToday } from "../auth/rate-limit";
import type { LeagueContext } from "../http/context";
import { displayNameKey } from "../players";
import { parseSeasonName } from "../seasons";
import { type Actor, ADMINS_ONLY, type AdminResult, isAdmin } from "./access";
import { recordAudit } from "./audit";

export const NAME_TAKEN = "There is already a season with that name.";

// Seasons the league may start in a UTC day (found by S11's security review). A season
// can't be undone, and each adds a row to every pass over the games and an option to every
// picker, for good: an admin session scripting starts would make every view and every
// confirmation dearer until the daily quotas ran out. Two seasons in one day is never
// needed, so the bound is one, league-wide, counted only when a start succeeds.
export const SEASONS_PER_DAY = 1;
export const ONE_A_DAY = "A season has started today already. Start the next after midnight UTC.";
const SEASON_STARTS = "seasons";

// Whether a season already has this name, compared as display names are (case, width and
// composed form folded): each season in the picker needs its own, and a form posted twice
// mustn't start two seasons, the first left empty. Seasons are few, so they are all read.
function nameTaken(sql: SqlStorage, name: string): boolean {
  const key = displayNameKey(name);
  return sql
    .exec<{ name: string }>("SELECT name FROM seasons")
    .toArray()
    .some((season) => displayNameKey(season.name) === key);
}

// Checks the actor, the name as entered and the day's count, then inserts the season,
// counts it and writes the audit row, in one transaction. A refusal writes nothing.
export function startSeason(
  league: LeagueContext,
  actor: Actor,
  value: unknown,
): AdminResult<{ id: number }> {
  return league.storage.transactionSync((): AdminResult<{ id: number }> => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    const parsed = parseSeasonName(value);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
    const { name } = parsed;
    if (nameTaken(sql, name)) return { ok: false, status: 409, error: NAME_TAKEN };
    if (usedToday(sql, SEASON_STARTS, now) >= SEASONS_PER_DAY) {
      return { ok: false, status: 429, error: ONE_A_DAY };
    }
    const { id } = sql
      .exec<{ id: number }>(
        "INSERT INTO seasons (name, started_at, started_by) VALUES (?, ?, ?) RETURNING id",
        name,
        now,
        actor.id,
      )
      .one();
    countToday(sql, SEASON_STARTS, now);
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "season.start",
      target: `season:${id}`,
    });
    return { ok: true, id };
  });
}
