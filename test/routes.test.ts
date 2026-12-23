// SPEC.md §3.4 "Authorization": every route declares an access level, and a walk of the
// route table checks each level against an anonymous, a member and an admin request.
// Participant and submitter routes are resolved per game: the walk's game 1 is one the
// admin recorded and plays in, and the member doesn't.
import { runInDurableObject } from "cloudflare:test";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { insertSession, newSession } from "../src/auth/session";
import type { AppEnv } from "../src/http/context";
import { BODY_LIMIT } from "../src/http/middleware";
import { ACCESS_LEVELS, mountRoutes, ROUTES, type Route } from "../src/http/routes";
import { freshLeague, randomToken, setupAdmin, type TestLeague } from "./helpers/league";

type Caller = "anonymous" | "member" | "admin";
// How the access guard turned a request away, or null if the route's handler ran.
type Refusal =
  | "redirect to sign-in"
  | "sign in first"
  | "admins only"
  | "players only"
  | "submitter only"
  | null;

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
  // The guard redirects GETs only. A 303 to /signin from a POST is the handler's own
  // answer (sign-out), and a guard that sent one would still fail: it isn't 401.
  const redirected = response.status === 303 && response.headers.get("location") === "/signin";
  if (route.method === "GET" && redirected) return "redirect to sign-in";
  if (response.status === 401 && text === "sign in first") return "sign in first";
  if (response.status === 403 && text === "admins only") return "admins only";
  if (response.status === 403 && text === "Only the game's players can do that.") {
    return "players only";
  }
  if (response.status === 403 && text === "Only the player who recorded the game can do that.") {
    return "submitter only";
  }
  return null;
}

function expected(route: Route, caller: Caller): Refusal {
  if (route.access === "public" || caller === "admin") return null;
  if (caller === "anonymous") {
    return route.method === "GET" ? "redirect to sign-in" : "sign in first";
  }
  switch (route.access) {
    case "admin":
      return "admins only";
    case "participant":
      return "players only";
    case "submitter":
      return "submitter only";
    default:
      return null;
  }
}

// A league after setup: its admin, a member who isn't one, and game 1, which the admin
// recorded with three others, so the member isn't in it. Each call to `cookie` makes a new
// session, so a route that ends its session (sign-out) can't affect the next call.
async function leagueWithCallers(): Promise<{
  league: TestLeague;
  cookie: (caller: Caller) => Promise<string | undefined>;
}> {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  await setupAdmin(league, { token });
  const ids = await runInDurableObject(league.stub, (_instance, state) => {
    const admin = state.storage.sql
      .exec<{ id: number }>("SELECT id FROM players WHERE is_admin = 1")
      .one();
    const member = state.storage.sql
      .exec<{ id: number }>(
        `INSERT INTO players (display_name, webauthn_user_id, created_at)
         VALUES ('Bo', ?, ?) RETURNING id`,
        crypto.getRandomValues(new Uint8Array(16)),
        league.clock.now,
      )
      .one();
    const others = ["Cy", "Di", "Eve"].map(
      (name) =>
        state.storage.sql
          .exec<{ id: number }>(
            `INSERT INTO players (display_name, webauthn_user_id, created_at)
             VALUES (?, ?, ?) RETURNING id`,
            name,
            crypto.getRandomValues(new Uint8Array(16)),
            league.clock.now,
          )
          .one().id,
    );
    const now = league.clock.now;
    state.storage.sql.exec(
      `INSERT INTO games (id, status, revision, submitted_by, season_id, rules_id, played_at,
         updated_at, expires_at, score_a, score_b, winner)
       VALUES (1, 'pending', 1, ?, (SELECT MAX(id) FROM seasons), (SELECT MAX(id) FROM rules),
         ?, ?, ?, 7, 5, 'A')`,
      admin.id,
      now,
      now,
      now + 7 * 86_400_000,
    );
    const lineup = [
      [admin.id, "A", 4],
      [others[0], "A", 3],
      [others[1], "B", 3],
      [others[2], "B", 2],
    ] as const;
    for (const [playerId, team, points] of lineup) {
      state.storage.sql.exec(
        "INSERT INTO game_players (game_id, player_id, team, points, sinks) VALUES (1, ?, ?, ?, 0)",
        playerId,
        team,
        points,
      );
    }
    state.storage.sql.exec(
      "INSERT INTO confirmations (game_id, player_id, revision, confirmed_at) VALUES (1, ?, 1, ?)",
      admin.id,
      now,
    );
    return { admin: admin.id, member: member.id };
  });
  return {
    league,
    async cookie(caller) {
      if (caller === "anonymous") return undefined;
      const session = await newSession();
      await runInDurableObject(league.stub, (_instance, state) =>
        insertSession(state.storage.sql, session, ids[caller], league.clock.now),
      );
      return `__Host-bd_session=${session.token}`;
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
  const { league, cookie } = await leagueWithCallers();
  for (const caller of ["member", "admin"] as const) {
    for (const route of ROUTES) {
      const label = `${caller}: ${route.method} ${route.path} (${route.access})`;
      expect(await call(league, route, await cookie(caller)), label).toBe(expected(route, caller));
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
// caching proxy in front of Docker) and replayed to someone else. A page that shows a new
// invite link carries a credential, so nothing may store it at all. Of those, only the
// re-enroll link needs no form fields, so the admin's empty post here creates one (S5). Nor
// may anything store the export, which holds the whole league's names and results (S14).
const NO_STORE = new Set(["POST /admin/players/:id/reenroll", "GET /admin/export"]);

it("responses from non-public routes are private to the session", async () => {
  const { league, cookie } = await leagueWithCallers();
  for (const caller of ["anonymous", "member", "admin"] as const) {
    for (const route of ROUTES.filter(({ access }) => access !== "public")) {
      const label = `${caller}: ${route.method} ${route.path}`;
      const value = await cookie(caller);
      const headers = new Headers(value ? { Cookie: value } : {});
      const response = await league.fetch(concretePath(route.path), {
        method: route.method,
        headers,
      });
      await response.arrayBuffer();
      const noStore = caller === "admin" && NO_STORE.has(`${route.method} ${route.path}`);
      expect(response.headers.get("cache-control"), label).toBe(
        noStore ? "private, no-store" : "private",
      );
      expect(response.headers.get("vary"), label).toBe("Cookie");
    }
  }
});

// Each route applies its own body limit, ahead of its access check (mountRoutes, S15): 16 KB,
// except the import's two routes, which take the export too (SPEC.md §3.9).
const IMPORT_ROUTES = new Set(["/setup/import/options", "/setup/import/register"]);

it("every POST route refuses a body over 16 KB, except the import's", async () => {
  const { league } = await leagueWithCallers();
  const posts = ROUTES.filter(({ method }) => method === "POST");
  expect(posts.filter(({ path }) => IMPORT_ROUTES.has(path))).toHaveLength(IMPORT_ROUTES.size);
  for (const route of posts) {
    const label = `${route.method} ${route.path}`;
    const response = await league.fetch(concretePath(route.path), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `a=${"x".repeat(BODY_LIMIT)}`,
    });
    const text = await response.text();
    if (IMPORT_ROUTES.has(route.path)) {
      expect(response.status, label).not.toBe(413);
    } else {
      expect({ status: response.status, text }, label).toEqual({
        status: 413,
        text: "payload too large",
      });
    }
  }
});
