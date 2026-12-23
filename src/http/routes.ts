// The route table (SPEC.md §3.4). Every route declares an access level, and mountRoutes
// refuses to start with one that doesn't. The guard checks the session, admin rights, and
// for participant and submitter routes who the player is to the game the path names. The
// service layer checks each again inside the transaction that writes.
import type { Handler, Hono, MiddlewareHandler } from "hono";
import {
  adminAnonymize,
  adminAnonymizePage,
  adminAudit,
  adminChangeRules,
  adminCreateInvite,
  adminDemote,
  adminExport,
  adminPage,
  adminPromote,
  adminReenroll,
  adminRemove,
  adminRemovePage,
  adminRevokeInvite,
  adminStartSeason,
} from "../admin/routes";
import {
  importBodyLimit,
  inviteOptions,
  invitePage,
  inviteRegister,
  setupImportOptions,
  setupImportRegister,
  setupOptions,
  setupPage,
  setupRegister,
  signinOptions,
  signinPage,
  signinVerify,
  signout,
} from "../auth/routes";
import { findSession } from "../auth/session";
import { getMeta } from "../db/meta";
import {
  confirmGameAction,
  createGame,
  editGameAction,
  editGamePage,
  gamePage,
  newGamePage,
  rejectGameAction,
  voidGameAction,
  withdrawGameAction,
} from "../games/routes";
import { gameAccess } from "../games/service";
import { home } from "../views/home";
import { playerPageHandler, players } from "../views/players";
import { standingsPage } from "../views/standings";
import type { AppEnv } from "./context";
import { parseId } from "./form";
import { formBodyLimit } from "./middleware";

export const ACCESS_LEVELS = ["public", "member", "participant", "submitter", "admin"] as const;
export type Access = (typeof ACCESS_LEVELS)[number];

export interface Route {
  method: "GET" | "POST";
  path: string;
  access: Access;
  handler: Handler<AppEnv>;
  // The request body's limit: 16 KB (formBodyLimit) unless the route says otherwise.
  bodyLimit?: MiddlewareHandler<AppEnv>;
}

const health: Handler<AppEnv> = (c) => {
  const { sql, schemaVersion } = c.var.league;
  return c.json({ ok: true, schemaVersion, instanceId: getMeta(sql, "instance_id") });
};

export const ROUTES: readonly Route[] = [
  { method: "GET", path: "/health", access: "public", handler: health },
  { method: "GET", path: "/setup", access: "public", handler: setupPage },
  { method: "POST", path: "/setup/options", access: "public", handler: setupOptions },
  { method: "POST", path: "/setup/register", access: "public", handler: setupRegister },
  {
    method: "POST",
    path: "/setup/import/options",
    access: "public",
    handler: setupImportOptions,
    bodyLimit: importBodyLimit,
  },
  {
    method: "POST",
    path: "/setup/import/register",
    access: "public",
    handler: setupImportRegister,
    bodyLimit: importBodyLimit,
  },
  { method: "GET", path: "/signin", access: "public", handler: signinPage },
  { method: "POST", path: "/signin/options", access: "public", handler: signinOptions },
  { method: "POST", path: "/signin/verify", access: "public", handler: signinVerify },
  { method: "GET", path: "/invite", access: "public", handler: invitePage },
  { method: "POST", path: "/invite/options", access: "public", handler: inviteOptions },
  { method: "POST", path: "/invite/register", access: "public", handler: inviteRegister },
  { method: "GET", path: "/", access: "member", handler: home },
  { method: "POST", path: "/signout", access: "member", handler: signout },
  { method: "GET", path: "/players", access: "member", handler: players },
  { method: "GET", path: "/players/:id", access: "member", handler: playerPageHandler },
  { method: "GET", path: "/standings", access: "member", handler: standingsPage },
  { method: "GET", path: "/games/new", access: "member", handler: newGamePage },
  { method: "POST", path: "/games", access: "member", handler: createGame },
  // After /games/new, which :id would otherwise match.
  { method: "GET", path: "/games/:id", access: "member", handler: gamePage },
  { method: "GET", path: "/games/:id/edit", access: "submitter", handler: editGamePage },
  { method: "POST", path: "/games/:id/edit", access: "submitter", handler: editGameAction },
  {
    method: "POST",
    path: "/games/:id/confirm",
    access: "participant",
    handler: confirmGameAction,
  },
  { method: "POST", path: "/games/:id/reject", access: "participant", handler: rejectGameAction },
  {
    method: "POST",
    path: "/games/:id/withdraw",
    access: "submitter",
    handler: withdrawGameAction,
  },
  // An admin route, not a per-game one: any active admin may void any confirmed game.
  { method: "POST", path: "/games/:id/void", access: "admin", handler: voidGameAction },
  { method: "GET", path: "/admin", access: "admin", handler: adminPage },
  { method: "POST", path: "/admin/invites", access: "admin", handler: adminCreateInvite },
  {
    method: "POST",
    path: "/admin/invites/:id/revoke",
    access: "admin",
    handler: adminRevokeInvite,
  },
  { method: "POST", path: "/admin/players/:id/promote", access: "admin", handler: adminPromote },
  { method: "POST", path: "/admin/players/:id/demote", access: "admin", handler: adminDemote },
  { method: "POST", path: "/admin/players/:id/reenroll", access: "admin", handler: adminReenroll },
  { method: "GET", path: "/admin/players/:id/remove", access: "admin", handler: adminRemovePage },
  { method: "POST", path: "/admin/players/:id/remove", access: "admin", handler: adminRemove },
  {
    method: "GET",
    path: "/admin/players/:id/anonymize",
    access: "admin",
    handler: adminAnonymizePage,
  },
  {
    method: "POST",
    path: "/admin/players/:id/anonymize",
    access: "admin",
    handler: adminAnonymize,
  },
  { method: "POST", path: "/admin/rules", access: "admin", handler: adminChangeRules },
  { method: "POST", path: "/admin/seasons", access: "admin", handler: adminStartSeason },
  { method: "GET", path: "/admin/audit", access: "admin", handler: adminAudit },
  { method: "GET", path: "/admin/export", access: "admin", handler: adminExport },
];

function guard(access: Access): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (access !== "public") {
      // The answer depends on the session cookie, so no shared cache may store it and
      // replay it to someone else. Set first, so refusals carry it too.
      c.header("Cache-Control", "private");
      c.header("Vary", "Cookie");
      const { sql, now } = c.var.league;
      const player = await findSession(c, sql, now());
      if (!player) {
        const navigation = c.req.method === "GET" || c.req.method === "HEAD";
        return navigation ? c.redirect("/signin", 303) : c.text("sign in first", 401);
      }
      if (access === "admin" && !player.isAdmin) return c.text("admins only", 403);
      // Resolved per game: the path's :id. Being an admin gives no rights over a game.
      if (access === "participant" || access === "submitter") {
        const refusal = gameAccess(sql, parseId(c.req.param("id")), player.id, access);
        if (refusal) return c.text(refusal.error, refusal.status);
      }
      c.set("player", player);
    }
    await next();
  };
}

export function mountRoutes(app: Hono<AppEnv>, routes: readonly Route[]): void {
  for (const route of routes) {
    if (!(ACCESS_LEVELS as readonly unknown[]).includes(route.access)) {
      throw new Error(`${route.method} ${route.path} has no valid access level`);
    }
    // The body's limit first: a request too large is refused before anything reads it.
    app.on(
      route.method,
      route.path,
      route.bodyLimit ?? formBodyLimit,
      guard(route.access),
      route.handler,
    );
  }
}
