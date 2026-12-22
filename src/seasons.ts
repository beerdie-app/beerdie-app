// Seasons (SPEC.md §3.7 "Seasons"): which season new games take, the seasons the picker
// lists, the period a page shows, and what a season may be called. Admins start them
// (src/admin/seasons.ts); setup creates Season 1.
import { parseId } from "./http/form";
import { displayNameKey, HIDDEN } from "./players";

export const MAX_SEASON_NAME_LENGTH = 40;

export const SEASON_NAME_ERROR = `A season name must be 1 to ${MAX_SEASON_NAME_LENGTH} characters, with no control, zero-width or bidi characters.`;

export const ALL_TIME_NAME =
  "“All time” is what the picker calls every season together: choose another name.";

export const NO_SEASON = "There is no such season.";

// The stats_cache period, and the ?season= value, for all time. A season's is its id.
export const ALL_TIME = "all";

export interface Season {
  id: number;
  name: string;
  startedAt: number;
}

// What a page shows: a season, or all time.
export interface Period {
  // The stats_cache row and the ?season= value: a season's id, or "all".
  key: string;
  // The season's name, or "All time".
  label: string;
  // null for all time.
  seasonId: number | null;
}

// The season new games belong to: the latest started.
export function currentSeasonId(sql: SqlStorage): number {
  const row = sql
    .exec<{ id: number }>("SELECT id FROM seasons ORDER BY id DESC LIMIT 1")
    .toArray()[0];
  if (!row) throw new Error("the league has no season");
  return row.id;
}

// Every season, newest first, as the picker and the admin page list them.
export function listSeasons(sql: SqlStorage): Season[] {
  return sql
    .exec<{ id: number; name: string; started_at: number }>(
      "SELECT id, name, started_at FROM seasons ORDER BY id DESC",
    )
    .toArray()
    .map(({ id, name, started_at }) => ({ id, name, startedAt: started_at }));
}

function seasonPeriod(season: { id: number; name: string }): Period {
  return { key: String(season.id), label: season.name, seasonId: season.id };
}

// The period a ?season= value asks for: none is the current season, "all" all time, and a
// season's id that season. Anything else is null, a 404, decided before any kept pass is
// read: there is no index on games.season_id, so an unknown id mustn't cost a pass or write
// a row. A season is looked up by its primary key.
export function resolvePeriod(sql: SqlStorage, value: string | undefined): Period | null {
  if (value === ALL_TIME) return { key: ALL_TIME, label: "All time", seasonId: null };
  if (value === undefined) {
    const current = sql
      .exec<{ id: number; name: string }>("SELECT id, name FROM seasons ORDER BY id DESC LIMIT 1")
      .toArray()[0];
    if (!current) throw new Error("the league has no season");
    return seasonPeriod(current);
  }
  const id = parseId(value);
  if (id === null) return null;
  const season = sql
    .exec<{ id: number; name: string }>("SELECT id, name FROM seasons WHERE id = ?", id)
    .toArray()[0];
  return season ? seasonPeriod(season) : null;
}

export type SeasonNameParse = { ok: true; name: string } | { ok: false; error: string };

// A season's name as entered, normalized as a display name is: trimmed, NFC, runs of inner
// whitespace collapsed to one space, then 1-40 characters (code points). Names show in the
// picker's options, where nothing isolates them, so characters that show nothing or reorder
// the text around them (control, zero-width, bidi) are refused, as in display names
// (src/players.ts), and so is a name whose key is empty (emoji variation selectors alone).
// "All time" is the picker's own option for every season together (found by S11's security
// review): a season called that would show one season's table as all time's.
export function parseSeasonName(value: unknown): SeasonNameParse {
  const invalid = { ok: false, error: SEASON_NAME_ERROR } as const;
  if (typeof value !== "string") return invalid;
  const trimmed = value.trim().normalize("NFC");
  if (HIDDEN.test(trimmed)) return invalid;
  const name = trimmed.replace(/\s+/gu, " ");
  const length = [...name].length;
  const key = displayNameKey(name);
  if (length < 1 || length > MAX_SEASON_NAME_LENGTH || key === "") return invalid;
  if (key === "all time") return { ok: false, error: ALL_TIME_NAME };
  return { ok: true, name };
}
