// The standings (SPEC.md §3.7): every player with a confirmed game, ranked by Elo, with
// their record. Only confirmed games count. Computed from scratch, in one pass over the
// confirmed games in (played_at, id) order, whenever they have changed; until then the
// pass is kept in stats_cache (migration 9), so a view doesn't read the whole history.
import { expireGames } from "../games/service";
import type { Team } from "../games/validate";
import type { LeagueContext } from "../http/context";
import { applyGame, START_RATING } from "./elo";

export interface StandingsRow {
  // Competition ranking on the Elo as shown: level players share a rank (1, 1, 3).
  rank: number;
  playerId: number;
  // As history shows them: "Bo (removed)", or "Former player 5" once anonymized.
  name: string;
  // Rounded.
  elo: number;
  played: number;
  won: number;
  lost: number;
  // The team's points for and against, over every game played.
  pointsFor: number;
  pointsAgainst: number;
  // The player's own points.
  points: number;
  sinks: number;
}

// Each confirmed game's four players, game by game in the order they are rated. A game's
// rows are consecutive because games.id is in the ORDER BY.
const STANDINGS_SQL = `SELECT games.id, games.score_a, games.score_b, games.winner,
    game_players.player_id, game_players.team, game_players.points, game_players.sinks
  FROM games JOIN game_players ON game_players.game_id = games.id
  WHERE games.status = 'confirmed'
  ORDER BY games.played_at, games.id`;

interface LineupRow extends Record<string, SqlStorageValue> {
  id: number;
  score_a: number;
  score_b: number;
  winner: Team;
  player_id: number;
  team: Team;
  points: number;
  sinks: number;
}

interface PlayerRow extends Record<string, SqlStorageValue> {
  id: number;
  display_name: string;
  status: string;
  anonymized: number;
}

// A player's name in standings and history. Anonymizing has already renamed them "Former
// player N"; a player removed without it keeps their name, marked.
function historyName(player: PlayerRow): string {
  if (player.anonymized === 1) return player.display_name;
  return player.status === "removed" ? `${player.display_name} (removed)` : player.display_name;
}

// One player's part of the pass over the confirmed games. No name: names are read on every
// view, so one an admin anonymizes is gone from the next.
interface PlayerTally {
  playerId: number;
  // Unrounded. JSON keeps a number exactly, so the cache gives the same Elo as a new pass.
  rating: number;
  played: number;
  won: number;
  lost: number;
  pointsFor: number;
  pointsAgainst: number;
  points: number;
  sinks: number;
}

type PlayerRecord = Omit<PlayerTally, "playerId" | "rating">;

function tally(sql: SqlStorage): PlayerTally[] {
  const ratings = new Map<number, number>();
  const records = new Map<number, PlayerRecord>();
  let game: LineupRow[] = [];
  const rate = () => {
    const first = game[0];
    if (!first) return;
    const teamA = game.filter(({ team }) => team === "A").map(({ player_id }) => player_id);
    const teamB = game.filter(({ team }) => team === "B").map(({ player_id }) => player_id);
    applyGame(ratings, { teamA, teamB, winner: first.winner });
    for (const row of game) {
      const record = records.get(row.player_id) ?? {
        played: 0,
        won: 0,
        lost: 0,
        pointsFor: 0,
        pointsAgainst: 0,
        points: 0,
        sinks: 0,
      };
      const [own, other] =
        row.team === "A" ? [row.score_a, row.score_b] : [row.score_b, row.score_a];
      record.played += 1;
      if (row.team === row.winner) record.won += 1;
      else record.lost += 1;
      record.pointsFor += own;
      record.pointsAgainst += other;
      record.points += row.points;
      record.sinks += row.sinks;
      records.set(row.player_id, record);
    }
  };
  for (const row of sql.exec<LineupRow>(STANDINGS_SQL)) {
    if (game[0] && game[0].id !== row.id) {
      rate();
      game = [];
    }
    game.push(row);
  }
  rate();
  return [...records].map(([playerId, record]) => ({
    playerId,
    rating: ratings.get(playerId) ?? START_RATING,
    ...record,
  }));
}

// What made stats_cache.tally. Bump it whenever what the pass computes changes: tally(),
// STANDINGS_SQL, src/stats/elo.ts or PlayerTally. A row written by older code is then
// passed over again rather than served, since nothing else clears it on an upgrade.
// test/standings.test.ts pins the pass's output next to it, so such a change fails there.
export const TALLY_VERSION = 1;
// Seasons (S11) add a row per season.
const ALL_TIME = "all";

// The fields of PlayerTally that count something: whole numbers, never negative.
const COUNT_FIELDS = [
  "played",
  "won",
  "lost",
  "pointsFor",
  "pointsAgainst",
  "points",
  "sinks",
] as const satisfies readonly (keyof PlayerTally)[];

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

// One player's entry as tally() writes it: every field there, a whole-number id (any:
// players.id has no bound, and an import keeps its ids), a finite rating, whole counts, at
// least one game, and every game won or lost.
function isPlayerTally(value: unknown): value is PlayerTally {
  if (typeof value !== "object" || value === null) return false;
  const player = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(player.playerId) &&
    Number.isFinite(player.rating) &&
    COUNT_FIELDS.every((field) => isCount(player[field])) &&
    Number(player.played) >= 1 &&
    Number(player.won) + Number(player.lost) === player.played
  );
}

// A kept pass this code wrote, or undefined for anything else: another TALLY_VERSION
// (older code before an upgrade, newer before a rollback) or a row that isn't what
// cachedTally writes. Those are passed over again rather than shown as NaN or a 500.
function keptPass(text: string): PlayerTally[] | undefined {
  let stored: unknown;
  try {
    // The CHECK's json_valid stops at a NUL, where JSON.parse doesn't.
    stored = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof stored !== "object" || stored === null) return undefined;
  const { version, players } = stored as { version?: unknown; players?: unknown };
  if (version !== TALLY_VERSION || !Array.isArray(players)) return undefined;
  return players.every(isPlayerTally) ? players : undefined;
}

// The pass, from stats_cache if it is there, else made now and kept there. The database
// clears stats_cache in the same transaction as any change to the confirmed games
// (migration 9), and the row commits or rolls back with the view's other writes, so a kept
// pass always describes the games as they are.
function cachedTally(sql: SqlStorage): PlayerTally[] {
  const kept = sql
    .exec<{ tally: string }>("SELECT tally FROM stats_cache WHERE period = ?", ALL_TIME)
    .toArray()[0];
  const players = kept && keptPass(kept.tally);
  if (players) return players;
  const fresh = tally(sql);
  sql.exec(
    `INSERT INTO stats_cache (period, tally) VALUES (?, ?)
     ON CONFLICT (period) DO UPDATE SET tally = excluded.tally`,
    ALL_TIME,
    JSON.stringify({ version: TALLY_VERSION, players: fresh }),
  );
  return fresh;
}

export function standings(league: LeagueContext): StandingsRow[] {
  const { sql } = league;
  // Before any read of games (§3.1). It touches only open games, which never count, so it
  // never clears the kept pass.
  expireGames(sql, league.now());
  const tallies = new Map(cachedTally(sql).map((player) => [player.playerId, player]));

  // Alphabetically by key, as the player list: the order within a shared rank.
  const players = sql
    .exec<PlayerRow>(
      "SELECT id, display_name, status, anonymized FROM players ORDER BY display_name_key, id",
    )
    .toArray();
  const rows: StandingsRow[] = [];
  for (const player of players) {
    const tally = tallies.get(player.id);
    if (!tally) continue;
    rows.push({
      rank: 0,
      playerId: player.id,
      name: historyName(player),
      elo: Math.round(tally.rating),
      played: tally.played,
      won: tally.won,
      lost: tally.lost,
      pointsFor: tally.pointsFor,
      pointsAgainst: tally.pointsAgainst,
      points: tally.points,
      sinks: tally.sinks,
    });
  }
  // Stable, so level players stay in name order.
  rows.sort((a, b) => b.elo - a.elo);
  rows.forEach((row, index) => {
    const previous = rows[index - 1];
    row.rank = previous && previous.elo === row.elo ? previous.rank : index + 1;
  });
  return rows;
}
