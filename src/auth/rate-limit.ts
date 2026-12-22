// Global failure limits (SPEC.md §3.4): a fixed window that starts at the first failure.
// Global rather than per client because the app stores no IP addresses. Below them, the
// per-player daily counts that cap how many games a player records or edits (§3.5).

export interface Limit {
  bucket: string;
  max: number;
  windowMs: number;
}

export const SETUP_LIMIT: Limit = { bucket: "setup", max: 5, windowMs: 15 * 60_000 };
export const INVITE_LIMIT: Limit = { bucket: "invite", max: 20, windowMs: 15 * 60_000 };

// Milliseconds until the window ends if `max` failures are already in it, else null.
export function limitedFor(sql: SqlStorage, limit: Limit, now: number): number | null {
  const row = sql
    .exec<{ window_start: number; count: number }>(
      "SELECT window_start, count FROM rate_limits WHERE bucket = ?",
      limit.bucket,
    )
    .toArray()[0];
  if (!row) return null;
  const remaining = row.window_start + limit.windowMs - now;
  return remaining > 0 && row.count >= limit.max ? remaining : null;
}

export function recordFailure(sql: SqlStorage, limit: Limit, now: number): void {
  sql.exec(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT (bucket) DO UPDATE SET
       window_start = CASE WHEN window_start + ?3 <= ?2 THEN ?2 ELSE window_start END,
       count = CASE WHEN window_start + ?3 <= ?2 THEN 1 ELSE count + 1 END`,
    limit.bucket,
    now,
    limit.windowMs,
  );
}

// Per-player daily counts (added after S10, 2026-12-22), in the same table: a window that
// starts at midnight UTC, when Cloudflare's daily quotas reset, so a count bounds what one
// player can write in a quota day. A window from first use could allow twice the count
// within one UTC day.
const DAY_MS = 86_400_000;

function utcDay(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

// How many the bucket has counted since midnight UTC. A window that starts after today,
// counted before the clock went back, is still the current one: the cap fails closed
// rather than allowing a second count in one day.
export function usedToday(sql: SqlStorage, bucket: string, now: number): number {
  const row = sql
    .exec<{ window_start: number; count: number }>(
      "SELECT window_start, count FROM rate_limits WHERE bucket = ?",
      bucket,
    )
    .toArray()[0];
  return row && row.window_start >= utcDay(now) ? row.count : 0;
}

// Counts one more today. SET's right-hand sides all see the row as it was, so the count
// restarts at 1 only on a later day, and a window from after today (see usedToday) stays.
export function countToday(sql: SqlStorage, bucket: string, now: number): void {
  sql.exec(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT (bucket) DO UPDATE SET
       count = CASE WHEN window_start >= ?2 THEN count + 1 ELSE 1 END,
       window_start = MAX(window_start, ?2)`,
    bucket,
    utcDay(now),
  );
}
