// Forward-only schema migrations, applied in order by migrate.ts. Never edit or reorder a
// migration that has shipped: add a new one with the next version number.

export interface Migration {
  version: number;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    // Instance-level settings: instance_id, origin, setup_token_hash, created_at.
    sql: `CREATE TABLE meta (
      key TEXT PRIMARY KEY NOT NULL,
      value ANY NOT NULL
    ) STRICT;`,
  },
];

export const LATEST_VERSION = MIGRATIONS.at(-1)?.version ?? 0;
