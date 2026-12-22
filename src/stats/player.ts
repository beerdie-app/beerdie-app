// A player's page (SPEC.md §3.7 "Player page"): their standings row, their Elo after each
// game, their partners and opponents in a period, a season or all time, all from the kept
// pass (src/stats/standings.ts), and their last 20 games of any status, every season's, from
// a bounded query. No view reads the whole history.
import { expireGames, type GameSummary, playerGames } from "../games/service";
import type { LeagueContext } from "../http/context";
import { START_RATING } from "./elo";
import { keptStats, playerNames, type StandingsRow, standingsRows } from "./standings";

// The Elo after one game, rounded as the standings show it.
export interface HistoryRow {
  gameId: number;
  playedAt: number;
  won: boolean;
  // The difference between the rounded Elo before and after, so the column adds up to
  // the Elo shown less 1000.
  change: number;
  elo: number;
}

// A teammate: the games played together, and how they went.
export interface PartnerRow {
  playerId: number;
  name: string;
  played: number;
  won: number;
  lost: number;
}

// A player met on the other side: the games the page's player won and lost against them.
export interface OpponentRow {
  playerId: number;
  name: string;
  won: number;
  lost: number;
}

export interface PlayerPage {
  // As history shows them: "Bo (removed)", "Former player 5".
  name: string;
  // Null until they have a confirmed game.
  row: StandingsRow | null;
  // Newest first.
  history: HistoryRow[];
  // Most games together first, then by name.
  partners: PartnerRow[];
  // Most games against first, then by name.
  opponents: OpponentRow[];
  // The last 20, every status, newest first.
  games: GameSummary[];
}

// Most games first, then alphabetically: rows that carry their name's place in it.
function byGamesThenName<T extends { games: number; order: number }>(rows: T[]): T[] {
  return rows.sort((a, b) => b.games - a.games || a.order - b.order);
}

// The page of any player, removed ones too, in a period ("all", or a season's id that
// resolvePeriod has checked), or null if there is no such player.
export function playerPage(
  league: LeagueContext,
  playerId: number,
  period: string,
): PlayerPage | null {
  const { sql } = league;
  const names = playerNames(sql);
  const self = names.get(playerId);
  if (!self) return null;
  // Before any read of games (§3.1).
  expireGames(sql, league.now());
  const { pass, history } = keptStats(league, period, playerId);
  const row = standingsRows(pass.players, names).find((r) => r.playerId === playerId) ?? null;

  let before = Math.round(START_RATING);
  const rows = history.map((entry) => {
    const elo = Math.round(entry.rating);
    const change = elo - before;
    before = elo;
    return { gameId: entry.gameId, playedAt: entry.playedAt, won: entry.won, change, elo };
  });

  const partners = byGamesThenName(
    pass.pairs.flatMap((pair) => {
      const [first, second] = pair.playerIds;
      const other = first === playerId ? second : second === playerId ? first : undefined;
      const named = other === undefined ? undefined : names.get(other);
      if (other === undefined || !named) return [];
      const { played, won, lost } = pair;
      return [
        { playerId: other, name: named.name, order: named.order, games: played, played, won, lost },
      ];
    }),
  ).map(({ playerId, name, played, won, lost }) => ({ playerId, name, played, won, lost }));

  const opponents = byGamesThenName(
    pass.opponents.flatMap((met) => {
      const index = met.playerIds.indexOf(playerId);
      if (index === -1) return [];
      const other = met.playerIds[1 - index] ?? Number.NaN;
      const named = names.get(other);
      if (!named) return [];
      const won = met.won[index] ?? 0;
      const lost = met.won[1 - index] ?? 0;
      return [
        { playerId: other, name: named.name, order: named.order, games: won + lost, won, lost },
      ];
    }),
  ).map(({ playerId, name, won, lost }) => ({ playerId, name, won, lost }));

  return {
    name: self.name,
    row,
    history: rows.reverse(),
    partners,
    opponents,
    games: playerGames(sql, playerId),
  };
}
