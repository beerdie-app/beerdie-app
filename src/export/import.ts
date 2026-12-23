// The import (SPEC.md §3.9, S15): an export, uploaded during setup on a fresh instance,
// checked row by row and written in one transaction with the original ids. The file is
// untrusted input (§4, trust boundary 6), so it is checked against everything the app
// itself guarantees of the rows it writes, not only what the schema enforces: a row the
// database would refuse is refused here first, with a message rather than a 500, and so is
// a row the database would take but a page would then fail on, or that breaks an invariant
// the queries rely on. Checking writes nothing; writeImport runs only on a file that passed.
import { ANONYMIZED_VOID_REASON } from "../admin/players";
import { randomBytes, sha256 } from "../auth/webauthn";
import { GAME_TTL_MS, OPEN_GAME_CAP } from "../games/service";
import { parseReason, validateRules } from "../games/validate";
import { displayNameKey, parseDisplayName } from "../players";
import { ALL_TIME_NAME, parseSeasonName } from "../seasons";
import { EXPORT_FORMAT, EXPORT_VERSION, EXPORTED_TABLES, type ExportedTable } from "./export";

// §3.13 #17: the largest file an import takes, as the export wrote it.
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_TOO_LARGE = "The export is over 5 MB, the most an import takes.";
export const IMPORT_NOT_FRESH =
  "This league already has players: an export can only be imported on a fresh instance.";
export const NO_IMPORTER = "no active player in the export has that display name";

// The rows an import may write (decided with the user, 2026-12-23). The free plan stops every
// write in the league for the rest of the UTC day at 100,000 rows written, so a larger import
// would fail partway, roll back and use up the day, and fail again the next. It counts what
// the first reads after it write too (IMPORT_FIRST_READ_COSTS), and leaves room for setup's
// own rows and the day's games.
export const IMPORT_ROW_BUDGET = 90_000;
// What Cloudflare meters for each row inserted: the row and an entry in each of its table's
// indexes. Measured by "the import writes the rows it counts" (test/import.test.ts).
// - players: display_name and webauthn_user_id are UNIQUE, and players_display_name_key.
// - games: games_status and games_submitted_by.
// - game_players: its primary key and game_players_player.
// - confirmations: its primary key.
export const IMPORT_ROW_COSTS: Record<ExportedTable, number> = {
  players: 4,
  rules: 1,
  seasons: 1,
  games: 3,
  game_players: 3,
  confirmations: 2,
  audit_log: 1,
};
// What the first reads after an import write, metered the same way (found by S15's security
// review), and measured by "the import counts what the first reads after it write":
// - expiry: a member page expires every open game past its week at once (EXPIRE_SQL). So an
//   open game counts once, whenever it expires: the row and its games_status entry.
// - period and history: the first view of the standings keeps a pass (keep(), in
//   src/stats/standings.ts): a stats_cache row per period, all time and each season (its
//   row and its primary key), and a history_cache row per player with a confirmed game.
export const IMPORT_FIRST_READ_COSTS = { expiry: 3, period: 2, history: 1 } as const;

// The most seasons an import takes (S15's security review; SPEC.md §3.13 #23). Each season
// adds a row to every pass over the games and an option to every picker, for good, which is
// why the app starts at most one a day (SEASONS_PER_DAY). A file isn't held to that day by
// day, since its times can be anything up to now. At 100, a pass keeps 101 periods: about
// 200 rows written, ten games' worth. A league that starts a season a term would take
// decades to get there.
export const IMPORT_SEASON_CAP = 100;

const TABLES = Object.keys(EXPORTED_TABLES) as ExportedTable[];
const FILE_KEYS = ["format", "version", "exported_at", ...TABLES];
const MAX_ID = Number.MAX_SAFE_INTEGER;

const NOT_AN_EXPORT = "This file isn't a beerdie-app export.";
const WRONG_VERSION = "This export's version isn't one this instance can read.";
const WRONG_FIELDS = `The export's fields aren't those of a version ${EXPORT_VERSION} export.`;

export type ImportValue = string | number | null;
export type ImportRow = Record<string, ImportValue>;
export type ImportRows = Record<ExportedTable, ImportRow[]>;
export type ParsedImport = { ok: true; rows: ImportRows } | { ok: false; error: string };

class Refusal extends Error {}

function refuse(message: string): never {
  throw new Refusal(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function isId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isWhole(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

// 90000 as 90,000.
function grouped(count: number): string {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// The checks on one row's columns. Each names the table, the row's place in the file
// (counted from 1) and the column, never a value from the file but a number or an id the
// check has already found to be one.
function columnsOf(table: ExportedTable, index: number, row: Record<string, unknown>, now: number) {
  const where = `${table} row ${index + 1}`;
  const read = {
    where,
    id(column: string): number {
      const value = row[column];
      if (!isId(value)) refuse(`${where}: ${column} must be a whole number from 1 to ${MAX_ID}`);
      return value;
    },
    // The row's own id, which no earlier row of the table has.
    key(seen: Set<number>): number {
      const id = read.id("id");
      if (seen.has(id)) refuse(`${where}: id ${id} is used by an earlier row`);
      seen.add(id);
      return id;
    },
    ref(column: string, ids: ReadonlySet<number>, target: ExportedTable): number {
      const id = read.id(column);
      if (!ids.has(id)) refuse(`${where}: ${column} ${id} names no row in ${target}`);
      return id;
    },
    optionalRef(column: string, ids: ReadonlySet<number>, target: ExportedTable): number | null {
      return row[column] === null ? null : read.ref(column, ids, target);
    },
    time(column: string): number {
      const value = row[column];
      if (!isWhole(value, 0, now)) {
        refuse(`${where}: ${column} must be a time in ms from 0 to the import time`);
      }
      return value;
    },
    optionalTime(column: string): number | null {
      return row[column] === null ? null : read.time(column);
    },
    whole(column: string, min: number, max: number): number {
      const value = row[column];
      if (!isWhole(value, min, max)) {
        refuse(`${where}: ${column} must be a whole number from ${min} to ${max}`);
      }
      return value;
    },
    flag(column: string): 0 | 1 {
      const value = row[column];
      if (value !== 0 && value !== 1) refuse(`${where}: ${column} must be 0 or 1`);
      return value;
    },
    oneOf<const T extends string>(column: string, values: readonly T[]): T {
      const value = row[column];
      if (!(values as readonly unknown[]).includes(value)) {
        refuse(`${where}: ${column} must be one of ${values.join(", ")}`);
      }
      return value as T;
    },
  };
  return read;
}

// The rows of each table, each with exactly its exported columns, still unchecked.
function tablesOf(file: Record<string, unknown>): Record<ExportedTable, Record<string, unknown>[]> {
  const tables = {} as Record<ExportedTable, Record<string, unknown>[]>;
  for (const table of TABLES) {
    const rows = file[table];
    if (!Array.isArray(rows)) refuse(`${table} must be a list of rows.`);
    const { columns } = EXPORTED_TABLES[table];
    rows.forEach((row: unknown, index) => {
      if (!isRecord(row) || !hasExactly(row, columns)) {
        refuse(
          `${table} row ${index + 1}: its columns aren't those of a version ${EXPORT_VERSION} export`,
        );
      }
    });
    tables[table] = rows as Record<string, unknown>[];
  }
  return tables;
}

// An anonymized player's name, which only anonymizing writes (anonymousName,
// src/admin/players.ts): "Former player N", where N is the player's id, and a suffix from (2)
// on when another name had that key. Its id can make it longer than a display name may be,
// but nothing else can: the suffix counts names that were taken, and stays a safe integer
// (S15's security review). Anonymizing can't rename an anonymized player afterwards.
function anonymizedName(name: string, id: number): boolean {
  const base = `Former player ${id}`;
  if (name === base) return true;
  const suffix = name.startsWith(base)
    ? /^ \(([1-9][0-9]*)\)$/.exec(name.slice(base.length))
    : null;
  return suffix !== null && isWhole(Number(suffix[1]), 2, MAX_ID);
}

interface CheckedPlayers {
  ids: Set<number>;
  anonymized: Set<number>;
}

function checkPlayers(rows: Record<string, unknown>[], now: number): CheckedPlayers {
  const ids = new Set<number>();
  const anonymous = new Set<number>();
  const keys = new Set<string>();
  let active = 0;
  rows.forEach((row, index) => {
    const read = columnsOf("players", index, row, now);
    const { where } = read;
    const id = read.key(ids);
    const admin = read.flag("is_admin");
    const status = read.oneOf("status", ["active", "removed"]);
    const anonymized = read.flag("anonymized");
    read.time("created_at");
    const removedAt = read.optionalTime("removed_at");
    if ((removedAt !== null) !== (status === "removed")) {
      refuse(`${where}: removed_at must be set exactly when the player is removed`);
    }
    if (status === "removed" && admin === 1) refuse(`${where}: a removed player can't be an admin`);
    if (anonymized === 1 && status !== "removed") {
      refuse(`${where}: only a removed player can be anonymized`);
    }
    const name = row.display_name;
    const stored =
      typeof name === "string" &&
      (anonymized === 1 ? anonymizedName(name, id) : parseDisplayName(name) === name);
    if (!stored) refuse(`${where}: display_name isn't a display name as the app stores it`);
    const key = displayNameKey(name);
    if (row.display_name_key !== key) {
      refuse(`${where}: display_name_key isn't the key of display_name`);
    }
    if (keys.has(key)) refuse(`${where}: display_name_key is the same as an earlier player's`);
    keys.add(key);
    if (anonymized === 1) anonymous.add(id);
    if (status === "active") active++;
  });
  if (active === 0) refuse("The export has no active player to import as.");
  return { ids, anonymized: anonymous };
}

function checkRules(
  rows: Record<string, unknown>[],
  players: ReadonlySet<number>,
  now: number,
): Set<number> {
  const ids = new Set<number>();
  rows.forEach((row, index) => {
    const read = columnsOf("rules", index, row, now);
    read.key(ids);
    read.ref("created_by", players, "players");
    read.time("created_at");
    // As validateRules accepts them and the app stores them: points per sink only when
    // sinks score points (S7's note: ('points', NULL) passes migration 2's CHECK).
    const { target, win_by, sink_rule, sink_points } = row;
    const typed =
      typeof target === "number" &&
      typeof win_by === "number" &&
      typeof sink_rule === "string" &&
      (sink_points === null || typeof sink_points === "number");
    const checked = typed
      ? validateRules({
          target,
          winBy: win_by,
          sinkRule: sink_rule,
          sinkPoints: sink_points ?? Number.NaN,
        })
      : null;
    const stored =
      checked?.ok === true &&
      (checked.rules.sinkRule === "points"
        ? sink_points === checked.rules.sinkPoints
        : sink_points === null);
    if (!stored) refuse(`${read.where}: these aren't rules the app can apply`);
  });
  if (ids.size === 0) {
    refuse("The export has no rules: the game form needs the league's current rules.");
  }
  return ids;
}

// Seasons as startSeason writes them (src/admin/seasons.ts, S11's note): it is the only other
// writer of seasons rows, and the import writes them directly.
function checkSeasons(
  rows: Record<string, unknown>[],
  players: ReadonlySet<number>,
  now: number,
): Set<number> {
  const ids = new Set<number>();
  const keys = new Set<string>();
  rows.forEach((row, index) => {
    const read = columnsOf("seasons", index, row, now);
    const { where } = read;
    read.key(ids);
    const parsed = parseSeasonName(row.name);
    if (!parsed.ok && parsed.error === ALL_TIME_NAME) {
      refuse(`${where}: name can't be “All time”, the picker's name for every season together`);
    }
    if (!parsed.ok || parsed.name !== row.name) {
      refuse(`${where}: name isn't a season name as the app stores it`);
    }
    const key = displayNameKey(parsed.name);
    if (keys.has(key)) refuse(`${where}: name is the same as an earlier season's`);
    keys.add(key);
    read.time("started_at");
    read.ref("started_by", players, "players");
  });
  if (ids.size === 0) refuse("The export has no season: the league needs at least one.");
  if (ids.size > IMPORT_SEASON_CAP) {
    refuse(
      `The export has ${grouped(ids.size)} seasons, more than the ${IMPORT_SEASON_CAP} an import may: each adds a row to every pass over the games, for good.`,
    );
  }
  return ids;
}

const STATUSES = ["pending", "disputed", "confirmed", "expired", "withdrawn", "voided"] as const;
const TEAMS = ["A", "B"] as const;

interface CheckedGame {
  index: number;
  status: (typeof STATUSES)[number];
  revision: number;
  submittedBy: number;
}

// A reason as parseReason stores it: unchanged by it, so a reason the app wrote comes back
// as it was, and one with a control or bidi character, or untrimmed, is refused (S8's note).
// A void's must show something (S12's note).
function storedReason(value: unknown, required: boolean): boolean {
  if (typeof value !== "string") return false;
  const parsed = parseReason(value, { required });
  return parsed.ok && parsed.reason === value;
}

function checkGames(
  rows: Record<string, unknown>[],
  refs: {
    players: ReadonlySet<number>;
    anonymized: ReadonlySet<number>;
    seasons: ReadonlySet<number>;
    rules: ReadonlySet<number>;
  },
  now: number,
): Map<number, CheckedGame> {
  const games = new Map<number, CheckedGame>();
  const ids = new Set<number>();
  const open = new Map<number, number>();
  rows.forEach((row, index) => {
    const read = columnsOf("games", index, row, now);
    const { where } = read;
    const id = read.key(ids);
    const status = read.oneOf("status", STATUSES);
    const revision = read.whole("revision", 1, MAX_ID);
    const submittedBy = read.ref("submitted_by", refs.players, "players");
    read.ref("season_id", refs.seasons, "seasons");
    read.ref("rules_id", refs.rules, "rules");
    read.time("played_at");
    const updatedAt = read.time("updated_at");
    // The one timestamp the app doesn't take from its clock as it is: a week on from the
    // last change (§3.5), so never past what a page can show.
    if (row.expires_at !== updatedAt + GAME_TTL_MS) {
      refuse(`${where}: expires_at must be updated_at plus 7 days`);
    }
    read.whole("score_a", 0, 99);
    read.whole("score_b", 0, 99);
    read.oneOf("winner", TEAMS);
    const disputeBy = read.optionalRef("dispute_by", refs.players, "players");
    const confirmedAt = read.optionalTime("confirmed_at");
    const voidedBy = read.optionalRef("voided_by", refs.players, "players");
    const voidedAt = read.optionalTime("voided_at");

    // The lifecycle (§3.5, migration 8): what each status has, and nothing it doesn't.
    const closed = status === "confirmed" || status === "voided";
    if ((confirmedAt !== null) !== closed) {
      refuse(`${where}: confirmed_at must be set exactly when the game is confirmed or voided`);
    }
    const voided = status === "voided";
    if ([voidedBy, voidedAt, row.void_reason].some((value) => (value !== null) !== voided)) {
      refuse(
        `${where}: voided_by, voided_at and void_reason must be set exactly when the game is voided`,
      );
    }
    if (status === "disputed" && disputeBy === null) {
      refuse(`${where}: a disputed game has dispute_by`);
    }
    // A dispute outlives only a withdrawal or an expiry: an edit clears it, and only a
    // pending game is confirmed. Anonymizing relies on that (S9's note).
    const disputable = status === "disputed" || status === "withdrawn" || status === "expired";
    if ((disputeBy !== null || row.dispute_reason !== null) && !disputable) {
      refuse(
        `${where}: only a disputed, withdrawn or expired game has dispute_by or dispute_reason`,
      );
    }
    if (row.dispute_reason !== null) {
      if (disputeBy === null) refuse(`${where}: dispute_reason needs dispute_by`);
      if (!storedReason(row.dispute_reason, false)) {
        refuse(`${where}: dispute_reason isn't a reason as the app stores it`);
      }
    }
    if (voided && !storedReason(row.void_reason, true)) {
      refuse(`${where}: void_reason isn't a reason as the app stores it`);
    }
    // Anonymizing removes the reasons a player wrote, their own words (anonymizePlayer), and
    // can't run again on a player already anonymized (S15's security review).
    if (disputeBy !== null && refs.anonymized.has(disputeBy) && row.dispute_reason !== null) {
      refuse(`${where}: dispute_by is an anonymized player, so dispute_reason must be empty`);
    }
    if (
      voidedBy !== null &&
      refs.anonymized.has(voidedBy) &&
      row.void_reason !== ANONYMIZED_VOID_REASON
    ) {
      refuse(
        `${where}: voided_by is an anonymized player, so void_reason must be “${ANONYMIZED_VOID_REASON}”`,
      );
    }
    // Every member page reads the open games, which the app caps per submitter.
    if (status === "pending" || status === "disputed") {
      const count = (open.get(submittedBy) ?? 0) + 1;
      if (count > OPEN_GAME_CAP) {
        refuse(`${where}: submitted_by ${submittedBy} has more than ${OPEN_GAME_CAP} open games`);
      }
      open.set(submittedBy, count);
    }
    games.set(id, { index, status, revision, submittedBy });
  });
  return games;
}

// Each game's players, by team. Then each game has two a side and its submitter among them:
// migration 9's triggers check a game becoming confirmed, not a confirmed row written before
// its players, so the import checks every lineup itself (S9's note).
function checkLineups(
  rows: Record<string, unknown>[],
  games: ReadonlyMap<number, CheckedGame>,
  players: ReadonlySet<number>,
  now: number,
): Map<number, Map<number, string>> {
  const gameIds = new Set(games.keys());
  const lineups = new Map<number, Map<number, string>>();
  rows.forEach((row, index) => {
    const read = columnsOf("game_players", index, row, now);
    const gameId = read.ref("game_id", gameIds, "games");
    const playerId = read.ref("player_id", players, "players");
    const lineup = lineups.get(gameId) ?? new Map<number, string>();
    if (lineup.has(playerId)) {
      refuse(`${read.where}: game ${gameId} already lists player ${playerId}`);
    }
    lineup.set(playerId, read.oneOf("team", TEAMS));
    lineups.set(gameId, lineup);
    read.whole("points", 0, 99);
    read.whole("sinks", 0, 9);
  });
  for (const [id, game] of games) {
    const lineup = lineups.get(id) ?? new Map<number, string>();
    const teams = [...lineup.values()];
    const where = `games row ${game.index + 1}`;
    if (
      lineup.size !== 4 ||
      teams.filter((team) => team === "A").length !== 2 ||
      teams.filter((team) => team === "B").length !== 2
    ) {
      refuse(`${where}: a game has four players in game_players, two a side`);
    }
    if (!lineup.has(game.submittedBy)) {
      refuse(`${where}: submitted_by must be one of the game's players`);
    }
  }
  return lineups;
}

// Confirmations by the game's players, of revisions it has had. Every player has confirmed
// the current revision exactly when the game is confirmed or voided (S8's note): a confirmed
// game without them would count in standings, and an open game with them could never be
// confirmed, since a repeat confirmation changes nothing.
function checkConfirmations(
  rows: Record<string, unknown>[],
  games: ReadonlyMap<number, CheckedGame>,
  lineups: ReadonlyMap<number, ReadonlyMap<number, string>>,
  now: number,
): void {
  const current = new Map<number, number>();
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const read = columnsOf("confirmations", index, row, now);
    const { where } = read;
    const gameId = read.id("game_id");
    const playerId = read.id("player_id");
    const game = games.get(gameId);
    if (!game || !lineups.get(gameId)?.has(playerId)) {
      refuse(`${where}: player ${playerId} isn't one of game ${gameId}'s players`);
    }
    const pair = `${gameId}:${playerId}`;
    if (seen.has(pair)) {
      refuse(`${where}: game ${gameId} already has player ${playerId}'s confirmation`);
    }
    seen.add(pair);
    const revision = row.revision;
    if (!isWhole(revision, 1, game.revision)) {
      refuse(`${where}: revision must be a whole number from 1 to the game's revision`);
    }
    if (revision === game.revision) current.set(gameId, (current.get(gameId) ?? 0) + 1);
    read.time("confirmed_at");
  });
  for (const [id, game] of games) {
    const everyone = current.get(id) === 4;
    const closed = game.status === "confirmed" || game.status === "voided";
    const where = `games row ${game.index + 1}`;
    if (closed && !everyone) {
      refuse(`${where}: a ${game.status} game has every player's confirmation of its revision`);
    }
    if (!closed && everyone) {
      refuse(
        `${where}: a ${game.status} game can't have every player's confirmation of its revision`,
      );
    }
  }
}

// Each action the app records and the kind of row its target names (src/admin/audit.ts).
const AUDIT_TARGETS: Record<string, "player" | "invite" | "rules" | "season" | "game"> = {
  "invite.create": "invite",
  "invite.revoke": "invite",
  "player.promote": "player",
  "player.demote": "player",
  "player.remove": "player",
  "player.anonymize": "player",
  "player.reenrolled": "player",
  "admin.recover": "player",
  "rules.change": "rules",
  "season.start": "season",
  "game.void": "game",
};

// The detail as recordAudit writes it (src/admin/audit.ts), byte for byte: a removal records
// whether it anonymized, and every other action records nothing. So it stays short, and
// never holds a name (S15's security review).
function storedDetail(action: string, value: unknown): boolean {
  if (action === "player.remove") {
    return value === '{"anonymized":true}' || value === '{"anonymized":false}';
  }
  return value === "{}";
}

function checkAudit(
  rows: Record<string, unknown>[],
  refs: Record<"player" | "rules" | "season" | "game", ReadonlySet<number>>,
  now: number,
): void {
  const ids = new Set<number>();
  rows.forEach((row, index) => {
    const read = columnsOf("audit_log", index, row, now);
    const { where } = read;
    read.key(ids);
    read.time("at");
    const actor = read.optionalRef("actor_id", refs.player, "players");
    const action = typeof row.action === "string" ? row.action : "";
    const kind = Object.hasOwn(AUDIT_TARGETS, action) ? AUDIT_TARGETS[action] : undefined;
    if (!kind) refuse(`${where}: action isn't one the app records`);
    const target = typeof row.target === "string" ? row.target : "";
    const id = Number(new RegExp(`^${kind}:([1-9][0-9]*)$`).exec(target)?.[1]);
    if (!isId(id)) refuse(`${where}: target must be ${kind}:<id> for ${action}`);
    // Invites are never exported, so an invite target names no row after an import; the
    // audit page shows it as it is (S7's note).
    if (kind !== "invite" && !refs[kind].has(id)) {
      refuse(`${where}: target ${kind}:${id} names no row in the export`);
    }
    // A recovery is the setup-token holder's, not a player's.
    if ((actor === null) !== (action === "admin.recover")) {
      refuse(`${where}: actor_id must be empty exactly for admin.recover`);
    }
    if (!storedDetail(action, row.detail)) {
      refuse(`${where}: detail isn't what the app records for ${action}`);
    }
  });
}

// What writeImport will write, and the first reads after it, in rows as Cloudflare meters
// them.
export function importRowsWritten(rows: ImportRows): number {
  const inserts = TABLES.reduce(
    (sum, table) => sum + IMPORT_ROW_COSTS[table] * rows[table].length,
    0,
  );
  const open = rows.games.filter(({ status }) => status === "pending" || status === "disputed");
  const confirmed = new Set(
    rows.games.filter(({ status }) => status === "confirmed").map(({ id }) => id),
  );
  const ranked = new Set(
    rows.game_players
      .filter(({ game_id }) => confirmed.has(game_id))
      .map(({ player_id }) => player_id),
  );
  const costs = IMPORT_FIRST_READ_COSTS;
  return (
    inserts +
    open.length * costs.expiry +
    (rows.seasons.length + 1) * costs.period +
    ranked.size * costs.history
  );
}

function check(file: unknown, now: number): ImportRows {
  if (!isRecord(file) || file.format !== EXPORT_FORMAT) refuse(NOT_AN_EXPORT);
  const { version } = file;
  if (Number.isSafeInteger(version) && (version as number) > EXPORT_VERSION) {
    refuse(
      `This export is from a newer version of beerdie-app (export version ${version}). Update this instance first.`,
    );
  }
  if (version !== EXPORT_VERSION) refuse(WRONG_VERSION);
  if (!hasExactly(file, FILE_KEYS)) refuse(WRONG_FIELDS);
  if (!isWhole(file.exported_at, 0, now)) {
    refuse("exported_at must be a time in ms from 0 to the import time");
  }
  const tables = tablesOf(file);
  const { ids: players, anonymized } = checkPlayers(tables.players, now);
  const rules = checkRules(tables.rules, players, now);
  const seasons = checkSeasons(tables.seasons, players, now);
  const games = checkGames(tables.games, { players, anonymized, seasons, rules }, now);
  const lineups = checkLineups(tables.game_players, games, players, now);
  checkConfirmations(tables.confirmations, games, lineups, now);
  checkAudit(
    tables.audit_log,
    { player: players, rules, season: seasons, game: new Set(games.keys()) },
    now,
  );
  // Every column of every row has passed a check above that allows only text, a number or
  // null.
  const rows = tables as ImportRows;
  const written = importRowsWritten(rows);
  if (written > IMPORT_ROW_BUDGET) {
    refuse(
      `Importing this export would write ${grouped(written)} rows, more than the ${grouped(IMPORT_ROW_BUDGET)} an import may: the free plan stops writes for the day at 100,000.`,
    );
  }
  return rows;
}

// The file checked against what the app writes, at `now`, the import time. Pure: no SQL.
export function parseImport(file: unknown, now: number): ParsedImport {
  try {
    return { ok: true, rows: check(file, now) };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, error: error.message };
    throw error;
  }
}

export type HashedImport =
  | { ok: true; hash: Uint8Array }
  | { ok: false; status: 413; error: string };

// The uploaded file's size as the export wrote it (it arrives parsed, inside the request's
// JSON, and serializes back to the same bytes), and the SHA-256 that ties the two setup steps
// to one file. Cheap next to parseImport, so the second step runs this alone before its
// challenge is found.
export async function hashImport(file: unknown): Promise<HashedImport> {
  const bytes = new TextEncoder().encode(JSON.stringify(file) ?? "");
  if (bytes.byteLength > IMPORT_MAX_BYTES) {
    return { ok: false, status: 413, error: IMPORT_TOO_LARGE };
  }
  return { ok: true, hash: await sha256(bytes) };
}

export type ReadImport =
  | { ok: true; rows: ImportRows; hash: Uint8Array }
  | { ok: false; status: 400 | 413; error: string };

// The first step's file: its size and hash (hashImport), and its rows checked.
export async function readImport(file: unknown, now: number): Promise<ReadImport> {
  const hashed = await hashImport(file);
  if (!hashed.ok) return hashed;
  const parsed = parseImport(file, now);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  return { ok: true, rows: parsed.rows, hash: hashed.hash };
}

// The active player whose name has this key: the importer names themselves, as recovery does.
export function importerByName(
  rows: ImportRows,
  name: string,
): { id: number; displayName: string } | null {
  const key = displayNameKey(name);
  const player = rows.players.find(
    (row) => row.status === "active" && row.display_name_key === key,
  );
  return player ? { id: Number(player.id), displayName: String(player.display_name) } : null;
}

// Writes a checked file, in foreign-key order and with the original ids. Synchronous, for the
// transactionSync it belongs to: one that fails partway leaves nothing. Each game's row goes
// in before its players, with no OR REPLACE and no rowid, as migration 9's triggers require.
// Nothing is written to stats_cache or history_cache: inserting confirmed games clears them,
// which on a fresh instance writes nothing. Every player gets a new user handle (handles are
// never exported); the importer gets the one their passkey was made with, and admin rights.
export function writeImport(
  sql: SqlStorage,
  rows: ImportRows,
  importer: { importerId: number; importerHandle: Uint8Array },
): void {
  for (const table of TABLES) {
    const { columns } = EXPORTED_TABLES[table];
    const names: string[] = [...columns];
    if (table === "players") names.push("webauthn_user_id");
    // Table and column names are the constants in EXPORTED_TABLES: nothing from the file
    // reaches the SQL text.
    const statement = `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
    for (const row of rows[table]) {
      const values: (ImportValue | Uint8Array)[] = columns.map((column) => row[column] ?? null);
      if (table === "players") {
        const isImporter = row.id === importer.importerId;
        if (isImporter) values[(columns as readonly string[]).indexOf("is_admin")] = 1;
        values.push(isImporter ? importer.importerHandle : randomBytes(16));
      }
      sql.exec(statement, ...values);
    }
  }
}
