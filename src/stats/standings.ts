// The standings (SPEC.md §3.7): every player with a confirmed game, ranked by Elo, with
// their record, and the pairs table. Only confirmed games count. Computed from scratch, in
// one pass over the confirmed games in (played_at, id) order, whenever they have changed;
// until then the pass is kept in stats_cache (migration 9), and each player's Elo history in
// history_cache (migration 10), so a view doesn't read the whole history.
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

// A row of the pairs table: two teammates, named as history shows them, in name order.
export interface PairRow {
  names: [string, string];
  played: number;
  won: number;
  lost: number;
  pointsFor: number;
  pointsAgainst: number;
}

export interface Standings {
  rows: StandingsRow[];
  // Pairs with PAIR_MIN_GAMES or more games together, best first.
  pairs: PairRow[];
}

// How many confirmed games together put a pair in the pairs table (§3.13 #8).
export const PAIR_MIN_GAMES = 3;

// Each confirmed game's four players, game by game in the order they are rated. A game's
// rows are consecutive because games.id is in the ORDER BY.
const STANDINGS_SQL = `SELECT games.id, games.played_at, games.score_a, games.score_b,
    games.winner, game_players.player_id, game_players.team, game_players.points,
    game_players.sinks
  FROM games JOIN game_players ON game_players.game_id = games.id
  WHERE games.status = 'confirmed'
  ORDER BY games.played_at, games.id`;

interface LineupRow extends Record<string, SqlStorageValue> {
  id: number;
  played_at: number;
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

// Every player, removed ones too, by id: the name history shows, and where it comes
// alphabetically (by key, as the player list), for ordering ties.
export type Names = ReadonlyMap<number, { name: string; order: number }>;

export function playerNames(sql: SqlStorage): Names {
  const rows = sql
    .exec<PlayerRow>(
      "SELECT id, display_name, status, anonymized FROM players ORDER BY display_name_key, id",
    )
    .toArray();
  return new Map(rows.map((row, order) => [row.id, { name: historyName(row), order }]));
}

// One player's part of the pass over the confirmed games. No name: names are read on every
// view, so one an admin anonymizes is gone from the next.
export interface PlayerTally {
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

// Two players, by id in ascending order, so the order they were entered in doesn't matter.
export type IdPair = [number, number];

// Two teammates' record together (S10): the pairs table and each player's partners.
export interface PairTally {
  playerIds: IdPair;
  played: number;
  won: number;
  lost: number;
  pointsFor: number;
  pointsAgainst: number;
}

// Two players who met on opposite sides (S10): how many of those games each of them won,
// in the order of playerIds.
export interface OpponentTally {
  playerIds: IdPair;
  won: [number, number];
}

// A player's Elo after one game (S10), for their page.
export interface EloEntry {
  gameId: number;
  playedAt: number;
  won: boolean;
  // Unrounded, as PlayerTally's.
  rating: number;
}

// What a pass over the confirmed games keeps in stats_cache: it grows with the players,
// never with the games, since every view parses it. Each player's Elo history grows with
// their games, so it is kept apart, a row per player.
export interface Pass {
  players: PlayerTally[];
  // Every pair of teammates, however few games they share.
  pairs: PairTally[];
  opponents: OpponentTally[];
}

interface Fresh {
  pass: Pass;
  // By player, in the order the games were played.
  histories: Map<number, EloEntry[]>;
}

const ascending = (a: number, b: number) => a - b;
const byIds = (a: { playerIds: IdPair }, b: { playerIds: IdPair }) =>
  a.playerIds[0] - b.playerIds[0] || a.playerIds[1] - b.playerIds[1];

function tally(sql: SqlStorage): Fresh {
  const ratings = new Map<number, number>();
  const records = new Map<number, PlayerRecord>();
  const pairs = new Map<string, PairTally>();
  const opponents = new Map<string, OpponentTally>();
  const histories = new Map<number, EloEntry[]>();
  let game: LineupRow[] = [];
  const rate = () => {
    const first = game[0];
    if (!first) return;
    const team = (side: Team) =>
      game.filter(({ team }) => team === side).map(({ player_id }) => player_id);
    const teamA = team("A");
    const teamB = team("B");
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
      const won = row.team === row.winner;
      record.played += 1;
      if (won) record.won += 1;
      else record.lost += 1;
      record.pointsFor += own;
      record.pointsAgainst += other;
      record.points += row.points;
      record.sinks += row.sinks;
      records.set(row.player_id, record);
      const history = histories.get(row.player_id) ?? [];
      history.push({
        gameId: row.id,
        playedAt: row.played_at,
        won,
        rating: ratings.get(row.player_id) ?? START_RATING,
      });
      histories.set(row.player_id, history);
    }
    for (const [side, members, own, other] of [
      ["A", teamA, first.score_a, first.score_b],
      ["B", teamB, first.score_b, first.score_a],
    ] as const) {
      const [low = 0, high = 0] = [...members].sort(ascending);
      const key = `${low} ${high}`;
      const pair = pairs.get(key) ?? {
        playerIds: [low, high],
        played: 0,
        won: 0,
        lost: 0,
        pointsFor: 0,
        pointsAgainst: 0,
      };
      pair.played += 1;
      if (side === first.winner) pair.won += 1;
      else pair.lost += 1;
      pair.pointsFor += own;
      pair.pointsAgainst += other;
      pairs.set(key, pair);
    }
    for (const a of teamA) {
      for (const b of teamB) {
        const [low, high] = a < b ? [a, b] : [b, a];
        const key = `${low} ${high}`;
        const met = opponents.get(key) ?? { playerIds: [low, high], won: [0, 0] };
        const winner = first.winner === "A" ? a : b;
        met.won[winner === low ? 0 : 1] += 1;
        opponents.set(key, met);
      }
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
  // In id order, so the pass doesn't depend on the order SQLite returns a game's players.
  const players = [...records]
    .map(([playerId, record]) => ({
      playerId,
      rating: ratings.get(playerId) ?? START_RATING,
      ...record,
    }))
    .sort((a, b) => a.playerId - b.playerId);
  return {
    pass: {
      players,
      pairs: [...pairs.values()].sort(byIds),
      opponents: [...opponents.values()].sort(byIds),
    },
    histories,
  };
}

// What made stats_cache.tally and history_cache.history. Bump it whenever what the pass
// computes changes: tally(), STANDINGS_SQL, src/stats/elo.ts, Pass or EloEntry. A row
// written by older code is then passed over again rather than served, since nothing else
// clears it on an upgrade. test/standings.test.ts pins the pass's output next to it, so
// such a change fails there. 2: pairs, opponents and Elo histories (S10).
export const TALLY_VERSION = 2;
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

// The same for PairTally.
const PAIR_COUNT_FIELDS = [
  "played",
  "won",
  "lost",
  "pointsFor",
  "pointsAgainst",
] as const satisfies readonly (keyof PairTally)[];

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// One player's entry as tally() writes it: every field there, a whole-number id (any:
// players.id has no bound, and an import keeps its ids), a finite rating, whole counts, at
// least one game, and every game won or lost.
function isPlayerTally(value: unknown): value is PlayerTally {
  if (!isRecord(value)) return false;
  return (
    Number.isSafeInteger(value.playerId) &&
    Number.isFinite(value.rating) &&
    COUNT_FIELDS.every((field) => isCount(value[field])) &&
    Number(value.played) >= 1 &&
    Number(value.won) + Number(value.lost) === value.played
  );
}

// Two whole-number ids, ascending, so a pair is kept once and never with itself.
function isIdPair(value: unknown): value is IdPair {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    Number.isSafeInteger(value[0]) &&
    Number.isSafeInteger(value[1]) &&
    value[0] < value[1]
  );
}

function isPairTally(value: unknown): value is PairTally {
  if (!isRecord(value)) return false;
  return (
    isIdPair(value.playerIds) &&
    PAIR_COUNT_FIELDS.every((field) => isCount(value[field])) &&
    Number(value.played) >= 1 &&
    Number(value.won) + Number(value.lost) === value.played
  );
}

function isOpponentTally(value: unknown): value is OpponentTally {
  if (!isRecord(value)) return false;
  const { won } = value;
  return (
    isIdPair(value.playerIds) &&
    Array.isArray(won) &&
    won.length === 2 &&
    won.every(isCount) &&
    Number(won[0]) + Number(won[1]) >= 1
  );
}

// A game id is a safe integer: S15 refuses ids that aren't positive safe integers, game and
// player ids alike. A time is any whole number: games.played_at has no bound, and JS reads
// one past 2^53 as the nearest double, which is whole but not safe.
function isEloEntry(value: unknown): value is EloEntry {
  if (!isRecord(value)) return false;
  return (
    Number.isSafeInteger(value.gameId) &&
    Number.isInteger(value.playedAt) &&
    typeof value.won === "boolean" &&
    Number.isFinite(value.rating)
  );
}

// A kept row's JSON with this code's TALLY_VERSION, or undefined for anything else.
function versioned(text: string): Record<string, unknown> | undefined {
  let stored: unknown;
  try {
    // The CHECK's json_valid stops at a NUL, where JSON.parse doesn't.
    stored = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(stored) && stored.version === TALLY_VERSION ? stored : undefined;
}

// A kept pass this code wrote, or undefined for anything else: another TALLY_VERSION
// (older code before an upgrade, newer before a rollback) or a row that isn't what
// keptStats writes. Those are passed over again rather than shown as NaN or a 500.
function keptPass(text: string): Pass | undefined {
  const stored = versioned(text);
  if (!stored) return undefined;
  const { players, pairs, opponents } = stored;
  if (!Array.isArray(players) || !players.every(isPlayerTally)) return undefined;
  if (!Array.isArray(pairs) || !pairs.every(isPairTally)) return undefined;
  if (!Array.isArray(opponents) || !opponents.every(isOpponentTally)) return undefined;
  return { players, pairs, opponents };
}

// A player's kept Elo history, if it is what the pass wrote for the player the kept pass
// describes: a game for each they played, a win for each they won, and their rating last.
function keptHistory(text: string, player: PlayerTally): EloEntry[] | undefined {
  const games = versioned(text)?.games;
  if (!Array.isArray(games) || !games.every(isEloEntry)) return undefined;
  const wins = games.filter(({ won }) => won).length;
  const last = games.at(-1);
  return games.length === player.played && wins === player.won && last?.rating === player.rating
    ? games
    : undefined;
}

// Keeps a fresh pass: its Elo histories, a row per player, then the pass. One transaction,
// which commits or rolls back with the view's other writes. The DELETE writes nothing after
// the triggers have cleared history_cache, the usual case; it removes what a pass this code
// didn't write left behind.
function keep(league: LeagueContext, fresh: Fresh): void {
  const { sql } = league;
  league.storage.transactionSync(() => {
    sql.exec("DELETE FROM history_cache");
    for (const [playerId, games] of fresh.histories) {
      sql.exec(
        "INSERT INTO history_cache (player_id, history) VALUES (?, ?)",
        playerId,
        JSON.stringify({ version: TALLY_VERSION, games }),
      );
    }
    sql.exec(
      `INSERT INTO stats_cache (period, tally) VALUES (?, ?)
       ON CONFLICT (period) DO UPDATE SET tally = excluded.tally`,
      ALL_TIME,
      JSON.stringify({ version: TALLY_VERSION, ...fresh.pass }),
    );
  });
}

export interface Kept {
  pass: Pass;
  // The Elo history of the player asked for, in the order played; empty if they have no
  // confirmed game, or none was asked for.
  history: readonly EloEntry[];
}

// The pass, and with `playerId` that player's Elo history: from stats_cache and
// history_cache if both are there and are what the pass writes, else from a pass made now
// and kept. The database clears both in the same transaction as any change to the confirmed
// games (migrations 9 and 10), so a kept pass always describes the games as they are. A
// view reads one row, or two: never the history.
export function keptStats(league: LeagueContext, playerId?: number): Kept {
  const { sql } = league;
  const kept = sql
    .exec<{ tally: string }>("SELECT tally FROM stats_cache WHERE period = ?", ALL_TIME)
    .toArray()[0];
  const pass = kept && keptPass(kept.tally);
  if (pass) {
    const player =
      playerId === undefined ? undefined : pass.players.find((p) => p.playerId === playerId);
    if (!player) return { pass, history: [] };
    const row = sql
      .exec<{ history: string }>("SELECT history FROM history_cache WHERE player_id = ?", playerId)
      .toArray()[0];
    const history = row && keptHistory(row.history, player);
    if (history) return { pass, history };
  }
  const fresh = tally(sql);
  keep(league, fresh);
  const history = playerId === undefined ? undefined : fresh.histories.get(playerId);
  return { pass: fresh.pass, history: history ?? [] };
}

// The standings rows for the players in a pass, named, ranked on the rounded Elo. Players
// the pass names but `names` doesn't are left out.
export function standingsRows(players: readonly PlayerTally[], names: Names): StandingsRow[] {
  const tallies = new Map(players.map((player) => [player.playerId, player]));
  const rows: StandingsRow[] = [];
  // Alphabetically by key, as the player list: the order within a shared rank.
  for (const [playerId, { name }] of names) {
    const tally = tallies.get(playerId);
    if (!tally) continue;
    rows.push({
      rank: 0,
      playerId,
      name,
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

// The pairs table: pairs with PAIR_MIN_GAMES or more games together, by win % (compared
// exactly), then +/-, then games, then name.
function pairRows(pairs: readonly PairTally[], names: Names): PairRow[] {
  const rows: (PairRow & { order: [number, number] })[] = [];
  for (const pair of pairs) {
    if (pair.played < PAIR_MIN_GAMES) continue;
    const [first, second] = pair.playerIds.map((id) => names.get(id));
    if (!first || !second) continue;
    const [a, b] = first.order < second.order ? [first, second] : [second, first];
    rows.push({
      names: [a.name, b.name],
      order: [a.order, b.order],
      played: pair.played,
      won: pair.won,
      lost: pair.lost,
      pointsFor: pair.pointsFor,
      pointsAgainst: pair.pointsAgainst,
    });
  }
  rows.sort(
    (a, b) =>
      b.won * a.played - a.won * b.played ||
      b.pointsFor - b.pointsAgainst - (a.pointsFor - a.pointsAgainst) ||
      b.played - a.played ||
      a.order[0] - b.order[0] ||
      a.order[1] - b.order[1],
  );
  return rows.map(({ order: _order, ...row }) => row);
}

export function standings(league: LeagueContext): Standings {
  const { sql } = league;
  // Before any read of games (§3.1). It touches only open games, which never count, so it
  // never clears the kept pass.
  expireGames(sql, league.now());
  const { pass } = keptStats(league);
  const names = playerNames(sql);
  return { rows: standingsRows(pass.players, names), pairs: pairRows(pass.pairs, names) };
}
