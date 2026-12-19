// League rules settings (SPEC.md §3.6): an admin sets the target, win-by and sink rule.
// A change inserts a new row, since rows are never changed: every game keeps the rules_id
// it was recorded under, and new games take the latest row.
import { currentRules } from "../games/service";
import type { Rules } from "../games/validate";
import type { LeagueContext } from "../http/context";
import { type Actor, ADMINS_ONLY, type AdminResult, isAdmin } from "./access";
import { recordAudit } from "./audit";

export const UNCHANGED = "Those are the rules already: nothing changed.";

// Points per sink count only under the "points" rule; no other rule carries any.
function sameRules(a: Rules, b: Rules): boolean {
  const pointsA = a.sinkRule === "points" ? a.sinkPoints : null;
  const pointsB = b.sinkRule === "points" ? b.sinkPoints : null;
  return (
    a.target === b.target && a.winBy === b.winBy && a.sinkRule === b.sinkRule && pointsA === pointsB
  );
}

// Checks the actor, inserts the rules and writes the audit row in one transaction.
// `rules` has been validated (validateRules); the table's CHECKs refuse anything else.
export function changeRules(
  league: LeagueContext,
  actor: Actor,
  rules: Rules,
): AdminResult<{ id: number }> {
  return league.storage.transactionSync((): AdminResult<{ id: number }> => {
    const { sql } = league;
    const now = league.now();
    if (!isAdmin(sql, actor, now)) return ADMINS_ONLY;
    if (sameRules(currentRules(sql).rules, rules)) {
      return { ok: false, status: 409, error: UNCHANGED };
    }
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO rules (target, win_by, sink_rule, sink_points, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        rules.target,
        rules.winBy,
        rules.sinkRule,
        rules.sinkRule === "points" ? rules.sinkPoints : null,
        actor.id,
        now,
      )
      .one();
    recordAudit(sql, {
      at: now,
      actorId: actor.id,
      action: "rules.change",
      target: `rules:${id}`,
    });
    return { ok: true, id };
  });
}
