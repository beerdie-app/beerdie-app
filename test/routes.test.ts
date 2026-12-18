// SPEC.md §3.4 "Authorization": every route declares an access level, and a walk of the
// route table checks each level against an anonymous, a member and an admin request.
import { runInDurableObject } from "cloudflare:test";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import type { AppEnv } from "../src/http/context";
import { ACCESS_LEVELS, mountRoutes, ROUTES, type Route } from "../src/http/routes";
import { freshLeague, randomToken, setupAdmin, type TestLeague } from "./helpers/league";

type Caller = "anonymous" | "member" | "admin";
// How the access guard turned a request away, or null if the route's handler ran.
type Refusal = "redirect to sign-in" | "sign in first" | "admins only" | null;

function concretePath(path: string): string {
  return path.replaceAll(/:[A-Za-z]+/g, "1");
}

async function call(league: TestLeague, route: Route, cookie?: string): Promise<Refusal> {
  const headers = new Headers(cookie ? { Cookie: cookie } : {});
  const init: RequestInit =
    route.method === "GET" ? { headers } : { method: route.method, headers, body: "{}" };
  if (route.method !== "GET") headers.set("Content-Type", "application/json");
  const response = await league.fetch(concretePath(route.path), init);
  const text = await response.text();
  if (response.status === 303 && response.headers.get("location") === "/signin") {
    return "redirect to sign-in";
  }
  if (response.status === 401 && text === "sign in first") return "sign in first";
  if (response.status === 403 && text === "admins only") return "admins only";
  return null;
}

function expected(route: Route, caller: Caller): Refusal {
  if (route.access === "public" || caller === "admin") return null;
  if (caller === "anonymous") {
    return route.method === "GET" ? "redirect to sign-in" : "sign in first";
  }
  return route.access === "admin" ? "admins only" : null;
}

// A league after setup, with a session for its admin and for a member who isn't one.
async function leagueWithCallers(): Promise<{
  league: TestLeague;
  cookies: Record<Caller, string | undefined>;
}> {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const admin = await setupAdmin(league, { token });
  const memberToken = await runInDurableObject(league.stub, async (_instance, state) => {
    const { id } = state.storage.sql
      .exec<{ id: number }>(
        `INSERT INTO players (display_name, webauthn_user_id, created_at)
         VALUES ('Bo', ?, ?) RETURNING id`,
        crypto.getRandomValues(new Uint8Array(16)),
        league.clock.now,
      )
      .one();
    return createSession(state.storage.sql, id, league.clock.now);
  });
  return {
    league,
    cookies: {
      anonymous: undefined,
      member: `__Host-bd_session=${memberToken}`,
      admin: admin.cookie,
    },
  };
}

it("every route declares an access level", () => {
  expect(ROUTES.length).toBeGreaterThan(0);
  for (const route of ROUTES) {
    expect(ACCESS_LEVELS, `${route.method} ${route.path}`).toContain(route.access);
  }

  // A route without one, or with an unknown one, fails at startup.
  const handler = () => new Response("ok");
  const missing = { method: "GET", path: "/missing", handler } as unknown as Route;
  expect(() => mountRoutes(new Hono<AppEnv>(), [missing])).toThrow(
    "GET /missing has no valid access level",
  );
  const unknown = { ...missing, path: "/unknown", access: "everyone" } as unknown as Route;
  expect(() => mountRoutes(new Hono<AppEnv>(), [unknown])).toThrow(
    "GET /unknown has no valid access level",
  );
});

it("anonymous requests reach only public routes", async () => {
  const { league } = await leagueWithCallers();
  for (const route of ROUTES) {
    const label = `${route.method} ${route.path} (${route.access})`;
    expect(await call(league, route), label).toBe(expected(route, "anonymous"));
  }
});

it("members reach every route except admin routes, and admins reach every route", async () => {
  const { league, cookies } = await leagueWithCallers();
  for (const caller of ["member", "admin"] as const) {
    for (const route of ROUTES) {
      const label = `${caller}: ${route.method} ${route.path} (${route.access})`;
      expect(await call(league, route, cookies[caller]), label).toBe(expected(route, caller));
    }
  }
});

it("a session cookie that matches no session counts as anonymous", async () => {
  const { league } = await leagueWithCallers();
  for (const cookie of [
    `__Host-bd_session=${randomToken()}`,
    "__Host-bd_session=not-a-token",
    "bd_session=whatever",
  ]) {
    const response = await league.fetch("/", { headers: { Cookie: cookie } });
    expect(response.status, cookie).toBe(303);
    expect(response.headers.get("location"), cookie).toBe("/signin");
  }
});

// Pages built from the session cookie must not be stored by a shared cache (a CDN or a
// caching proxy in front of Docker) and replayed to someone else.
it("responses from non-public routes are private to the session", async () => {
  const { league, cookies } = await leagueWithCallers();
  for (const caller of ["anonymous", "member", "admin"] as const) {
    for (const route of ROUTES.filter(({ access }) => access !== "public")) {
      const label = `${caller}: ${route.method} ${route.path}`;
      const headers = new Headers(cookies[caller] ? { Cookie: cookies[caller] } : {});
      const response = await league.fetch(concretePath(route.path), {
        method: route.method,
        headers,
      });
      await response.arrayBuffer();
      expect(response.headers.get("cache-control"), label).toBe("private");
      expect(response.headers.get("vary"), label).toBe("Cookie");
    }
  }
});
