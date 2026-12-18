import type { Context } from "hono";
import type { SessionPlayer } from "../auth/session";
import type { Config } from "../config";
import { getMeta } from "../db/meta";

// What a handler needs from the League DO, set on every request (src/league.ts).
export interface LeagueContext {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly config: Config;
  readonly schemaVersion: number;
  // The DO's clock: every stored timestamp comes from here, never Date.now().
  now(): number;
}

export interface AppEnv {
  Variables: {
    league: LeagueContext;
    // The league's origin, or the request's own while none is pinned (hostPinning).
    origin: string;
    // The signed-in player, set by the access guard on every non-public route.
    player: SessionPlayer;
  };
}

// PUBLIC_ORIGIN if set, else the origin stored by the first successful setup; null on a
// fresh Cloudflare instance (SPEC.md §3.4).
export function pinnedOrigin(league: LeagueContext): string | null {
  const stored = getMeta(league.sql, "origin");
  return league.config.publicOrigin ?? (typeof stored === "string" ? stored : null);
}

// For handlers on member-or-stricter routes, where the guard has already set it.
export function signedIn(c: Context<AppEnv>): SessionPlayer {
  const player = c.get("player");
  if (!player) throw new Error("no session on a route that requires one");
  return player;
}
