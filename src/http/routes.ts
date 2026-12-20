// The route table (SPEC.md §3.4). Every route declares an access level, and mountRoutes
// refuses to start with one that doesn't. The guard here only knows who is signed in:
// participant, submitter and admin checks are repeated in the service layer.
import type { Handler, Hono, MiddlewareHandler } from "hono";
import {
  adminAnonymize,
  adminAnonymizePage,
  adminAudit,
  adminChangeRules,
  adminCreateInvite,
  adminDemote,
  adminPage,
  adminPromote,
  adminReenroll,
  adminRemove,
  adminRemovePage,
  adminRevokeInvite,
} from "../admin/routes";
import {
  inviteOptions,
  invitePage,
  inviteRegister,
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
import { createGame, newGamePage } from "../games/routes";
import { home } from "../views/home";
import { players } from "../views/players";
import type { AppEnv } from "./context";

export const ACCESS_LEVELS = ["public", "member", "participant", "submitter", "admin"] as const;
export type Access = (typeof ACCESS_LEVELS)[number];

export interface Route {
  method: "GET" | "POST";
  path: string;
  access: Access;
  handler: Handler<AppEnv>;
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
  { method: "GET", path: "/signin", access: "public", handler: signinPage },
  { method: "POST", path: "/signin/options", access: "public", handler: signinOptions },
  { method: "POST", path: "/signin/verify", access: "public", handler: signinVerify },
  { method: "GET", path: "/invite", access: "public", handler: invitePage },
  { method: "POST", path: "/invite/options", access: "public", handler: inviteOptions },
  { method: "POST", path: "/invite/register", access: "public", handler: inviteRegister },
  { method: "GET", path: "/", access: "member", handler: home },
  { method: "POST", path: "/signout", access: "member", handler: signout },
  { method: "GET", path: "/players", access: "member", handler: players },
  { method: "GET", path: "/games/new", access: "member", handler: newGamePage },
  { method: "POST", path: "/games", access: "member", handler: createGame },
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
  { method: "GET", path: "/admin/audit", access: "admin", handler: adminAudit },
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
    app.on(route.method, route.path, guard(route.access), route.handler);
  }
}
