// The audit log (SPEC.md §3.3, §4 "Logged"): admin actions and recoveries, written to the
// database in the same transaction as the change they record.
import { RULES_COLUMNS, type RulesRow, readRules } from "../games/service";
import { describeRules } from "../games/validate";
import type { LeagueContext } from "../http/context";
import { type Actor, ADMINS_ONLY, type AdminResult, isAdmin } from "./access";

export type AuditAction =
  | "invite.create"
  | "invite.revoke"
  | "player.promote"
  | "player.demote"
  | "player.remove"
  | "player.anonymize"
  | "player.reenrolled"
  | "admin.recover"
  | "rules.change"
  | "season.start"
  | "game.void";

export type AuditTarget =
  | `player:${number}`
  | `invite:${number}`
  | `rules:${number}`
  | `season:${number}`
  | `game:${number}`;

export interface AuditRecord {
  at: number;
  // null for a recovery: whoever holds SETUP_TOKEN, not a player.
  actorId: number | null;
  action: AuditAction;
  target: AuditTarget;
  // Facts no row keeps. Typed so that no name or other string can go in: names are looked
  // up when the log is shown.
  detail?: Record<string, boolean | number>;
}

// Synchronous, for the transactionSync of the change it records.
export function recordAudit(sql: SqlStorage, record: AuditRecord): void {
  sql.exec(
    "INSERT INTO audit_log (at, actor_id, action, target, detail) VALUES (?, ?, ?, ?, ?)",
    record.at,
    record.actorId,
    record.action,
    record.target,
    JSON.stringify(record.detail ?? {}),
  );
}

export const AUDIT_PAGE_SIZE = 50;

export interface AuditEntry {
  id: number;
  at: number;
  // The acting player's name, or null for a recovery, which no player did. Kept apart
  // rather than spelled as a name, since a player could be called anything.
  who: string | null;
  what: string;
}

export interface AuditPage {
  entries: AuditEntry[];
  // The `before` of the next page, or null if this is the oldest.
  older: number | null;
}

interface AuditRow extends Record<string, SqlStorageValue> {
  id: number;
  at: number;
  actor_id: number | null;
  action: string;
  target: string;
  detail: string;
}

interface InviteName {
  kind: string;
  name: string;
  createdAt: number;
}

const TARGET = /^(player|invite|rules|season|game):([1-9][0-9]*)$/;
type TargetTable = "player" | "invite" | "rules" | "season" | "game";

function parseTarget(target: string): { table: TargetTable; id: number } | null {
  const match = TARGET.exec(target);
  if (!match) return null;
  return { table: match[1] as TargetTable, id: Number(match[2]) };
}

// The ids of the shown entries' targets in one table.
function targetIds(rows: readonly AuditRow[], table: TargetTable): number[] {
  return rows.flatMap((row) => {
    const target = parseTarget(row.target);
    return target?.table === table ? [target.id] : [];
  });
}

function parseDetail(detail: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(detail);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// One page of the log, newest first, `before` an entry id (or null for the newest). Names
// are the players' current ones, so an anonymized player reads "Former player N".
export function listAudit(
  league: LeagueContext,
  actor: Actor,
  before: number | null,
): AdminResult<AuditPage> {
  const { sql } = league;
  if (!isAdmin(sql, actor, league.now())) return ADMINS_ONLY;
  const rows = sql
    .exec<AuditRow>(
      `SELECT id, at, actor_id, action, target, detail FROM audit_log
       WHERE ?1 IS NULL OR id < ?1 ORDER BY id DESC LIMIT ?2`,
      before,
      AUDIT_PAGE_SIZE + 1,
    )
    .toArray();
  const shown = rows.slice(0, AUDIT_PAGE_SIZE);

  const players = new Map(
    sql
      .exec<{ id: number; display_name: string }>("SELECT id, display_name FROM players")
      .toArray()
      .map((row) => [row.id, row.display_name]),
  );
  const inviteIds = targetIds(shown, "invite");
  const invites = new Map<number, InviteName>(
    sql
      .exec<{ id: number; kind: string; name: string | null; created_at: number }>(
        `SELECT invites.id, invites.kind, invites.created_at,
                COALESCE(invites.display_name, players.display_name) AS name
         FROM invites LEFT JOIN players ON players.id = invites.player_id
         WHERE invites.id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(inviteIds),
      )
      .toArray()
      .map((row) => [row.id, { kind: row.kind, name: row.name ?? "?", createdAt: row.created_at }]),
  );

  // A rules change reads as the rules it set.
  const rules = new Map<number, string>(
    sql
      .exec<RulesRow>(
        `SELECT ${RULES_COLUMNS} FROM rules WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(targetIds(shown, "rules")),
      )
      .toArray()
      .flatMap((row) => {
        const read = readRules(row);
        return read ? [[row.id, describeRules(read)] as const] : [];
      }),
  );

  // A season start reads as the season's name (S11).
  const seasons = new Map<number, string>(
    sql
      .exec<{ id: number; name: string }>(
        "SELECT id, name FROM seasons WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(targetIds(shown, "season")),
      )
      .toArray()
      .map((row) => [row.id, row.name]),
  );

  const playerName = (id: number) => players.get(id) ?? `player ${id}`;
  const entries = shown.map((row): AuditEntry => {
    const target = parseTarget(row.target);
    // An invite's row is written with its invite.create entry, at the same time, so an entry
    // older than the invite is about another: one from an imported league, whose invites
    // weren't exported and whose ids new invites take again (S15's security review).
    const found = target?.table === "invite" ? invites.get(target.id) : undefined;
    const invite = found && found.createdAt <= row.at ? found : undefined;
    let name = row.target;
    if (target?.table === "player") name = playerName(target.id);
    else if (target?.table === "invite") name = invite?.name ?? row.target;
    else if (target?.table === "rules") name = rules.get(target.id) ?? row.target;
    else if (target?.table === "season") name = seasons.get(target.id) ?? row.target;
    // A void reads as the game's number: its page, /games/:id, shows the rest (S12).
    else if (target?.table === "game") name = `game ${target.id}`;
    return {
      id: row.id,
      at: row.at,
      who: row.actor_id === null ? null : playerName(row.actor_id),
      what: describe(row.action, name, invite?.kind === "reenroll", parseDetail(row.detail)),
    };
  });
  const last = shown.at(-1);
  return {
    ok: true,
    entries,
    older: rows.length > AUDIT_PAGE_SIZE && last ? last.id : null,
  };
}

function describe(
  action: string,
  name: string,
  reenroll: boolean,
  detail: Record<string, unknown>,
): string {
  switch (action) {
    case "invite.create":
      return reenroll ? `created a re-enroll link for ${name}` : `created an invite for ${name}`;
    case "invite.revoke":
      return reenroll ? `revoked the re-enroll link for ${name}` : `revoked the invite for ${name}`;
    case "player.promote":
      return `promoted ${name} to admin`;
    case "player.demote":
      return `demoted ${name} from admin`;
    case "player.remove":
      return detail.anonymized === true ? `removed and anonymized ${name}` : `removed ${name}`;
    case "player.anonymize":
      return `anonymized ${name}`;
    case "player.reenrolled":
      return "re-enrolled with a new passkey";
    case "admin.recover":
      return `recovered admin access for ${name}`;
    case "rules.change":
      return `changed the rules to ${name}`;
    case "season.start":
      return `started the season ${name}`;
    case "game.void":
      return `voided ${name}`;
    default:
      return `${action} ${name}`;
  }
}
