// The game lifecycle (SPEC.md §3.5): recording a game, then confirming, rejecting, editing
// and withdrawing it, and expiry. A game counts only once all four players have confirmed
// its current revision. Also what the home page, the nav bar and a game's page show.
import type { Actor } from "../admin/access";
import { countToday, usedToday } from "../auth/rate-limit";
import { sessionLive } from "../auth/session";
import type { LeagueContext } from "../http/context";
import { currentSeasonId } from "../seasons";
import {
  type FieldError,
  type GameInput,
  parseReason,
  type Rules,
  SLOTS,
  type Team,
  teamOf,
  validateGame,
  validateRules,
} from "./validate";

// An open game expires 7 days after its last submit or edit (§3.13 #3).
export const GAME_TTL_MS = 7 * 86_400_000;
// A submitter's open (pending or disputed) games (§3.13 #2).
export const OPEN_GAME_CAP = 10;
export const CAP_ERROR = `You have ${OPEN_GAME_CAP} games waiting for confirmation. Record another once one is confirmed, withdrawn or expired.`;
// The games a player may record or edit in a UTC day (added after S10, 2026-12-22). A game
// recorded writes 19 rows and an edit 23, and when the free plan's daily rows-written quota
// runs out every write in the league stops until midnight UTC. Withdrawing, confirming and
// rejecting are bounded by these: a game is withdrawn once, a confirmation repeated writes
// nothing, and a reject needs a revision, which only recording or editing a game makes.
export const DAILY_GAME_WRITES = 50;
export const DAILY_CAP_ERROR = `You have recorded or edited ${DAILY_GAME_WRITES} games today, the most allowed in a day. Try again after midnight UTC.`;

// The rate_limits bucket counting a player's recorded and edited games.
function gameWrites(playerId: number): string {
  return `games:${playerId}`;
}

// Whether the player has recorded or edited all the games they may today. Only a write
// that succeeds counts (countToday, after it, in its transaction): a refusal or a form the
// rules refuse writes no game and no count, only the expiry every request runs.
function dailyCapReached(sql: SqlStorage, playerId: number, now: number): boolean {
  return usedToday(sql, gameWrites(playerId), now) >= DAILY_GAME_WRITES;
}

export type GameStatus = "pending" | "disputed" | "confirmed" | "expired" | "withdrawn" | "voided";

// Refusals. The route guard (src/http/routes.ts) gives the first three in the same words.
export const NO_GAME = "There is no such game.";
export const PLAYERS_ONLY = "Only the game's players can do that.";
export const SUBMITTER_ONLY = "Only the player who recorded the game can do that.";
export const STALE = "This game changed — review it again.";
export const SUBMITTER_REJECTS = "You recorded this game: edit it or withdraw it instead.";
export const CONFIRMED_ONLY = "Only a confirmed game can be voided.";

// Why nothing more can happen to a game in this state; for confirming and rejecting, which
// need a pending game, disputed too.
export const NOT_PENDING: Record<Exclude<GameStatus, "pending">, string> = {
  disputed: "This game is disputed: the player who recorded it can edit or withdraw it.",
  confirmed: "This game is already confirmed.",
  expired: "This game has expired.",
  withdrawn: "This game was withdrawn.",
  voided: "This game was voided.",
};

export function isOpen(status: GameStatus): status is "pending" | "disputed" {
  return status === "pending" || status === "disputed";
}

// Why a game can't be edited or withdrawn, or null if it can.
export function closedReason(status: GameStatus): string | null {
  return isOpen(status) ? null : NOT_PENDING[status];
}

const SIGN_IN = { ok: false, status: 401, error: "sign in first" } as const;

export type SubmitResult =
  | { ok: true; id: number }
  | { ok: false; status: 400; errors: FieldError[] }
  | { ok: false; status: 401 | 429; error: string };

export type GameActionResult =
  | { ok: true }
  | { ok: false; status: 400; errors: FieldError[] }
  | { ok: false; status: 401 | 403 | 404 | 409 | 429; error: string };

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

// Lazy expiry (§3.1): there are no alarms, so every read of games runs this first. It
// finds the open games through games_status. Binds `now` as ?1.
export const EXPIRE_SQL = `UPDATE games SET status = 'expired'
  WHERE status IN ('pending', 'disputed') AND expires_at <= ?1`;

export function expireGames(sql: SqlStorage, now: number): void {
  sql.exec(EXPIRE_SQL, now);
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

// The player's open games, latest first, with who disputed each disputed one.
export const OPEN_GAMES_SQL = `SELECT games.id, games.status, games.revision, games.score_a,
    games.score_b, games.played_at, submitter.display_name AS submitted_by,
    disputer.display_name AS disputed_by
  FROM ${PLAYER_IN_OPEN_GAME}
  JOIN players AS submitter ON submitter.id = games.submitted_by
  LEFT JOIN players AS disputer ON disputer.id = games.dispute_by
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

// How many confirmed games the home page lists.
export const RECENT_RESULTS = 10;

// The league's latest confirmed games, newest first. Ids follow the order games were
// recorded, so walking games_status backwards from the newest needs no sort.
const RECENT_GAME_IDS = `SELECT id FROM games WHERE status = 'confirmed'
  ORDER BY id DESC LIMIT ${RECENT_RESULTS}`;

export const RECENT_RESULTS_SQL = `SELECT games.id, games.status, games.revision, games.score_a,
    games.score_b, games.played_at, submitter.display_name AS submitted_by,
    NULL AS disputed_by
  FROM games CROSS JOIN players AS submitter ON submitter.id = games.submitted_by
  WHERE games.status = 'confirmed'
  ORDER BY games.id DESC LIMIT ${RECENT_RESULTS}`;

// Everyone in those games. Confirmed games need no confirmation column.
export const RECENT_PLAYERS_SQL = `SELECT game_players.game_id, game_players.player_id,
    game_players.team, players.display_name, NULL AS confirmed_revision
  FROM game_players JOIN players ON players.id = game_players.player_id
  WHERE game_players.game_id IN (${RECENT_GAME_IDS})
  ORDER BY players.display_name_key, players.id`;

// How many of a player's games their page lists.
export const PLAYER_GAMES = 20;

// A player's latest games of any status, newest first (§3.7 "Player page"). A player's
// games pile up for good, and anyone can add to them by recording and withdrawing games
// that name them, so these walk game_players_player backwards from the newest, with no
// sort, and stop at 20. CROSS JOIN keeps that order. Each binds the player as ?1, and
// test/migrations.test.ts checks each plan.
const PLAYER_GAME_IDS = `SELECT game_id FROM game_players WHERE player_id = ?1
  ORDER BY game_id DESC LIMIT ${PLAYER_GAMES}`;

export const PLAYER_GAMES_SQL = `SELECT games.id, games.status, games.revision, games.score_a,
    games.score_b, games.played_at, submitter.display_name AS submitted_by,
    NULL AS disputed_by
  FROM game_players AS mine
  CROSS JOIN games ON games.id = mine.game_id
  CROSS JOIN players AS submitter ON submitter.id = games.submitted_by
  WHERE mine.player_id = ?1
  ORDER BY mine.game_id DESC LIMIT ${PLAYER_GAMES}`;

// Everyone in those games. The list shows each game's status, not who has confirmed it.
export const PLAYER_GAME_PLAYERS_SQL = `SELECT game_players.game_id, game_players.player_id,
    game_players.team, players.display_name, NULL AS confirmed_revision
  FROM game_players JOIN players ON players.id = game_players.player_id
  WHERE game_players.game_id IN (${PLAYER_GAME_IDS})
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

function chosenPlayers(input: GameInput): number[] {
  return SLOTS.map((slot) => input.slots[slot].playerId).filter((id): id is number => id !== null);
}

// The game's four players, their teams, points and sinks. `input` has been validated.
function insertLineup(sql: SqlStorage, gameId: number, input: GameInput): void {
  for (const slot of SLOTS) {
    const { playerId, points, sinks } = input.slots[slot];
    sql.exec(
      "INSERT INTO game_players (game_id, player_id, team, points, sinks) VALUES (?, ?, ?, ?, ?)",
      gameId,
      playerId,
      teamOf(slot),
      points,
      sinks,
    );
  }
}

// A player's confirmation of a revision. A player has one row per game: a newer revision
// replaces an older one (an imported game can carry one, §3.9; an edit deletes them all).
function recordConfirmation(
  sql: SqlStorage,
  gameId: number,
  playerId: number,
  revision: number,
  now: number,
): void {
  sql.exec(
    `INSERT INTO confirmations (game_id, player_id, revision, confirmed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (game_id, player_id)
       DO UPDATE SET revision = excluded.revision, confirmed_at = excluded.confirmed_at`,
    gameId,
    playerId,
    revision,
    now,
  );
}

// Records a game: pending at revision 1, in the current season under the current rules,
// with the submitter's own confirmation. The checks and the writes are one transaction.
export function submitGame(league: LeagueContext, actor: Actor, input: GameInput): SubmitResult {
  return league.storage.transactionSync((): SubmitResult => {
    const { sql } = league;
    const now = league.now();
    if (!sessionLive(sql, actor, now)) return SIGN_IN;
    // Expired games free their places under the cap.
    expireGames(sql, now);
    if (openGameCount(sql, actor.id) >= OPEN_GAME_CAP) {
      return { ok: false, status: 429, error: CAP_ERROR };
    }
    if (dailyCapReached(sql, actor.id, now)) {
      return { ok: false, status: 429, error: DAILY_CAP_ERROR };
    }
    const { id: rulesId, rules } = currentRules(sql);
    const result = validateGame(input, rules, {
      submitterId: actor.id,
      activeIds: activeAmong(sql, chosenPlayers(input)),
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
    insertLineup(sql, id, input);
    recordConfirmation(sql, id, actor.id, 1, now);
    countToday(sql, gameWrites(actor.id), now);
    return { ok: true, id };
  });
}

interface GameRow extends Record<string, SqlStorageValue> {
  id: number;
  status: GameStatus;
  revision: number;
  submitted_by: number;
}

function findGame(sql: SqlStorage, gameId: number): GameRow | null {
  return (
    sql
      .exec<GameRow>("SELECT id, status, revision, submitted_by FROM games WHERE id = ?", gameId)
      .toArray()[0] ?? null
  );
}

function playsIn(sql: SqlStorage, gameId: number, playerId: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM game_players WHERE game_id = ? AND player_id = ?", gameId, playerId)
      .toArray().length > 0
  );
}

export type GameRole = "participant" | "submitter";

// The game, if the player may act on it in this role: as one of its players, or as the one
// who recorded it (who is always one of them).
function gameFor(
  sql: SqlStorage,
  gameId: number | null,
  playerId: number,
  role: GameRole,
): { ok: true; game: GameRow } | { ok: false; status: 403 | 404; error: string } {
  const game = gameId === null ? null : findGame(sql, gameId);
  if (!game) return { ok: false, status: 404, error: NO_GAME };
  if (role === "submitter" && game.submitted_by !== playerId) {
    return { ok: false, status: 403, error: SUBMITTER_ONLY };
  }
  if (role === "participant" && !playsIn(sql, game.id, playerId)) {
    return { ok: false, status: 403, error: PLAYERS_ONLY };
  }
  return { ok: true, game };
}

// The route guard's check for participant and submitter routes (SPEC.md §3.4): null if the
// player may go on, else why not. Each action checks again inside its transaction, since
// an edit can change who plays while a request's body is still arriving.
export function gameAccess(
  sql: SqlStorage,
  gameId: number | null,
  playerId: number,
  role: GameRole,
): { status: 403 | 404; error: string } | null {
  const access = gameFor(sql, gameId, playerId, role);
  return access.ok ? null : access;
}

// Each action is one transaction: the session, expiry, the checks and the writes.
function gameAction(
  league: LeagueContext,
  actor: Actor,
  gameId: number,
  role: GameRole,
  act: (game: GameRow, now: number) => GameActionResult,
): GameActionResult {
  return league.storage.transactionSync((): GameActionResult => {
    const { sql } = league;
    const now = league.now();
    if (!sessionLive(sql, actor, now)) return SIGN_IN;
    expireGames(sql, now);
    const access = gameFor(sql, gameId, actor.id, role);
    return access.ok ? act(access.game, now) : access;
  });
}

function conflict(error: string): GameActionResult {
  return { ok: false, status: 409, error };
}

// Confirms the revision the player saw (§3.5 "Confirming"). Confirming again is no
// change. The fourth confirmation confirms the game, in the same transaction.
export function confirmGame(
  league: LeagueContext,
  actor: Actor,
  gameId: number,
  revision: number | null,
): GameActionResult {
  return gameAction(league, actor, gameId, "participant", (game, now) => {
    const { sql } = league;
    const mine = sql
      .exec<{ revision: number }>(
        "SELECT revision FROM confirmations WHERE game_id = ? AND player_id = ?",
        game.id,
        actor.id,
      )
      .toArray()[0];
    if (revision === game.revision && mine?.revision === game.revision) return { ok: true };
    if (game.status !== "pending") return conflict(NOT_PENDING[game.status]);
    if (revision !== game.revision) return conflict(STALE);

    recordConfirmation(sql, game.id, actor.id, game.revision, now);
    const { confirmed, players } = sql
      .exec<{ confirmed: number; players: number }>(
        `SELECT
           (SELECT COUNT(*) FROM confirmations WHERE game_id = ?1 AND revision = ?2) AS confirmed,
           (SELECT COUNT(*) FROM game_players WHERE game_id = ?1) AS players`,
        game.id,
        game.revision,
      )
      .one();
    if (confirmed === players) {
      sql.exec(
        "UPDATE games SET status = 'confirmed', confirmed_at = ? WHERE id = ?",
        now,
        game.id,
      );
    }
    return { ok: true };
  });
}

// Disputes the revision the player saw (§3.5 "Rejecting"), with an optional reason. The
// expiry isn't extended, and the confirmations stand until the submitter edits it.
export function rejectGame(
  league: LeagueContext,
  actor: Actor,
  gameId: number,
  revision: number | null,
  reason: string,
): GameActionResult {
  return gameAction(league, actor, gameId, "participant", (game) => {
    if (game.submitted_by === actor.id) {
      return { ok: false, status: 403, error: SUBMITTER_REJECTS };
    }
    if (game.status !== "pending") return conflict(NOT_PENDING[game.status]);
    if (revision !== game.revision) return conflict(STALE);
    const parsed = parseReason(reason);
    if (!parsed.ok) return { ok: false, status: 400, errors: [parsed.error] };
    league.sql.exec(
      "UPDATE games SET status = 'disputed', dispute_by = ?, dispute_reason = ? WHERE id = ?",
      actor.id,
      parsed.reason,
      game.id,
    );
    return { ok: true };
  });
}

// Replaces the game with the submitter's correction (§3.5 "Editing"), validated against
// the current rules: a new revision, pending again with only the submitter's
// confirmation, and another 7 days. played_at and the season stay.
export function editGame(
  league: LeagueContext,
  actor: Actor,
  gameId: number,
  revision: number | null,
  input: GameInput,
): GameActionResult {
  return gameAction(league, actor, gameId, "submitter", (game, now) => {
    const { sql } = league;
    const closed = closedReason(game.status);
    if (closed !== null) return conflict(closed);
    if (revision !== game.revision) return conflict(STALE);
    if (dailyCapReached(sql, actor.id, now)) {
      return { ok: false, status: 429, error: DAILY_CAP_ERROR };
    }
    const { id: rulesId, rules } = currentRules(sql);
    const result = validateGame(input, rules, {
      submitterId: actor.id,
      activeIds: activeAmong(sql, chosenPlayers(input)),
    });
    if (!result.ok) return { ok: false, status: 400, errors: result.errors };

    // Confirmations first: their foreign key refers to the game_players rows.
    sql.exec("DELETE FROM confirmations WHERE game_id = ?", game.id);
    sql.exec("DELETE FROM game_players WHERE game_id = ?", game.id);
    const next = game.revision + 1;
    sql.exec(
      `UPDATE games SET status = 'pending', revision = ?, rules_id = ?, score_a = ?,
         score_b = ?, winner = ?, dispute_by = NULL, dispute_reason = NULL, updated_at = ?,
         expires_at = ?
       WHERE id = ?`,
      next,
      rulesId,
      input.scoreA,
      input.scoreB,
      result.winner,
      now,
      now + GAME_TTL_MS,
      game.id,
    );
    insertLineup(sql, game.id, input);
    recordConfirmation(sql, game.id, actor.id, next, now);
    countToday(sql, gameWrites(actor.id), now);
    return { ok: true };
  });
}

// Takes back an open game (§3.5 "Withdrawing"). Its rows stay, as the record of it.
export function withdrawGame(
  league: LeagueContext,
  actor: Actor,
  gameId: number,
): GameActionResult {
  return gameAction(league, actor, gameId, "submitter", (game) => {
    const closed = closedReason(game.status);
    if (closed !== null) return conflict(closed);
    league.sql.exec("UPDATE games SET status = 'withdrawn' WHERE id = ?", game.id);
    return { ok: true };
  });
}

// The count of games waiting for the player, in the nav bar on every member page.
export function waitingCount(league: LeagueContext, playerId: number): number {
  expireGames(league.sql, league.now());
  return league.sql.exec<{ count: number }>(WAITING_COUNT_SQL, playerId).one().count;
}

export interface GameSummary {
  id: number;
  status: GameStatus;
  scoreA: number;
  scoreB: number;
  // Display names, alphabetically within each team.
  teamA: string[];
  teamB: string[];
  submittedBy: string;
  playedAt: number;
  // Who has yet to confirm the current revision.
  unconfirmed: string[];
  // Who disputed it, if it is disputed.
  disputedBy: string | null;
}

export interface OpenGames {
  // Pending games waiting for the player's confirmation, latest first.
  waiting: GameSummary[];
  // The player's other open games: confirmed by them or disputed, waiting for others.
  others: GameSummary[];
}

interface SummaryRow extends Record<string, SqlStorageValue> {
  id: number;
  status: GameStatus;
  revision: number;
  score_a: number;
  score_b: number;
  played_at: number;
  submitted_by: string;
  disputed_by: string | null;
}

interface ParticipantRow extends Record<string, SqlStorageValue> {
  game_id: number;
  player_id: number;
  team: string;
  display_name: string;
  confirmed_revision: number | null;
}

// Two queries, whatever the number of games: the games, then everyone in them.
function summaries(
  games: readonly SummaryRow[],
  participants: Iterable<ParticipantRow>,
): { game: SummaryRow; inGame: ParticipantRow[]; summary: GameSummary }[] {
  const byGame = new Map<number, ParticipantRow[]>();
  for (const row of participants) {
    byGame.set(row.game_id, [...(byGame.get(row.game_id) ?? []), row]);
  }
  return games.map((game) => {
    const inGame = byGame.get(game.id) ?? [];
    const names = (rows: ParticipantRow[]) => rows.map(({ display_name }) => display_name);
    return {
      game,
      inGame,
      summary: {
        id: game.id,
        status: game.status,
        scoreA: game.score_a,
        scoreB: game.score_b,
        teamA: names(inGame.filter(({ team }) => team === "A")),
        teamB: names(inGame.filter(({ team }) => team === "B")),
        submittedBy: game.submitted_by,
        playedAt: game.played_at,
        unconfirmed: names(inGame.filter((row) => row.confirmed_revision !== game.revision)),
        disputedBy: game.disputed_by,
      },
    };
  });
}

// The open games the player is in, for the home page: the ones waiting for them, and
// the rest.
export function openGamesFor(league: LeagueContext, playerId: number): OpenGames {
  const { sql } = league;
  expireGames(sql, league.now());
  const open: OpenGames = { waiting: [], others: [] };
  for (const { game, inGame, summary } of summaries(
    sql.exec<SummaryRow>(OPEN_GAMES_SQL, playerId).toArray(),
    sql.exec<ParticipantRow>(OPEN_GAME_PLAYERS_SQL, playerId),
  )) {
    const mine = inGame.find(({ player_id }) => player_id === playerId);
    const waiting =
      game.status === "pending" && mine !== undefined && mine.confirmed_revision !== game.revision;
    (waiting ? open.waiting : open.others).push(summary);
  }
  return open;
}

// The league's latest confirmed games, newest first, for the home page.
export function recentResults(sql: SqlStorage): GameSummary[] {
  return summaries(
    sql.exec<SummaryRow>(RECENT_RESULTS_SQL).toArray(),
    sql.exec<ParticipantRow>(RECENT_PLAYERS_SQL),
  ).map(({ summary }) => summary);
}

// A player's latest games, every status, newest first, for their page. Expiry has run.
export function playerGames(sql: SqlStorage, playerId: number): GameSummary[] {
  return summaries(
    sql.exec<SummaryRow>(PLAYER_GAMES_SQL, playerId).toArray(),
    sql.exec<ParticipantRow>(PLAYER_GAME_PLAYERS_SQL, playerId),
  ).map(({ summary }) => summary);
}

export interface GamePlayer {
  id: number;
  name: string;
  team: Team;
  points: number;
  sinks: number;
  // Whether they confirmed the current revision.
  confirmed: boolean;
}

// A game as its page shows it (§3.8 "/games/:id").
export interface GameDetail {
  id: number;
  status: GameStatus;
  revision: number;
  scoreA: number;
  scoreB: number;
  winner: Team;
  submitter: { id: number; name: string };
  playedAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  // The rules it was recorded (or last edited) under; null if this version can't read them.
  rules: Rules | null;
  dispute: { by: string; reason: string | null } | null;
  // Who voided it, when and why, if it is voided (S12).
  voided: { by: string; at: number; reason: string } | null;
  // Team A, then team B, each alphabetically.
  players: GamePlayer[];
}

interface DetailRow extends Record<string, SqlStorageValue> {
  id: number;
  status: GameStatus;
  revision: number;
  score_a: number;
  score_b: number;
  winner: Team;
  submitted_by: number;
  submitter_name: string;
  played_at: number;
  expires_at: number;
  confirmed_at: number | null;
  rules_id: number;
  dispute_reason: string | null;
  disputer_name: string | null;
  voided_at: number | null;
  void_reason: string | null;
  voider_name: string | null;
}

interface DetailPlayerRow extends Record<string, SqlStorageValue> {
  player_id: number;
  display_name: string;
  team: Team;
  points: number;
  sinks: number;
  confirmed_revision: number | null;
}

// Any member may read any game. Expiry runs first, as before any read of games.
export function gameDetail(league: LeagueContext, gameId: number): GameDetail | null {
  const { sql } = league;
  expireGames(sql, league.now());
  const game = sql
    .exec<DetailRow>(
      `SELECT games.id, games.status, games.revision, games.score_a, games.score_b,
         games.winner, games.submitted_by, submitter.display_name AS submitter_name,
         games.played_at, games.expires_at, games.confirmed_at, games.rules_id,
         games.dispute_reason, disputer.display_name AS disputer_name, games.voided_at,
         games.void_reason, voider.display_name AS voider_name
       FROM games
       JOIN players AS submitter ON submitter.id = games.submitted_by
       LEFT JOIN players AS disputer ON disputer.id = games.dispute_by
       LEFT JOIN players AS voider ON voider.id = games.voided_by
       WHERE games.id = ?`,
      gameId,
    )
    .toArray()[0];
  if (!game) return null;
  const rulesRow = sql
    .exec<RulesRow>(`SELECT ${RULES_COLUMNS} FROM rules WHERE id = ?`, game.rules_id)
    .toArray()[0];
  const players = sql
    .exec<DetailPlayerRow>(
      `SELECT game_players.player_id, players.display_name, game_players.team,
         game_players.points, game_players.sinks, confirmations.revision AS confirmed_revision
       FROM game_players
       JOIN players ON players.id = game_players.player_id
       LEFT JOIN confirmations ON confirmations.game_id = game_players.game_id
         AND confirmations.player_id = game_players.player_id
       WHERE game_players.game_id = ?
       ORDER BY game_players.team, players.display_name_key, players.id`,
      gameId,
    )
    .toArray();
  return {
    id: game.id,
    status: game.status,
    revision: game.revision,
    scoreA: game.score_a,
    scoreB: game.score_b,
    winner: game.winner,
    submitter: { id: game.submitted_by, name: game.submitter_name },
    playedAt: game.played_at,
    expiresAt: game.expires_at,
    confirmedAt: game.confirmed_at,
    rules: rulesRow ? readRules(rulesRow) : null,
    dispute:
      game.status === "disputed" && game.disputer_name !== null
        ? { by: game.disputer_name, reason: game.dispute_reason }
        : null,
    // Migration 8's CHECK sets all three on a voided game, and none on any other.
    voided:
      game.status === "voided" &&
      game.voider_name !== null &&
      game.voided_at !== null &&
      game.void_reason !== null
        ? { by: game.voider_name, at: game.voided_at, reason: game.void_reason }
        : null,
    players: players.map((row) => ({
      id: row.player_id,
      name: row.display_name,
      team: row.team,
      points: row.points,
      sinks: row.sinks,
      confirmed: row.confirmed_revision === game.revision,
    })),
  };
}
