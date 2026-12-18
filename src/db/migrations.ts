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
  {
    version: 2,
    // S2: players, passkeys and sessions; WebAuthn challenges; the failure rate limits;
    // and the rules and seasons that setup creates. Timestamps are integer ms.
    sql: `CREATE TABLE players (
      id INTEGER PRIMARY KEY,
      display_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      webauthn_user_id BLOB NOT NULL UNIQUE CHECK (length(webauthn_user_id) = 16),
      is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
      anonymized INTEGER NOT NULL DEFAULT 0 CHECK (anonymized IN (0, 1)),
      created_at INTEGER NOT NULL,
      removed_at INTEGER
    ) STRICT;

    CREATE TABLE passkeys (
      id INTEGER PRIMARY KEY,
      player_id INTEGER NOT NULL REFERENCES players (id),
      credential_id BLOB NOT NULL UNIQUE,
      public_key_jwk TEXT NOT NULL,
      alg INTEGER NOT NULL CHECK (alg IN (-7, -257)),
      sign_count INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE INDEX passkeys_player ON passkeys (player_id);

    CREATE TABLE sessions (
      token_hash BLOB PRIMARY KEY NOT NULL,
      player_id INTEGER NOT NULL REFERENCES players (id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX sessions_player ON sessions (player_id);

    CREATE TABLE challenges (
      id INTEGER PRIMARY KEY,
      challenge BLOB NOT NULL UNIQUE,
      purpose TEXT NOT NULL CHECK (purpose IN ('setup', 'invite', 'signin')),
      context TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE rate_limits (
      bucket TEXT PRIMARY KEY NOT NULL,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE rules (
      id INTEGER PRIMARY KEY,
      target INTEGER NOT NULL CHECK (target BETWEEN 1 AND 21),
      win_by INTEGER NOT NULL CHECK (win_by IN (1, 2)),
      sink_rule TEXT NOT NULL CHECK (sink_rule IN ('tally', 'points', 'ends_game')),
      sink_points INTEGER CHECK (
        (sink_rule = 'points' AND sink_points BETWEEN 1 AND 5)
        OR (sink_rule <> 'points' AND sink_points IS NULL)
      ),
      created_by INTEGER NOT NULL REFERENCES players (id),
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE seasons (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      started_by INTEGER NOT NULL REFERENCES players (id)
    ) STRICT;`,
  },
  {
    version: 3,
    // S3: anyone can ask for a sign-in challenge, and each request purges the expired
    // ones. Without an index that purge scans the table, so a flood would cost rows read
    // quadratically.
    sql: "CREATE INDEX challenges_expires ON challenges (expires_at);",
  },
  {
    version: 4,
    // S3: every new session purges the expired ones. Nothing caps a player's live
    // sessions, so a member scripting sign-ins could grow the table; without an index
    // every later sign-in would scan it.
    sql: "CREATE INDEX sessions_expires ON sessions (expires_at);",
  },
];

export const LATEST_VERSION = MIGRATIONS.at(-1)?.version ?? 0;
