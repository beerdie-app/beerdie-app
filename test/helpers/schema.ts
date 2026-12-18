import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { LATEST_VERSION } from "../../src/db/migrations";

export function leagueStub() {
  return env.LEAGUE.get(env.LEAGUE.idFromName("league"));
}

// Runs `fn` while the league's database looks as if newer code wrote it (a downgrade): a
// schema_migrations row above LATEST_VERSION, and the DO restarted so its constructor sees
// it. The tests in a file share storage, so the row is removed and the DO restarted again
// afterwards. Eviction waits for in-flight requests, so `fn` must read every body it gets.
export async function withNewerSchema<T>(fn: () => Promise<T>): Promise<T> {
  const stub = leagueStub();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO schema_migrations (version) VALUES (?)",
      LATEST_VERSION + 1,
    );
  });
  await evictDurableObject(stub);
  try {
    return await fn();
  } finally {
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM schema_migrations WHERE version > ?", LATEST_VERSION);
    });
    await evictDurableObject(stub);
  }
}
