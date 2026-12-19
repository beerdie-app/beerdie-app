// Forward-only schema migrations, applied in order by migrate.ts. Never edit or reorder a
// migration that has shipped: add a new one with the next version number.

export interface Migration {
  version: number;
  sql: string;
  // Runs after `sql`, in the same transaction, for what SQL alone can't do (SQLite has no
  // NFKC, say). Like the SQL, frozen once shipped: it must not call code that may change.
  backfill?: (sql: SqlStorage) => void;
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
  {
    version: 5,
    // S4: invite links. Only the token's SHA-256 is stored; its UNIQUE index serves every
    // redemption's lookup. `id` names an invite in the admin's revoke form, so the hash
    // never appears in a page. A `new` invite carries the display name, a `reenroll` one
    // (S5) the player; both kinds are allowed now, since changing a CHECK later would
    // mean rebuilding the table.
    sql: `CREATE TABLE invites (
      id INTEGER PRIMARY KEY,
      token_hash BLOB NOT NULL UNIQUE CHECK (length(token_hash) = 32),
      kind TEXT NOT NULL CHECK (kind IN ('new', 'reenroll')),
      display_name TEXT,
      player_id INTEGER REFERENCES players (id),
      created_by INTEGER NOT NULL REFERENCES players (id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      revoked_at INTEGER,
      CHECK (
        (kind = 'new' AND display_name IS NOT NULL AND player_id IS NULL)
        OR (kind = 'reenroll' AND player_id IS NOT NULL AND display_name IS NULL)
      )
    ) STRICT;`,
  },
  {
    version: 6,
    // S4: names must be unique by a key that folds case, width and composed form (SPEC.md
    // §3.13 #11). ALTER TABLE can't add a NOT NULL column without a default, so the column
    // is nullable and every insert sets it (src/players.ts). A unique index allows many
    // NULLs, so it can exist before the backfill.
    sql: `ALTER TABLE players ADD COLUMN display_name_key TEXT;
      CREATE UNIQUE INDEX players_display_name_key ON players (display_name_key);`,
    // A frozen copy of displayNameKey (src/players.ts) as of S4. Before S4 only setup
    // created players, so there is at most one row and no key can collide.
    backfill(sql) {
      const players = sql
        .exec<{ id: number; display_name: string }>("SELECT id, display_name FROM players")
        .toArray();
      for (const { id, display_name } of players) {
        const key = display_name
          .normalize("NFKC")
          .replace(/[\u{FE0E}\u{FE0F}]/gu, "")
          .toLowerCase()
          .normalize("NFKC")
          .replace(/\s+/gu, " ")
          .trim();
        sql.exec("UPDATE players SET display_name_key = ? WHERE id = ?", key, id);
      }
    },
  },
  {
    version: 7,
    // S5: what admins did, and recoveries. actor_id is NULL for a recovery, done by whoever
    // holds SETUP_TOKEN rather than by a player. target names a row ('player:2',
    // 'invite:5'), and detail holds facts that no row keeps, never a name or a secret:
    // names are looked up when the log is shown, so an anonymized player's never returns.
    // No CHECK on action: later slices add their own (rules, seasons, voids).
    //
    // setup_tokens holds the SHA-256 of every SETUP_TOKEN that setup or a recovery used,
    // so none of them opens setup again (meta.setup_token_hash keeps only the latest). It
    // starts with the one an existing league was set up with.
    //
    // Recovery and re-enroll redemption revoke the open links for and by the player, so
    // invites gets an index on each of those columns.
    sql: `CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      actor_id INTEGER REFERENCES players (id),
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
    ) STRICT;

    CREATE TABLE setup_tokens (
      token_hash BLOB PRIMARY KEY NOT NULL CHECK (length(token_hash) = 32)
    ) STRICT;
    INSERT INTO setup_tokens (token_hash)
      SELECT value FROM meta
      WHERE key = 'setup_token_hash' AND typeof(value) = 'blob' AND length(value) = 32;

    CREATE INDEX invites_created_by ON invites (created_by);
    CREATE INDEX invites_player ON invites (player_id);`,
  },
];

export const LATEST_VERSION = MIGRATIONS.at(-1)?.version ?? 0;
