// The admin pages (SPEC.md §3.8): players and invites, league rules, seasons, the audit log,
// and the export. Every action is a plain form post; the export is a plain link.
import type { Context, Handler } from "hono";
import { createInvite, createReenrollInvite, listOpenInvites, revokeInvite } from "../auth/invites";
import { exportFilename, exportLeague } from "../export/export";
import { currentRules } from "../games/service";
import { validateRules } from "../games/validate";
import { type AppEnv, signedIn } from "../http/context";
import { formFields, parseId, wholeNumber } from "../http/form";
import { listPlayers, listRemovedPlayers } from "../players";
import { listSeasons } from "../seasons";
import {
  AdminPage,
  AnonymizePlayerPage,
  AuditPage,
  InviteCreatedPage,
  RemovePlayerPage,
  type RulesForm,
  type RulesFormValues,
  type SeasonForm,
} from "../views/admin";
import { NO_PLAYER, type Refusal } from "./access";
import { listAudit } from "./audit";
import {
  anonymizationTarget,
  anonymizeRemoved,
  demote,
  promote,
  removalTarget,
  removePlayer,
} from "./players";
import { changeRules } from "./rules";
import { startSeason } from "./seasons";

// A refusal from the service's own admin check reads like the route guard's.
function adminsOnly(c: Context<AppEnv>, refusal: Refusal) {
  return c.text(refusal.error, 403);
}

function renderAdmin(
  c: Context<AppEnv>,
  status: 200 | Refusal["status"],
  refusal?: {
    error?: string;
    displayName?: string;
    rulesForm?: RulesForm;
    seasonForm?: SeasonForm;
  },
) {
  const player = signedIn(c);
  const listed = listOpenInvites(c.var.league, player);
  if (!listed.ok) return adminsOnly(c, listed);
  c.status(status);
  return c.render(
    <AdminPage
      players={listPlayers(c.var.league.sql)}
      removed={listRemovedPlayers(c.var.league.sql)}
      invites={listed.invites}
      rules={currentRules(c.var.league.sql).rules}
      rulesForm={refusal?.rulesForm}
      seasons={listSeasons(c.var.league.sql)}
      seasonForm={refusal?.seasonForm}
      error={refusal?.error}
      displayName={refusal?.displayName}
    />,
    { title: "Admin", player },
  );
}

// The page again, with the error.
function refused(c: Context<AppEnv>, refusal: Refusal, displayName?: string) {
  if (refusal.status === 403) return adminsOnly(c, refusal);
  return renderAdmin(c, refusal.status, { error: refusal.error, displayName });
}

export const adminPage: Handler<AppEnv> = (c) => renderAdmin(c, 200);

// The page that shows a new link. It answers the post itself instead of redirecting,
// since this is the only time the link is shown, and nothing may keep a copy: the token in
// it is a credential.
function linkCreated(
  c: Context<AppEnv>,
  kind: "new" | "reenroll",
  created: { token: string; displayName: string; expiresAt: number },
) {
  c.header("Cache-Control", "private, no-store");
  return c.render(
    <InviteCreatedPage
      kind={kind}
      link={`${c.var.origin}/invite#${created.token}`}
      displayName={created.displayName}
      expiresAt={created.expiresAt}
    />,
    { title: kind === "reenroll" ? "Re-enroll link" : "Invite link", player: signedIn(c) },
  );
}

export const adminCreateInvite: Handler<AppEnv> = async (c) => {
  const { displayName } = await formFields(c);
  const result = await createInvite(c.var.league, signedIn(c), displayName);
  if (!result.ok) {
    return refused(c, result, typeof displayName === "string" ? displayName : undefined);
  }
  return linkCreated(c, "new", result);
};

export const adminRevokeInvite: Handler<AppEnv> = (c) => {
  const id = parseId(c.req.param("id"));
  const result =
    id === null
      ? ({ ok: false, status: 404, error: "There is no such invite." } as const)
      : revokeInvite(c.var.league, signedIn(c), id);
  if (!result.ok) return refused(c, result);
  return c.redirect("/admin", 303);
};

export const adminPromote: Handler<AppEnv> = (c) => {
  const id = parseId(c.req.param("id"));
  const result = id === null ? NO_PLAYER : promote(c.var.league, signedIn(c), id);
  if (!result.ok) return refused(c, result);
  return c.redirect("/admin", 303);
};

export const adminDemote: Handler<AppEnv> = (c) => {
  const actor = signedIn(c);
  const id = parseId(c.req.param("id"));
  const result = id === null ? NO_PLAYER : demote(c.var.league, actor, id);
  if (!result.ok) return refused(c, result);
  // An admin who steps down can't open the admin page any more.
  return c.redirect(id === actor.id ? "/" : "/admin", 303);
};

export const adminReenroll: Handler<AppEnv> = async (c) => {
  const id = parseId(c.req.param("id"));
  const result =
    id === null ? NO_PLAYER : await createReenrollInvite(c.var.league, signedIn(c), id);
  if (!result.ok) return refused(c, result);
  return linkCreated(c, "reenroll", result);
};

export const adminRemovePage: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  const id = parseId(c.req.param("id"));
  const result = id === null ? NO_PLAYER : removalTarget(c.var.league, player, id);
  if (!result.ok) return refused(c, result);
  return c.render(<RemovePlayerPage id={result.id} displayName={result.displayName} />, {
    title: "Remove a player",
    player,
  });
};

export const adminRemove: Handler<AppEnv> = async (c) => {
  const actor = signedIn(c);
  const { anonymize } = await formFields(c);
  const id = parseId(c.req.param("id"));
  const result = id === null ? NO_PLAYER : removePlayer(c.var.league, actor, id, anonymize === "1");
  if (!result.ok) return refused(c, result);
  // An admin who removes themselves has just lost their sessions.
  return c.redirect(id === actor.id ? "/signin" : "/admin", 303);
};

export const adminAnonymizePage: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  const id = parseId(c.req.param("id"));
  const result = id === null ? NO_PLAYER : anonymizationTarget(c.var.league, player, id);
  if (!result.ok) return refused(c, result);
  return c.render(<AnonymizePlayerPage id={result.id} displayName={result.displayName} />, {
    title: "Anonymize a player",
    player,
  });
};

export const adminAnonymize: Handler<AppEnv> = (c) => {
  const id = parseId(c.req.param("id"));
  const result = id === null ? NO_PLAYER : anonymizeRemoved(c.var.league, signedIn(c), id);
  if (!result.ok) return refused(c, result);
  return c.redirect("/admin", 303);
};

// The rules form's fields as strings, trimmed; anything else (a file, a missing field) is "".
function rulesFormValues(fields: Record<string, unknown>): RulesFormValues {
  const value = (name: string) => {
    const field = fields[name];
    return typeof field === "string" ? field.trim() : "";
  };
  return {
    target: value("target"),
    winBy: value("winBy"),
    sinkRule: value("sinkRule"),
    sinkPoints: value("sinkPoints"),
  };
}

export const adminChangeRules: Handler<AppEnv> = async (c) => {
  const values = rulesFormValues(await formFields(c));
  const parsed = validateRules({
    target: wholeNumber(values.target),
    winBy: wholeNumber(values.winBy),
    sinkRule: values.sinkRule,
    sinkPoints: wholeNumber(values.sinkPoints),
  });
  if (!parsed.ok) return renderAdmin(c, 400, { rulesForm: { values, errors: parsed.errors } });
  const result = changeRules(c.var.league, signedIn(c), parsed.rules);
  if (!result.ok) {
    if (result.status === 403) return adminsOnly(c, result);
    const errors = [{ field: "rules", message: result.error }];
    return renderAdmin(c, result.status, { rulesForm: { values, errors } });
  }
  return c.redirect("/admin", 303);
};

// Starts a season (§3.7). A refused name comes back in the form, as typed.
export const adminStartSeason: Handler<AppEnv> = async (c) => {
  const { name } = await formFields(c);
  const typed = typeof name === "string" ? name : "";
  const result = startSeason(c.var.league, signedIn(c), name);
  if (!result.ok) {
    if (result.status === 403) return adminsOnly(c, result);
    return renderAdmin(c, result.status, { seasonForm: { name: typed, error: result.error } });
  }
  return c.redirect("/admin", 303);
};

// Whether a request for the export came from somewhere other than the admin clicking it or
// typing its address: another site's navigation, which SameSite=Lax sends the session with,
// or a prefetch or prerender. Each would download the league to the admin's device and use
// up one of the day's exports (S14's security review). A client that sends no fetch
// metadata (an older browser, a script) is let through: the session and the cap still apply.
export const NOT_FROM_ADMIN_PAGE = "Open the export from the admin page.";
function notFromAdmin(c: Context<AppEnv>): boolean {
  const site = c.req.header("Sec-Fetch-Site");
  if (site !== undefined && site !== "same-origin" && site !== "none") return true;
  const purpose = `${c.req.header("Sec-Purpose") ?? ""} ${c.req.header("Purpose") ?? ""}`;
  return /\bprefetch\b/i.test(purpose);
}

// The export (§3.9): the league as a JSON file, saved by the browser as a download. It holds
// every player's name and results, so no cache may keep a copy, the browser's included, and
// the service worker never stores it (public/sw-policy.js). Set first, so a refusal carries it
// too.
export const adminExport: Handler<AppEnv> = (c) => {
  c.header("Cache-Control", "private, no-store");
  if (notFromAdmin(c)) return c.text(NOT_FROM_ADMIN_PAGE, 403);
  const result = exportLeague(c.var.league, signedIn(c));
  if (!result.ok) return refused(c, result);
  c.header(
    "Content-Disposition",
    `attachment; filename="${exportFilename(result.file.exported_at)}"`,
  );
  return c.json(result.file);
};

export const adminAudit: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  const result = listAudit(c.var.league, player, parseId(c.req.query("before")));
  if (!result.ok) return adminsOnly(c, result);
  return c.render(<AuditPage entries={result.entries} older={result.older} />, {
    title: "Audit log",
    player,
  });
};
