// Recording games (SPEC.md §3.5 "Submitting"), and what the home page and nav bar show of
// open ones. A game counts only once all four players have confirmed its current
// revision; confirming, rejecting, editing, withdrawing and expiry arrive with S8.
import type { Actor } from "../admin/access";
import { sessionLive } from "../auth/session";
import type { LeagueContext } from "../http/context";
import {
  type FieldError,
  type GameInput,
  type Rules,
  SLOTS,
  teamOf,
  validateGame,
  validateRules,
} from "./validate";

// An open game expires 7 days after its last submit or edit (§3.13 #3).
export const GAME_TTL_MS = 7 * 86_400_000;
// A submitter's open (pending or disputed) games (§3.13 #2).
export const OPEN_GAME_CAP = 10;
export const CAP_ERROR = `You have ${OPEN_GAME_CAP} games waiting for confirmation. Record another once some are confirmed.`;

export type SubmitResult =
  | { ok: true; id: number }
  | { ok: false; status: 400; errors: FieldError[] }
  | { ok: false; status: 401 | 429; error: string };

export interface RulesRow extends Record<string, SqlStorageValue> {
  id: number;
  target: number;
  win_by: number;
  sink_rule: string;
  sink_points: number | null;
}

export const RULES_COLUMNS = "id, target, win_by, sink_rule, sink_points";

// A rules row as the validator takes it, or null if this version can't apply it. Setup and
// changeRules write only rows validateRules accepts. The table's CHECKs are looser: they
// let through ('points', NULL), since SQLite passes a CHECK that evaluates to NULL. So an
// import (S15) must check its rules rows with validateRules too.
export function readRules(row: RulesRow): Rules | null {
  const read = validateRules({
    target: row.target,
    winBy: row.win_by,
    sinkRule: row.sink_rule,
    sinkPoints: row.sink_points ?? Number.NaN,
  });
  return read.ok ? read.rules : null;
}

// The rules in effect: the latest row, since rows are never changed (§3.3). Setup creates
// the first, and admins add the others (src/admin/rules.ts).
export function currentRules(sql: SqlStorage): { id: number; rules: Rules } {
  const row = sql
    .exec<RulesRow>(`SELECT ${RULES_COLUMNS} FROM rules ORDER BY id DESC LIMIT 1`)
    .toArray()[0];
  if (!row) throw new Error("the league has no rules");
  const rules = readRules(row);
  if (!rules) throw new Error(`rules ${row.id} can't be applied by this version`);
  return { id: row.id, rules };
}

// The season new games belong to: the latest started. Setup creates Season 1.
function currentSeasonId(sql: SqlStorage): number {
  const row = sql
    .exec<{ id: number }>("SELECT id FROM seasons ORDER BY id DESC LIMIT 1")
    .toArray()[0];
  if (!row) throw new Error("the league has no season");
  return row.id;
}

// A submitter's open games, through games_submitted_by. Binds the submitter as ?1.
export const OPEN_GAME_COUNT_SQL = `SELECT COUNT(*) AS count FROM games
  WHERE submitted_by = ?1 AND status IN ('pending', 'disputed')`;

function openGameCount(sql: SqlStorage, submitterId: number): number {
  return sql.exec<{ count: number }>(OPEN_GAME_COUNT_SQL, submitterId).one().count;
}

// The queries below read a player's open games, on every member page. They start from
// the open games (games_status) and only then look for the player in each: a player's
// whole history grows for good, the open games don't (at most 10 per submitter). CROSS
// JOIN tells SQLite to keep that order. Each binds the player as ?1, and
// test/migrations.test.ts checks each plan.
const PLAYER_IN_OPEN_GAME = `games CROSS JOIN game_players AS mine
  ON mine.game_id = games.id AND mine.player_id = ?1`;

// Pending games the player is in and hasn't confirmed at the current revision.
export const WAITING_COUNT_SQL = `SELECT COUNT(*) AS count
  FROM ${PLAYER_IN_OPEN_GAME}
  WHERE games.status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM confirmations
      WHERE confirmations.game_id = games.id AND confirmations.player_id = ?1
        AND confirmations.revision = games.revision
    )`;

// The player's open games, latest first.
export const OPEN_GAMES_SQL = `SELECT games.id, games.status, games.revision, games.score_a,
    games.score_b, games.played_at, submitter.display_name AS submitted_by
  FROM ${PLAYER_IN_OPEN_GAME}
  JOIN players AS submitter ON submitter.id = games.submitted_by
  WHERE games.status IN ('pending', 'disputed')
  ORDER BY games.updated_at DESC, games.id DESC`;

// Everyone in the player's open games, with the revision each last confirmed.
export const OPEN_GAME_PLAYERS_SQL = `SELECT everyone.game_id, everyone.player_id, everyone.team,
    players.display_name, confirmations.revision AS confirmed_revision
  FROM ${PLAYER_IN_OPEN_GAME}
  JOIN game_players AS everyone ON everyone.game_id = games.id
  JOIN players ON players.id = everyone.player_id
  LEFT JOIN confirmations ON confirmations.game_id = everyone.game_id
    AND confirmations.player_id = everyone.player_id
  WHERE games.status IN ('pending', 'disputed')
  ORDER BY players.display_name_key, players.id`;

// Which of the chosen players are active. At most four ids, so four placeholders.
function activeAmong(sql: SqlStorage, ids: readonly number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const rows = sql
    .exec<{ id: number }>(
      `SELECT id FROM players WHERE status = 'active' AND id IN (${ids.map(() => "?").join(", ")})`,
      ...ids,
    )
    .toArray();
  return new Set(rows.map(({ id }) => id));
}

// Records a game: pending at revision 1, in the current season under the current rules,
// with the submitter's own confirmation. The checks and the writes are one transaction.
export function submitGame(league: LeagueContext, actor: Actor, input: GameInput): SubmitResult {
  return league.storage.transactionSync((): SubmitResult => {
    const { sql } = league;
    const now = league.now();
    if (!sessionLive(sql, actor, now)) return { ok: false, status: 401, error: "sign in first" };
    if (openGameCount(sql, actor.id) >= OPEN_GAME_CAP) {
      return { ok: false, status: 429, error: CAP_ERROR };
    }
    const chosen = SLOTS.map((slot) => input.slots[slot].playerId).filter(
      (id): id is number => id !== null,
    );
    const { id: rulesId, rules } = currentRules(sql);
    const result = validateGame(input, rules, {
      submitterId: actor.id,
      activeIds: activeAmong(sql, chosen),
    });
    if (!result.ok) return { ok: false, status: 400, errors: result.errors };

    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO games (status, revision, submitted_by, season_id, rules_id, played_at,
           updated_at, expires_at, score_a, score_b, winner)
         VALUES ('pending', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        actor.id,
        currentSeasonId(sql),
        rulesId,
        now,
        now,
        now + GAME_TTL_MS,
        input.scoreA,
        input.scoreB,
        result.winner,
      )
      .one();
    for (const slot of SLOTS) {
      const { playerId, points, sinks } = input.slots[slot];
      sql.exec(
        "INSERT INTO game_players (game_id, player_id, team, points, sinks) VALUES (?, ?, ?, ?, ?)",
        id,
        playerId,
        teamOf(slot),
        points,
        sinks,
      );
    }
    sql.exec(
      "INSERT INTO confirmations (game_id, player_id, revision, confirmed_at) VALUES (?, ?, 1, ?)",
      id,
      actor.id,
      now,
    );
    return { ok: true, id };
  });
}

// The count of games waiting for the player, in the nav bar on every member page.
export function waitingCount(sql: SqlStorage, playerId: number): number {
  return sql.exec<{ count: number }>(WAITING_COUNT_SQL, playerId).one().count;
}

export interface GameSummary {
  id: number;
  scoreA: number;
  scoreB: number;
  // Display names, alphabetically within each team.
  teamA: string[];
  teamB: string[];
  submittedBy: string;
  playedAt: number;
  // Who has yet to confirm the current revision.
  unconfirmed: string[];
}

export interface OpenGames {
  // Pending games waiting for the player's confirmation, latest first.
  waiting: GameSummary[];
  // The player's other open games: confirmed by them, waiting for others.
  others: GameSummary[];
}

interface OpenGameRow extends Record<string, SqlStorageValue> {
  id: number;
  status: string;
  revision: number;
  score_a: number;
  score_b: number;
  played_at: number;
  submitted_by: string;
}

interface ParticipantRow extends Record<string, SqlStorageValue> {
  game_id: number;
  player_id: number;
  team: string;
  display_name: string;
  confirmed_revision: number | null;
}

// The open games the player is in, for the home page: the ones waiting for them, and
// the rest. Two queries, whatever the number of games: the games, then everyone in them.
export function openGamesFor(sql: SqlStorage, playerId: number): OpenGames {
  const games = sql.exec<OpenGameRow>(OPEN_GAMES_SQL, playerId).toArray();
  const byGame = new Map<number, ParticipantRow[]>();
  for (const row of sql.exec<ParticipantRow>(OPEN_GAME_PLAYERS_SQL, playerId)) {
    byGame.set(row.game_id, [...(byGame.get(row.game_id) ?? []), row]);
  }

  const open: OpenGames = { waiting: [], others: [] };
  for (const game of games) {
    const inGame = byGame.get(game.id) ?? [];
    const confirmed = (row: ParticipantRow) => row.confirmed_revision === game.revision;
    const summary: GameSummary = {
      id: game.id,
      scoreA: game.score_a,
      scoreB: game.score_b,
      teamA: inGame.filter(({ team }) => team === "A").map(({ display_name }) => display_name),
      teamB: inGame.filter(({ team }) => team === "B").map(({ display_name }) => display_name),
      submittedBy: game.submitted_by,
      playedAt: game.played_at,
      unconfirmed: inGame.filter((row) => !confirmed(row)).map(({ display_name }) => display_name),
    };
    const mine = inGame.find(({ player_id }) => player_id === playerId);
    const waiting = game.status === "pending" && mine !== undefined && !confirmed(mine);
    (waiting ? open.waiting : open.others).push(summary);
  }
  return open;
}
