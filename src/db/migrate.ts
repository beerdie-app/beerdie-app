import { MIGRATIONS, type Migration } from "./migrations";

export type SchemaStatus =
  | { ok: true; version: number }
  // The database was written by newer code (a downgrade). Nothing may read or write it.
  | { ok: false; version: number; latest: number };

// Durable Object SQLite refuses `PRAGMA user_version`, so applied versions are recorded in
// a table the runner owns: one row per applied migration.
function currentVersion(sql: SqlStorage): number {
  sql.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY) STRICT");
  return (
    sql
      .exec<{ version: number | null }>("SELECT MAX(version) AS version FROM schema_migrations")
      .one().version ?? 0
  );
}

// Brings the database up to the latest migration. Each migration, its backfill and its
// version row commit together, so a failure leaves the database at the last complete
// version.
export function migrate(
  storage: DurableObjectStorage,
  migrations: readonly Migration[] = MIGRATIONS,
): SchemaStatus {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`migration ${index} has version ${migration.version}, not ${index + 1}`);
    }
  });
  const latest = migrations.length;
  const current = currentVersion(storage.sql);
  if (current > latest) return { ok: false, version: current, latest };

  for (const migration of migrations.slice(current)) {
    storage.transactionSync(() => {
      storage.sql.exec(migration.sql);
      migration.backfill?.(storage.sql);
      storage.sql.exec("INSERT INTO schema_migrations (version) VALUES (?)", migration.version);
    });
  }
  return { ok: true, version: latest };
}
