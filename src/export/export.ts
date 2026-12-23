// The export (SPEC.md §3.9): the league as a versioned JSON file an admin downloads, which
// S15's import reads during setup on a fresh instance. It holds names and results, never a
// credential (§4, trust boundary 5): no passkey, session, invite, challenge, rate limit,
// meta or setup token, no derived cache, no schema version, and no player's WebAuthn user
// handle.
import { type Actor, ADMINS_ONLY, type AdminResult, isAdmin } from "../admin/access";
import { countToday, usedToday } from "../auth/rate-limit";
import { expireGames } from "../games/service";
import type { LeagueContext } from "../http/context";

export const EXPORT_FORMAT = "beerdie-export";
export const EXPORT_VERSION = 1;

// Every exported table and its columns, named one by one and in the order the file lists
// them: a column a later migration adds stays out of the file until it is named here, so a
// new secret can't leave by default. Every column of each table is here but
// players.webauthn_user_id, the user handle. Rows go out as stored, in key order, so an
// export, imported and exported again, is the same file apart from exported_at.
export const EXPORTED_TABLES = {
  players: {
    columns: [
      "id",
      "display_name",
      "display_name_key",
      "is_admin",
      "status",
      "anonymized",
      "created_at",
      "removed_at",
    ],
    order: "id",
  },
  rules: {
    columns: ["id", "target", "win_by", "sink_rule", "sink_points", "created_by", "created_at"],
    order: "id",
  },
  seasons: { columns: ["id", "name", "started_at", "started_by"], order: "id" },
  games: {
    columns: [
      "id",
      "status",
      "revision",
      "submitted_by",
      "season_id",
      "rules_id",
      "played_at",
      "updated_at",
      "expires_at",
      "score_a",
      "score_b",
      "winner",
      "dispute_by",
      "dispute_reason",
      "confirmed_at",
      "voided_by",
      "voided_at",
      "void_reason",
    ],
    order: "id",
  },
  game_players: {
    columns: ["game_id", "player_id", "team", "points", "sinks"],
    order: "game_id, player_id",
  },
  confirmations: {
    columns: ["game_id", "player_id", "revision", "confirmed_at"],
    order: "game_id, player_id",
  },
  // `detail` stays the JSON text it is stored as: facts, never a name (§3.3).
  audit_log: { columns: ["id", "at", "actor_id", "action", "target", "detail"], order: "id" },
} as const satisfies Record<string, { columns: readonly string[]; order: string }>;

export type ExportedTable = keyof typeof EXPORTED_TABLES;
type Row = Record<string, SqlStorageValue>;

export type LeagueExport = {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exported_at: number;
} & Record<ExportedTable, Row[]>;

// Exports the league may make in a UTC day (decided with the user, 2026-12-23). Each one
// reads every player, game, game player, confirmation and audit row, so a scripted admin
// session could otherwise use up the free plan's daily rows read, which stops every query
// in the league until midnight UTC. League-wide rather than per admin, as voids and season
// starts are, since an admin can promote others. Counted only when an export succeeds.
export const EXPORTS_PER_DAY = 3;
export const DAILY_EXPORTS = `The league has been exported ${EXPORTS_PER_DAY} times today, the most allowed in a day. Export it again after midnight UTC.`;
const EXPORTS = "exports";

// The file name the download is saved as: the export's UTC date.
export function exportFilename(exportedAt: number): string {
  return `beerdie-export-${new Date(exportedAt).toISOString().slice(0, 10)}.json`;
}

// Checks the actor and the day's count, then reads the tables and counts the export, in one
// transaction. Expiry runs first, as on every read of games, so the file shows the games as
// any page would. A refusal writes nothing beyond that expiry.
export function exportLeague(
  league: LeagueContext,
  actor: Actor,
): AdminResult<{ file: LeagueExport }> {
  return league.storage.transactionSync((): AdminResult<{ file: LeagueExport }> => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    expireGames(sql, now);
    if (usedToday(sql, EXPORTS, now) >= EXPORTS_PER_DAY) {
      return { ok: false, status: 429, error: DAILY_EXPORTS };
    }
    // Table and column names are the constants above: nothing from the request reaches the
    // SQL text.
    const read = (table: ExportedTable): Row[] => {
      const { columns, order } = EXPORTED_TABLES[table];
      return sql
        .exec<Row>(`SELECT ${columns.join(", ")} FROM ${table} ORDER BY ${order}`)
        .toArray();
    };
    const file: LeagueExport = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: now,
      players: read("players"),
      rules: read("rules"),
      seasons: read("seasons"),
      games: read("games"),
      game_players: read("game_players"),
      confirmations: read("confirmations"),
      audit_log: read("audit_log"),
    };
    countToday(sql, EXPORTS, now);
    return { ok: true, file };
  });
}
