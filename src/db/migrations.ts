// Forward-only schema migrations, applied in order by migrate.ts. Never edit or reorder a
// migration that has shipped: add a new one with the next version number.
//
// SQLite passes a CHECK, and skips a trigger's WHEN, when it evaluates to NULL. A CHECK
// or WHEN that combines a nullable column with AND, OR or `=` tests that column with
// IS NULL / IS NOT NULL, as the invites and games CHECKs do (migration 2's
// rules.sink_points CHECK doesn't, and lets ('points', NULL) through, which migration 13's
// trigger refuses), and gets a test of its NULL case.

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
  {
    version: 8,
    // S6: games, their four players, and the confirmations (SPEC.md §3.3). A game takes
    // the current season and rules when it is submitted. `winner` is stored because
    // under "ends the game" the winner can be behind on points.
    //
    // Every status and column of the full lifecycle is here now, with the CHECKs and the
    // foreign key that keep it, since changing those later would mean rebuilding the
    // table. S8 and S12 write the dispute, confirmation and void columns; the database
    // refuses what the lifecycle can't produce (§3.5): a confirmation time on a game that
    // was never confirmed (a voided one was), a void without who, when and why, a dispute
    // without who, a reason over 200 characters, or a confirmation by someone who isn't
    // one of the game's players.
    //
    // A player's open games are read from the open games (games_status), not from every
    // game they ever played, which grows for good: every member page counts the ones
    // waiting for them. Every submission counts the submitter's (games_submitted_by).
    sql: `CREATE TABLE games (
      id INTEGER PRIMARY KEY,
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'disputed', 'confirmed', 'expired', 'withdrawn', 'voided')
      ),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      submitted_by INTEGER NOT NULL REFERENCES players (id),
      season_id INTEGER NOT NULL REFERENCES seasons (id),
      rules_id INTEGER NOT NULL REFERENCES rules (id),
      played_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      score_a INTEGER NOT NULL CHECK (score_a BETWEEN 0 AND 99),
      score_b INTEGER NOT NULL CHECK (score_b BETWEEN 0 AND 99),
      winner TEXT NOT NULL CHECK (winner IN ('A', 'B')),
      dispute_by INTEGER REFERENCES players (id),
      dispute_reason TEXT CHECK (length(dispute_reason) <= 200),
      confirmed_at INTEGER,
      voided_by INTEGER REFERENCES players (id),
      voided_at INTEGER,
      void_reason TEXT CHECK (length(void_reason) BETWEEN 1 AND 200),
      CHECK ((status IN ('confirmed', 'voided')) = (confirmed_at IS NOT NULL)),
      CHECK (
        (status = 'voided')
        = (voided_by IS NOT NULL AND voided_at IS NOT NULL AND void_reason IS NOT NULL)
      ),
      CHECK (status <> 'disputed' OR dispute_by IS NOT NULL)
    ) STRICT;
    CREATE INDEX games_status ON games (status);
    CREATE INDEX games_submitted_by ON games (submitted_by, status);

    CREATE TABLE game_players (
      game_id INTEGER NOT NULL REFERENCES games (id),
      player_id INTEGER NOT NULL REFERENCES players (id),
      team TEXT NOT NULL CHECK (team IN ('A', 'B')),
      points INTEGER NOT NULL CHECK (points BETWEEN 0 AND 99),
      sinks INTEGER NOT NULL CHECK (sinks BETWEEN 0 AND 9),
      PRIMARY KEY (game_id, player_id)
    ) STRICT;

    CREATE TABLE confirmations (
      game_id INTEGER NOT NULL REFERENCES games (id),
      player_id INTEGER NOT NULL REFERENCES players (id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      confirmed_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, player_id),
      FOREIGN KEY (game_id, player_id) REFERENCES game_players (game_id, player_id)
    ) STRICT;`,
  },
  {
    version: 9,
    // S9: the standings read every confirmed game, so the last pass is kept in stats_cache
    // (one row per period: 'all' until S11 adds seasons) and reused while it stands
    // (src/stats/standings.ts). In the database rather than the DO's memory, so an evicted
    // DO doesn't pass over the games again, and a rolled-back transaction takes back what
    // it kept or cleared.
    //
    // The database clears it, so no write path (S8's confirm, S12's void, S15's import)
    // can forget to: when a confirmed game or a confirmed game's player is inserted, and
    // when a game becomes or stops being confirmed. Clearing an empty table writes nothing,
    // so an import pays nothing for it.
    //
    // Between those, a confirmed game never changes (CLAUDE.md), and the guards below make
    // the database refuse it too. A game becomes confirmed only with two players a side. A
    // confirmed or voided game keeps its id and its four players, and its row changes only
    // by a void: status and the voided_* columns, nothing else. Durable Object SQLite runs
    // with recursive_triggers off, so REPLACE deletes rows without firing delete triggers:
    // inserts are guarded as well, and no insert replaces a game, open or closed (nothing
    // writes over a game's id, and a REPLACE could confirm one the lineup check never
    // sees). Setting rowid, _rowid_ or oid doesn't fire UPDATE OF id, so the id guard
    // watches every update; game_players' key isn't its rowid, so its rowid is guarded on
    // its own. In a BEFORE INSERT without an explicit rowid, NEW.rowid is -1, so no row may
    // have a rowid below 1. An import still writes a closed game's row, then its four
    // players (the foreign key's order), and a closed game left a player short takes only
    // the missing one; the update guard can't check those, so the import validates its
    // lineups itself (S15). A stored row's status and game_id are NOT NULL, and the guards
    // otherwise use EXISTS, IS or IS NOT, so no WHEN here can evaluate to NULL.
    sql: `CREATE TABLE stats_cache (
      period TEXT PRIMARY KEY NOT NULL,
      tally TEXT NOT NULL CHECK (json_valid(tally))
    ) STRICT;

    CREATE TRIGGER games_confirmed_insert AFTER INSERT ON games
    WHEN NEW.status IS 'confirmed'
    BEGIN
      DELETE FROM stats_cache;
    END;

    CREATE TRIGGER games_confirmed_update AFTER UPDATE ON games
    WHEN OLD.status IS 'confirmed' OR NEW.status IS 'confirmed'
    BEGIN
      DELETE FROM stats_cache;
    END;

    CREATE TRIGGER game_players_confirmed_insert AFTER INSERT ON game_players
    WHEN EXISTS (SELECT 1 FROM games WHERE id = NEW.game_id AND status = 'confirmed')
    BEGIN
      DELETE FROM stats_cache;
    END;

    CREATE TRIGGER games_never_replaced BEFORE INSERT ON games
    WHEN EXISTS (SELECT 1 FROM games WHERE id = NEW.id)
    BEGIN
      SELECT RAISE(ABORT, 'a game is never replaced');
    END;

    CREATE TRIGGER games_id_fixed BEFORE UPDATE ON games
    WHEN NEW.id IS NOT OLD.id
    BEGIN
      SELECT RAISE(ABORT, 'a game keeps its id');
    END;

    CREATE TRIGGER games_closed_update BEFORE UPDATE ON games
    WHEN OLD.status IN ('confirmed', 'voided') AND NOT (
      OLD.status IS 'confirmed' AND NEW.status IS 'voided'
      AND NEW.id IS OLD.id AND NEW.revision IS OLD.revision
      AND NEW.submitted_by IS OLD.submitted_by AND NEW.season_id IS OLD.season_id
      AND NEW.rules_id IS OLD.rules_id AND NEW.played_at IS OLD.played_at
      AND NEW.updated_at IS OLD.updated_at AND NEW.expires_at IS OLD.expires_at
      AND NEW.score_a IS OLD.score_a AND NEW.score_b IS OLD.score_b
      AND NEW.winner IS OLD.winner AND NEW.dispute_by IS OLD.dispute_by
      AND NEW.dispute_reason IS OLD.dispute_reason AND NEW.confirmed_at IS OLD.confirmed_at
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never edited');
    END;

    CREATE TRIGGER games_confirmed_lineup BEFORE UPDATE ON games
    WHEN NEW.status IS 'confirmed' AND OLD.status IS NOT 'confirmed' AND (
      (SELECT COUNT(*) FROM game_players WHERE game_id = NEW.id AND team = 'A') IS NOT 2
      OR (SELECT COUNT(*) FROM game_players WHERE game_id = NEW.id AND team = 'B') IS NOT 2
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game has two players a side');
    END;

    CREATE TRIGGER games_closed_delete BEFORE DELETE ON games
    WHEN OLD.status IN ('confirmed', 'voided')
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never deleted');
    END;

    CREATE TRIGGER game_players_closed_insert BEFORE INSERT ON game_players
    WHEN EXISTS (
      SELECT 1 FROM games WHERE id = NEW.game_id AND status IN ('confirmed', 'voided')
    ) AND (
      (SELECT COUNT(*) FROM game_players WHERE game_id = NEW.game_id) >= 4
      OR (
        SELECT COUNT(*) FROM game_players WHERE game_id = NEW.game_id AND team = NEW.team
      ) >= 2
      OR EXISTS (
        SELECT 1 FROM game_players WHERE game_id = NEW.game_id AND player_id = NEW.player_id
      )
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never edited');
    END;

    CREATE TRIGGER game_players_closed_update BEFORE UPDATE ON game_players
    WHEN EXISTS (
      SELECT 1 FROM games
      WHERE id IN (OLD.game_id, NEW.game_id) AND status IN ('confirmed', 'voided')
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never edited');
    END;

    CREATE TRIGGER game_players_closed_delete BEFORE DELETE ON game_players
    WHEN EXISTS (
      SELECT 1 FROM games WHERE id = OLD.game_id AND status IN ('confirmed', 'voided')
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never edited');
    END;

    CREATE TRIGGER game_players_rowid_fixed BEFORE UPDATE ON game_players
    WHEN NEW.rowid IS NOT OLD.rowid
    BEGIN
      SELECT RAISE(ABORT, 'a game_players row keeps its rowid');
    END;

    CREATE TRIGGER game_players_rowid_positive AFTER INSERT ON game_players
    WHEN NEW.rowid < 1
    BEGIN
      SELECT RAISE(ABORT, 'a game_players row has a positive rowid');
    END;

    CREATE TRIGGER game_players_rowid_replace BEFORE INSERT ON game_players
    WHEN EXISTS (
      SELECT 1 FROM game_players AS kept JOIN games ON games.id = kept.game_id
      WHERE kept.rowid = NEW.rowid AND games.status IN ('confirmed', 'voided')
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never edited');
    END;`,
  },
  {
    version: 10,
    // S10: the player page. Its last 20 games walk game_players_player backwards from the
    // player's newest game (game_players' key starts with the game, so without it a
    // player's games are found by reading every row).
    //
    // Each player's Elo history comes from the same pass as stats_cache, kept as one row per
    // player (src/stats/standings.ts): a view of /players/:id reads one row, and a pass
    // writes one per player, however many games each has played. Not a row per game: a
    // clear would delete, and so write, about four rows per confirmed game.
    //
    // It is cleared with stats_cache, by the same three triggers, rewritten here with a
    // second DELETE and their WHENs unchanged: one trigger per change to the confirmed
    // games, clearing everything a pass wrote. Clearing an empty table writes nothing.
    sql: `CREATE INDEX game_players_player ON game_players (player_id, game_id);

    CREATE TABLE history_cache (
      player_id INTEGER PRIMARY KEY NOT NULL,
      history TEXT NOT NULL CHECK (json_valid(history))
    ) STRICT;

    DROP TRIGGER games_confirmed_insert;
    CREATE TRIGGER games_confirmed_insert AFTER INSERT ON games
    WHEN NEW.status IS 'confirmed'
    BEGIN
      DELETE FROM stats_cache;
      DELETE FROM history_cache;
    END;

    DROP TRIGGER games_confirmed_update;
    CREATE TRIGGER games_confirmed_update AFTER UPDATE ON games
    WHEN OLD.status IS 'confirmed' OR NEW.status IS 'confirmed'
    BEGIN
      DELETE FROM stats_cache;
      DELETE FROM history_cache;
    END;

    DROP TRIGGER game_players_confirmed_insert;
    CREATE TRIGGER game_players_confirmed_insert AFTER INSERT ON game_players
    WHEN EXISTS (SELECT 1 FROM games WHERE id = NEW.game_id AND status = 'confirmed')
    BEGIN
      DELETE FROM stats_cache;
      DELETE FROM history_cache;
    END;`,
  },
  {
    version: 11,
    // S11: seasons. One pass over the confirmed games keeps a stats_cache row for every
    // period, all time and each season, empty seasons included: a missing row means "pass
    // again", so a season with no row would cost a pass on every view until its first game.
    // Starting a season therefore clears what the last pass kept, as the triggers on games
    // do, and the next view writes the new season's row. Its Elo histories go with it, so no
    // trigger leaves one cache cleared and the other standing; the next pass would delete
    // them anyway. Clearing an empty table writes nothing.
    sql: `CREATE TRIGGER seasons_insert AFTER INSERT ON seasons
    BEGIN
      DELETE FROM stats_cache;
      DELETE FROM history_cache;
    END;`,
  },
  {
    version: 12,
    // S14: anonymizing a player takes their own words out of the games (decided with the
    // user after S9's fifth review). Their dispute reasons become NULL; no closed game the
    // app writes has one. A voided game must keep a void reason (migration 8's CHECK), so the
    // one they wrote becomes a fixed placeholder, and games_closed_update, which freezes
    // voided rows, is recreated to allow that one change: on a voided row, void_reason to the
    // placeholder, every other column as it was, and only once the admin who voided it is
    // anonymized (src/admin/players.ts sets that first, in the same transaction). A confirmed
    // row still changes only by a void, as in migration 9. A voided game doesn't count, so
    // nothing clears stats_cache for it. Every term is IS, EXISTS, or IN on the NOT NULL
    // status, so the WHEN never evaluates to NULL.
    //
    // A player anonymized before this migration can't be anonymized again, so it takes their
    // words out itself, as anonymizing now does (S14's security review). Their dispute reasons
    // are cleared on open, withdrawn and expired games only: no closed game the app wrote has
    // one, and games_closed_update would refuse the change, so one written by hand would
    // fail the migration and keep the league from starting.
    sql: `DROP TRIGGER games_closed_update;
    CREATE TRIGGER games_closed_update BEFORE UPDATE ON games
    WHEN OLD.status IN ('confirmed', 'voided') AND NOT (
      NEW.id IS OLD.id AND NEW.revision IS OLD.revision
      AND NEW.submitted_by IS OLD.submitted_by AND NEW.season_id IS OLD.season_id
      AND NEW.rules_id IS OLD.rules_id AND NEW.played_at IS OLD.played_at
      AND NEW.updated_at IS OLD.updated_at AND NEW.expires_at IS OLD.expires_at
      AND NEW.score_a IS OLD.score_a AND NEW.score_b IS OLD.score_b
      AND NEW.winner IS OLD.winner AND NEW.dispute_by IS OLD.dispute_by
      AND NEW.dispute_reason IS OLD.dispute_reason AND NEW.confirmed_at IS OLD.confirmed_at
      AND (
        (OLD.status IS 'confirmed' AND NEW.status IS 'voided')
        OR (
          OLD.status IS 'voided' AND NEW.status IS 'voided'
          AND NEW.voided_by IS OLD.voided_by AND NEW.voided_at IS OLD.voided_at
          AND NEW.void_reason IS 'Removed when its author was anonymized.'
          AND EXISTS (SELECT 1 FROM players WHERE id = OLD.voided_by AND anonymized = 1)
        )
      )
    )
    BEGIN
      SELECT RAISE(ABORT, 'a confirmed game is never edited');
    END;

    UPDATE games SET dispute_reason = NULL
    WHERE dispute_reason IS NOT NULL AND status NOT IN ('confirmed', 'voided')
      AND dispute_by IN (SELECT id FROM players WHERE anonymized = 1);
    UPDATE games SET void_reason = 'Removed when its author was anonymized.'
    WHERE status = 'voided' AND void_reason IS NOT 'Removed when its author was anonymized.'
      AND voided_by IN (SELECT id FROM players WHERE anonymized = 1);`,
  },
  {
    version: 13,
    // S15: the import is the first writer of rules rows from untrusted input (S7's note).
    // Migration 2's CHECK lets ('points', NULL) through, since SQLite passes a CHECK that
    // evaluates to NULL, and such a row as the current rules would make /admin and the game
    // form throw with no fix in the app. The import refuses it with a message first
    // (src/export/import.ts); this is the database's own refusal. SQLite can't change a CHECK
    // without rebuilding the table, so it is a trigger.
    //
    // Rows were already never changed by the app (§3.3: a rules change adds a row); now the
    // database refuses it too. Recursive triggers are off, so the delete half of a REPLACE
    // skips delete triggers: an insert over an existing id is refused as well. Every update
    // is refused, so setting rowid, _rowid_ or oid is too. In a BEFORE INSERT without an
    // explicit id, NEW.id is -1, which no row has. Each WHEN uses IS or EXISTS, so none can
    // evaluate to NULL.
    sql: `CREATE TRIGGER rules_sink_points BEFORE INSERT ON rules
    WHEN NEW.sink_rule IS 'points' AND NEW.sink_points IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'sinks that score need points per sink');
    END;

    CREATE TRIGGER rules_never_replaced BEFORE INSERT ON rules
    WHEN EXISTS (SELECT 1 FROM rules WHERE id = NEW.id)
    BEGIN
      SELECT RAISE(ABORT, 'rules are never replaced');
    END;

    CREATE TRIGGER rules_never_updated BEFORE UPDATE ON rules
    BEGIN
      SELECT RAISE(ABORT, 'rules are never changed');
    END;

    CREATE TRIGGER rules_never_deleted BEFORE DELETE ON rules
    BEGIN
      SELECT RAISE(ABORT, 'rules are never deleted');
    END;`,
  },
];

export const LATEST_VERSION = MIGRATIONS.at(-1)?.version ?? 0;
