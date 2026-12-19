// Global failure limits (SPEC.md §3.4): a fixed window that starts at the first failure.
// Global rather than per client because the app stores no IP addresses.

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
