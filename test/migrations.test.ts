import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { migrate } from "../src/db/migrate";
import { LATEST_VERSION, MIGRATIONS } from "../src/db/migrations";
import {
  EXPIRE_SQL,
  OPEN_GAME_COUNT_SQL,
  OPEN_GAME_PLAYERS_SQL,
  OPEN_GAMES_SQL,
  PLAYER_GAME_PLAYERS_SQL,
  PLAYER_GAMES_SQL,
  RECENT_PLAYERS_SQL,
  RECENT_RESULTS_SQL,
  WAITING_COUNT_SQL,
} from "../src/games/service";
import { leagueStub, withNewerSchema } from "./helpers/schema";

// Applied migration versions, in the order they were recorded.
function appliedVersions(storage: DurableObjectStorage): number[] {
  return storage.sql
    .exec<{ version: number }>("SELECT version FROM schema_migrations ORDER BY rowid")
    .toArray()
    .map(({ version }) => version);
}

const ALL_VERSIONS = Array.from({ length: LATEST_VERSION }, (_, index) => index + 1);

// Our own schema objects; workerd's internal `_cf_*` tables and SQLite's own are excluded.
function schema(storage: DurableObjectStorage) {
  return storage.sql
    .exec<{ type: string; name: string; sql: string | null }>(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
       ORDER BY type, name`,
    )
    .toArray();
}

function metaRows(storage: DurableObjectStorage) {
  return storage.sql
    .exec<{ key: string; value: string | number }>("SELECT key, value FROM meta ORDER BY key")
    .toArray();
}

it("applies migrations to an empty database", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());

  await runInDurableObject(stub, (_instance, state) => {
    expect(appliedVersions(state.storage)).toEqual(ALL_VERSIONS);
    expect(schema(state.storage).map(({ type, name }) => `${type} ${name}`)).toEqual([
      "index challenges_expires",
      "index game_players_player",
      "index games_status",
      "index games_submitted_by",
      "index invites_created_by",
      "index invites_player",
      "index passkeys_player",
      "index players_display_name_key",
      "index sessions_expires",
      "index sessions_player",
      "table audit_log",
      "table challenges",
      "table confirmations",
      "table game_players",
      "table games",
      "table history_cache",
      "table invites",
      "table meta",
      "table passkeys",
      "table players",
      "table rate_limits",
      "table rules",
      "table schema_migrations",
      "table seasons",
      "table sessions",
      "table setup_tokens",
      "table stats_cache",
      "trigger game_players_closed_delete",
      "trigger game_players_closed_insert",
      "trigger game_players_closed_update",
      "trigger game_players_confirmed_insert",
      "trigger game_players_rowid_fixed",
      "trigger game_players_rowid_positive",
      "trigger game_players_rowid_replace",
      "trigger games_closed_delete",
      "trigger games_closed_update",
      "trigger games_confirmed_insert",
      "trigger games_confirmed_lineup",
      "trigger games_confirmed_update",
      "trigger games_id_fixed",
      "trigger games_never_replaced",
      "trigger rules_never_deleted",
      "trigger rules_never_replaced",
      "trigger rules_never_updated",
      "trigger rules_sink_points",
      "trigger seasons_insert",
    ]);
    expect(metaRows(state.storage).map(({ key }) => key)).toEqual(["created_at", "instance_id"]);
  });
});

// Anyone can ask for a sign-in challenge, and every request purges the expired ones. A
// full scan there would make a flood of requests cost rows read quadratically.
it("expired challenges are found through an index", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const plan = state.storage.sql
      .exec<{ detail: string }>("EXPLAIN QUERY PLAN DELETE FROM challenges WHERE expires_at <= 0")
      .toArray()
      .map(({ detail }) => detail);
    expect(plan).toEqual([expect.stringMatching(/USING (COVERING )?INDEX challenges_expires/)]);
  });
});

// Every new session purges the expired ones. Nothing caps a player's live sessions, so a
// member scripting sign-ins could grow the table, and a full scan there would make every
// later sign-in pay for it.
it("expired sessions are found through an index", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const plan = state.storage.sql
      .exec<{ detail: string }>("EXPLAIN QUERY PLAN DELETE FROM sessions WHERE expires_at <= 0")
      .toArray()
      .map(({ detail }) => detail);
    expect(plan).toEqual([expect.stringMatching(/USING (COVERING )?INDEX sessions_expires/)]);
  });
});

// Every invite redemption looks its token up, valid or not, so a full scan would let
// anyone make redemptions cost more by getting admins to create invites.
it("invites are found by token hash through an index", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const plan = state.storage.sql
      .exec<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT id, kind, display_name, player_id FROM invites
         WHERE token_hash = x'00'
           AND used_at IS NULL AND revoked_at IS NULL AND expires_at > 0`,
      )
      .toArray()
      .map(({ detail }) => detail);
    expect(plan).toEqual([
      expect.stringMatching(/USING INDEX sqlite_autoindex_invites_\d \(token_hash=\?\)/),
    ]);
  });
});

// The query plan of each statement, one detail line per step.
function plan(
  storage: DurableObjectStorage,
  statement: string,
  ...bindings: SqlStorageValue[]
): string[] {
  return storage.sql
    .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, ...bindings)
    .toArray()
    .map(({ detail }) => detail);
}

// S5: a re-enrollment and a recovery revoke the player's passkeys and sessions, and the
// open links for and by them; recovery finds the player by name, and every /setup request
// looks its token up among the used ones.
it("recovery and re-enrollment find their rows through indexes", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { storage } = state;
    expect(plan(storage, "DELETE FROM passkeys WHERE player_id = 1")).toEqual([
      expect.stringMatching(/USING (COVERING )?INDEX passkeys_player \(player_id=\?\)/),
    ]);
    expect(plan(storage, "DELETE FROM sessions WHERE player_id = 1")).toEqual([
      expect.stringMatching(/USING (COVERING )?INDEX sessions_player \(player_id=\?\)/),
    ]);
    expect(
      plan(
        storage,
        `UPDATE invites SET revoked_at = 0 WHERE created_by = 1
         AND used_at IS NULL AND revoked_at IS NULL AND expires_at > 0`,
      ),
    ).toEqual([expect.stringMatching(/USING INDEX invites_created_by \(created_by=\?\)/)]);
    expect(
      plan(
        storage,
        `UPDATE invites SET revoked_at = 0 WHERE kind = 'reenroll' AND player_id = 1
         AND used_at IS NULL AND revoked_at IS NULL AND expires_at > 0`,
      ),
    ).toEqual([expect.stringMatching(/USING INDEX invites_player \(player_id=\?\)/)]);
    expect(
      plan(
        storage,
        `SELECT id, display_name, webauthn_user_id FROM players
         WHERE display_name_key = 'ada' AND status = 'active'`,
      ),
    ).toEqual([
      expect.stringMatching(/USING INDEX players_display_name_key \(display_name_key=\?\)/),
    ]);
    expect(plan(storage, "SELECT 1 FROM setup_tokens WHERE token_hash = x'00'")).toEqual([
      expect.stringMatching(
        /USING COVERING INDEX sqlite_autoindex_setup_tokens_\d \(token_hash=\?\)/,
      ),
    ]);
  });
});

// S6: every member page counts the games waiting for the player, the home page lists
// their open games, and every submission counts the submitter's open games. Each must
// cost what the open games cost, not the player's whole history: closed games pile up
// for good, and (from S8) anyone could add to another player's by submitting games that
// name them and withdrawing them. So the player's queries start from the open games, and
// these are the service's own statements, not copies.
it("the waiting list, open games and open-game cap read only open games", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { storage } = state;
    expect(plan(storage, OPEN_GAME_COUNT_SQL, 1)).toEqual([
      expect.stringMatching(
        /USING COVERING INDEX games_submitted_by \(submitted_by=\? AND status=\?\)/,
      ),
    ]);
    for (const [name, statement] of Object.entries({
      WAITING_COUNT_SQL,
      OPEN_GAMES_SQL,
      OPEN_GAME_PLAYERS_SQL,
    })) {
      const steps = plan(storage, statement, 1);
      expect(steps[0], name).toMatch(
        /^SEARCH games USING (COVERING )?INDEX games_status \(status=\?\)/,
      );
      expect(
        steps.filter((step) => /^SCAN /.test(step)),
        name,
      ).toEqual([]);
    }
  });
});

// S8: expiry runs before anything reads games, every member page included, and the home
// page lists the latest confirmed games. Both must cost what the open games and the last
// ten results cost, not the whole history: the expiry finds open games through
// games_status, and the results walk it backwards from the newest, without a sort.
it("expiry and recent results read only what they need", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { storage } = state;
    expect(plan(storage, EXPIRE_SQL, 0)).toEqual([
      expect.stringMatching(/^SEARCH games USING INDEX games_status \(status=\?\)/),
    ]);
    const recent = plan(storage, RECENT_RESULTS_SQL);
    expect(recent[0]).toMatch(/^SEARCH games USING (COVERING )?INDEX games_status \(status=\?\)/);
    expect(recent.filter((step) => /^SCAN |TEMP B-TREE/.test(step))).toEqual([]);
    // Everyone in those games: looked up by game, for the ten ids the subquery takes from
    // games_status. Sorting at most 40 rows by name is fine.
    const players = plan(storage, RECENT_PLAYERS_SQL);
    expect(players[0]).toMatch(
      /^SEARCH game_players USING (COVERING )?INDEX sqlite_autoindex_game_players_\d \(game_id=\?\)/,
    );
    expect(players.filter((step) => /^SCAN /.test(step))).toEqual([]);
    expect(players).toContainEqual(
      expect.stringMatching(/^SEARCH games USING (COVERING )?INDEX games_status \(status=\?\)/),
    );
  });
});

// S10: a player's page lists their last 20 games of any status. A player's games pile up
// for good, and anyone can add to them by submitting games that name them and withdrawing
// them, so the page walks game_players_player backwards from their newest game, without a
// sort, and reads only those 20.
it("a player's last 20 games read only those games", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { storage } = state;
    const games = plan(storage, PLAYER_GAMES_SQL, 1);
    expect(games[0]).toMatch(
      /^SEARCH mine USING COVERING INDEX game_players_player \(player_id=\?\)/,
    );
    expect(games.filter((step) => /^SCAN |TEMP B-TREE/.test(step))).toEqual([]);
    // Everyone in those games: looked up by game, for the 20 ids the subquery takes from
    // game_players_player. Sorting at most 80 rows by name is fine.
    const players = plan(storage, PLAYER_GAME_PLAYERS_SQL, 1);
    expect(players[0]).toMatch(
      /^SEARCH game_players USING (COVERING )?INDEX sqlite_autoindex_game_players_\d \(game_id=\?\)/,
    );
    expect(players.filter((step) => /^SCAN /.test(step))).toEqual([]);
    expect(players).toContainEqual(
      expect.stringMatching(
        /^SEARCH game_players USING COVERING INDEX game_players_player \(player_id=\?\)/,
      ),
    );
  });
});

// S6: what S8 and S12 rely on is kept by the database as well as the service, since
// changing a CHECK or a foreign key later means rebuilding the table. A game has a
// confirmation time exactly when it was confirmed (voided ones were); a void records who,
// when and why; a dispute records who; reasons stay within 200 characters; and a
// confirmation belongs to one of the game's own players.
it("the games tables refuse rows that break the game lifecycle", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    for (const id of [1, 2, 3, 4, 5]) {
      sql.exec(
        `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
         VALUES (?, ?, ?, ?, 0)`,
        id,
        `P${id}`,
        `p${id}`,
        crypto.getRandomValues(new Uint8Array(16)),
      );
    }
    sql.exec("INSERT INTO seasons (id, name, started_at, started_by) VALUES (1, 'Season 1', 0, 1)");
    sql.exec(
      `INSERT INTO rules (id, target, win_by, sink_rule, created_by, created_at)
       VALUES (1, 7, 2, 'tally', 1, 0)`,
    );
    const insertGame = (columns: Record<string, SqlStorageValue>) => {
      const row: Record<string, SqlStorageValue> = {
        status: "pending",
        revision: 1,
        submitted_by: 1,
        season_id: 1,
        rules_id: 1,
        played_at: 0,
        updated_at: 0,
        expires_at: 1,
        score_a: 7,
        score_b: 5,
        winner: "A",
        ...columns,
      };
      const names = Object.keys(row);
      sql.exec(
        `INSERT INTO games (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        ...Object.values(row),
      );
    };
    const reason = (length: number) => "x".repeat(length);
    const voided = { status: "voided", confirmed_at: 1, voided_by: 1, voided_at: 2 };

    // One row for each status, as the lifecycle leaves it.
    insertGame({ id: 1 });
    insertGame({ status: "disputed", dispute_by: 2 });
    insertGame({ status: "disputed", dispute_by: 2, dispute_reason: reason(200) });
    insertGame({ status: "confirmed", confirmed_at: 1 });
    insertGame({ ...voided, void_reason: reason(200) });
    insertGame({ status: "expired" });
    insertGame({ status: "withdrawn", dispute_by: 2 });

    const refused: [string, Record<string, SqlStorageValue>][] = [
      ["a pending game with a confirmation time", { confirmed_at: 1 }],
      ["an expired game with a confirmation time", { status: "expired", confirmed_at: 1 }],
      ["a confirmed game without a confirmation time", { status: "confirmed" }],
      [
        "a voided game without a confirmation time",
        { ...voided, confirmed_at: null, void_reason: "x" },
      ],
      ["a voided game without a reason", voided],
      ["a voided game with an empty reason", { ...voided, void_reason: "" }],
      ["a void reason over 200 characters", { ...voided, void_reason: reason(201) }],
      ["a voided game without who voided it", { ...voided, voided_by: null, void_reason: "x" }],
      [
        "void columns on a game that isn't voided",
        { status: "confirmed", confirmed_at: 1, voided_by: 1, voided_at: 2, void_reason: "x" },
      ],
      ["a disputed game without who disputed it", { status: "disputed" }],
      [
        "a dispute reason over 200 characters",
        { status: "disputed", dispute_by: 2, dispute_reason: reason(201) },
      ],
    ];
    for (const [label, columns] of refused) {
      expect(() => insertGame(columns), label).toThrow(/CHECK constraint failed/);
    }

    for (const [player, team] of [
      [1, "A"],
      [2, "A"],
      [3, "B"],
      [4, "B"],
    ] as const) {
      sql.exec(
        "INSERT INTO game_players (game_id, player_id, team, points, sinks) VALUES (1, ?, ?, 0, 0)",
        player,
        team,
      );
    }
    sql.exec(
      "INSERT INTO confirmations (game_id, player_id, revision, confirmed_at) VALUES (1, 2, 1, 0)",
    );
    // Player 5 isn't in game 1.
    expect(() =>
      sql.exec(
        "INSERT INTO confirmations (game_id, player_id, revision, confirmed_at) VALUES (1, 5, 1, 0)",
      ),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });
});

// S11: one pass keeps a row for every season, empty ones included, since a missing row means
// "pass again" (SPEC.md §3.7). So starting a season clears the kept pass, and the Elo
// histories with it, as the triggers on games do: the next view writes every period's row.
// S7's note, built in S15: the import is the first writer of rules rows from untrusted
// input, and migration 2's CHECK passes ('points', NULL), since SQLite passes a CHECK that
// evaluates to NULL. Such a row as the current rules would make /admin and the game form
// throw, with no fix in the app. Rows are never changed once written (§3.3), and now the
// database refuses it too: no update, no delete, and no INSERT OR REPLACE, whose delete half
// skips delete triggers.
it("rules rows need points per sink when sinks score points, and never change", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    sql.exec(
      `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
       VALUES (1, 'P1', 'p1', randomblob(16), 0)`,
    );
    const insert = (
      id: number,
      sinkRule: string | null,
      sinkPoints: number | null,
      verb = "INSERT",
    ) =>
      sql.exec(
        `${verb} INTO rules (id, target, win_by, sink_rule, sink_points, created_by, created_at)
         VALUES (?, 7, 2, ?, ?, 1, 0)`,
        id,
        sinkRule,
        sinkPoints,
      );
    const rows = () => sql.exec("SELECT * FROM rules ORDER BY id").toArray();

    expect(() => insert(1, "points", null)).toThrow("sinks that score need points per sink");
    // NULL in either column is refused by NOT NULL or the trigger, never let through.
    expect(() => insert(1, null, null)).toThrow();
    insert(1, "tally", null);
    insert(2, "points", 2);
    insert(3, "ends_game", null);
    const kept = rows();
    expect(kept).toHaveLength(3);

    for (const statement of [
      "UPDATE rules SET target = 9 WHERE id = 1",
      "UPDATE rules SET sink_points = NULL WHERE id = 2",
      "UPDATE rules SET created_at = created_at WHERE id = 1",
      "UPDATE OR REPLACE rules SET id = 3 WHERE id = 1",
      "UPDATE rules SET rowid = 9 WHERE id = 1",
      "UPDATE rules SET _rowid_ = 9 WHERE id = 1",
      "UPDATE rules SET oid = 9 WHERE id = 1",
    ]) {
      expect(() => sql.exec(statement), statement).toThrow("rules are never changed");
    }
    expect(() => sql.exec("DELETE FROM rules WHERE id = 3")).toThrow("rules are never deleted");
    for (const verb of ["INSERT OR REPLACE", "REPLACE"]) {
      expect(() => insert(2, "tally", null, verb), verb).toThrow("rules are never replaced");
    }
    expect(() => insert(2, "tally", null)).toThrow("rules are never replaced");
    expect(rows()).toEqual(kept);
  });
});

it("starting a season clears the kept pass and the Elo histories", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    sql.exec(
      `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
       VALUES (1, 'P1', 'p1', randomblob(16), 0)`,
    );
    sql.exec("INSERT INTO stats_cache (period, tally) VALUES ('all', '{}'), ('1', '{}')");
    sql.exec("INSERT INTO history_cache (player_id, history) VALUES (1, '{}')");
    sql.exec("INSERT INTO seasons (name, started_at, started_by) VALUES ('Season 1', 0, 1)");
    expect(sql.exec("SELECT period FROM stats_cache").toArray()).toEqual([]);
    expect(sql.exec("SELECT player_id FROM history_cache").toArray()).toEqual([]);
    // A REPLACE inserts too, so it fires the same trigger.
    sql.exec("INSERT INTO stats_cache (period, tally) VALUES ('all', '{}'), ('1', '{}')");
    sql.exec("INSERT INTO history_cache (player_id, history) VALUES (1, '{}')");
    sql.exec(
      "INSERT OR REPLACE INTO seasons (id, name, started_at, started_by) VALUES (1, 'S1', 0, 1)",
    );
    expect(sql.exec("SELECT period FROM stats_cache").toArray()).toEqual([]);
    expect(sql.exec("SELECT player_id FROM history_cache").toArray()).toEqual([]);
  });
});

// S9: the standings' last pass is kept until the confirmed games change (migration 9), and
// triggers clear it when they do. Between those changes a confirmed game never changes
// (CLAUDE.md), and the database refuses it too: a confirmed or voided game keeps its id, its
// row and its four players, two a side, REPLACE and the rowid aliases included. Its row
// changes only by a void, and a game becomes confirmed only with two players a side. An
// open game's players are still replaced by an edit, and an import still writes a closed
// game's row and then its players.
it("a confirmed or voided game keeps its players and is never deleted", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    for (const id of [1, 2, 3, 4, 5, 6]) {
      sql.exec(
        `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
         VALUES (?, ?, ?, randomblob(16), 0)`,
        id,
        `P${id}`,
        `p${id}`,
      );
    }
    sql.exec(
      `INSERT INTO seasons (id, name, started_at, started_by)
       VALUES (1, 'Season 1', 0, 1), (2, 'Season 2', 1, 1)`,
    );
    sql.exec(
      `INSERT INTO rules (id, target, win_by, sink_rule, created_by, created_at)
       VALUES (1, 7, 2, 'tally', 1, 0), (2, 7, 1, 'tally', 1, 0)`,
    );
    // A kept pass with an Elo history (S10), and whether it is still there. The triggers
    // clear both together, so they are never found apart.
    const keep = () => {
      sql.exec(
        "INSERT INTO stats_cache (period, tally) VALUES ('all', '{}') ON CONFLICT DO NOTHING",
      );
      sql.exec(
        "INSERT INTO history_cache (player_id, history) VALUES (1, '{}') ON CONFLICT DO NOTHING",
      );
    };
    const kept = () => {
      const pass = sql.exec("SELECT 1 FROM stats_cache").toArray().length > 0;
      const history = sql.exec("SELECT 1 FROM history_cache").toArray().length > 0;
      expect(history, "the Elo history is cleared with the pass").toBe(pass);
      return pass;
    };
    const insertGame = (id: number, status: string, verb = "INSERT") =>
      sql.exec(
        `${verb} INTO games (id, status, revision, submitted_by, season_id, rules_id,
           played_at, updated_at, expires_at, score_a, score_b, winner, confirmed_at,
           voided_by, voided_at, void_reason)
         VALUES (?, ?, 1, 1, 1, 1, 0, 0, 1, 7, 5, 'A', ?, ?, ?, ?)`,
        id,
        status,
        status === "confirmed" || status === "voided" ? 0 : null,
        ...(status === "voided" ? [1, 0, "twice"] : [null, null, null]),
      );
    const insertPlayer = (gameId: number, playerId: number, team: string, verb = "INSERT") =>
      sql.exec(
        `${verb} INTO game_players (game_id, player_id, team, points, sinks) VALUES (?, ?, ?, 0, 0)`,
        gameId,
        playerId,
        team,
      );
    // Game 1 is pending, 2 confirmed, 3 voided, written as an import writes them: the row,
    // then the players. Game 1 has player 4 where the others have 5.
    for (const [id, status, last] of [
      [1, "pending", 4],
      [2, "confirmed", 5],
      [3, "voided", 5],
    ] as const) {
      keep();
      insertGame(id, status);
      // A confirmed game's row clears the kept pass; a pending or voided one doesn't.
      expect(kept(), `${status} game row`).toBe(status !== "confirmed");
      keep();
      for (const [player, team] of [
        [1, "A"],
        [2, "A"],
        [3, "B"],
      ] as const) {
        insertPlayer(id, player, team);
      }
      // So do its players: a view between the row and them would have kept a partial pass.
      expect(kept(), `${status} game's players`).toBe(status !== "confirmed");
      insertPlayer(id, last, "B");
      sql.exec("DELETE FROM stats_cache");
      sql.exec("DELETE FROM history_cache");
    }
    // Game 4 is pending with no players yet, so no foreign key stands in for a guard.
    insertGame(4, "pending");
    const rowidAliases = ["rowid", "_rowid_", "oid"];

    for (const id of [2, 3]) {
      const edited = /a confirmed game is never edited/;
      expect(() => sql.exec("UPDATE game_players SET points = 1 WHERE game_id = ?", id)).toThrow(
        edited,
      );
      expect(() => sql.exec("DELETE FROM game_players WHERE game_id = ?", id)).toThrow(edited);
      // REPLACE deletes without firing delete triggers, so inserts are refused too.
      expect(() => insertPlayer(id, 1, "B", "INSERT OR REPLACE")).toThrow(edited);
      expect(() => insertPlayer(id, 6, "B")).toThrow(edited);
      // Nor can a player be moved from an open game into it.
      expect(() =>
        sql.exec("UPDATE game_players SET game_id = ? WHERE game_id = 1 AND player_id = 4", id),
      ).toThrow(edited);
      expect(() => sql.exec("DELETE FROM games WHERE id = ?", id)).toThrow(
        /a confirmed game is never deleted/,
      );
      expect(() => insertGame(id, "pending", "INSERT OR REPLACE")).toThrow(
        /a game is never replaced/,
      );
      expect(() => sql.exec("UPDATE OR REPLACE games SET id = ? WHERE id = 1", id)).toThrow(
        /a game keeps its id/,
      );

      // Setting a rowid alias changes the id without naming it.
      for (const alias of rowidAliases) {
        expect(() => sql.exec(`UPDATE OR REPLACE games SET ${alias} = ? WHERE id = 4`, id)).toThrow(
          /a game keeps its id/,
        );
      }
      // game_players' key isn't its rowid, so a REPLACE on the rowid of one of a closed
      // game's players would delete it, by an update or an insert.
      const { rowid } = sql
        .exec<{ rowid: number }>(
          "SELECT rowid FROM game_players WHERE game_id = ? AND player_id = 1",
          id,
        )
        .one();
      for (const alias of rowidAliases) {
        expect(() =>
          sql.exec(
            `UPDATE OR REPLACE game_players SET ${alias} = ? WHERE game_id = 1 AND player_id = 4`,
            rowid,
          ),
        ).toThrow(/a game_players row keeps its rowid/);
        expect(() =>
          sql.exec(
            `INSERT OR REPLACE INTO game_players (${alias}, game_id, player_id, team, points, sinks)
             VALUES (?, 1, 6, 'B', 0, 0)`,
            rowid,
          ),
        ).toThrow(edited);
      }

      // The row itself: no new score, date or season, and no way back to open, which would
      // let its players be edited.
      for (const change of [
        "score_a = 0, score_b = 7, winner = 'B'",
        "played_at = 1",
        "season_id = 2",
        `status = 'pending', confirmed_at = NULL, voided_by = NULL, voided_at = NULL,
         void_reason = NULL`,
      ]) {
        expect(() => sql.exec(`UPDATE games SET ${change} WHERE id = ?`, id)).toThrow(edited);
      }
    }
    // A void undone, and a void that changes anything else: every column but the id (its
    // own guard), status and the voided_* columns, each to a value its CHECKs allow.
    expect(() =>
      sql.exec(
        `UPDATE games SET status = 'confirmed', voided_by = NULL, voided_at = NULL,
           void_reason = NULL
         WHERE id = 3`,
      ),
    ).toThrow(/a confirmed game is never edited/);
    for (const change of [
      "revision = 2",
      "submitted_by = 2",
      "season_id = 2",
      "rules_id = 2",
      "played_at = 1",
      "updated_at = 1",
      "expires_at = 2",
      "score_a = 6",
      "score_b = 4",
      "winner = 'B'",
      "dispute_by = 2",
      "dispute_reason = 'x'",
      "confirmed_at = 1",
    ]) {
      expect(
        () =>
          sql.exec(
            `UPDATE games SET status = 'voided', voided_by = 1, voided_at = 0,
               void_reason = 'x', ${change}
             WHERE id = 2`,
          ),
        change,
      ).toThrow(/a confirmed game is never edited/);
    }
    // Only a confirmed game becomes voided: a voided game's void stays as it is, and a
    // confirmed game takes no voided_* column without becoming voided.
    for (const change of ["voided_by = 2", "voided_at = 1", "void_reason = 'y'"]) {
      expect(() => sql.exec(`UPDATE games SET ${change} WHERE id = 3`), change).toThrow(
        /a confirmed game is never edited/,
      );
    }
    expect(() => sql.exec("UPDATE games SET void_reason = 'x' WHERE id = 2")).toThrow(
      /a confirmed game is never edited/,
    );
    expect(
      sql
        .exec(
          `SELECT games.id, games.status, SUM(points) AS points, COUNT(*) AS players
           FROM games JOIN game_players ON game_players.game_id = games.id
           GROUP BY games.id ORDER BY games.id`,
        )
        .toArray(),
    ).toEqual([
      { id: 1, status: "pending", points: 0, players: 4 },
      { id: 2, status: "confirmed", points: 0, players: 4 },
      { id: 3, status: "voided", points: 0, players: 4 },
    ]);
    expect(sql.exec("SELECT id FROM games ORDER BY id").toArray()).toEqual(
      [1, 2, 3, 4].map((id) => ({ id })),
    );

    // Two a side: a closed game left one player short takes only the missing one.
    insertGame(5, "confirmed");
    for (const [player, team] of [
      [1, "A"],
      [2, "A"],
      [3, "B"],
    ] as const) {
      insertPlayer(5, player, team);
    }
    expect(() => insertPlayer(5, 6, "A")).toThrow(/a confirmed game is never edited/);
    insertPlayer(5, 6, "B");

    // An open game becomes confirmed only with two players a side.
    const confirmGame = (id: number) =>
      sql.exec("UPDATE games SET status = 'confirmed', confirmed_at = 0 WHERE id = ?", id);
    const twoASide = /a confirmed game has two players a side/;
    insertGame(6, "pending");
    for (const [player, team] of [
      [1, "A"],
      [2, "A"],
      [3, "A"],
      [4, "B"],
    ] as const) {
      insertPlayer(6, player, team);
    }
    expect(() => confirmGame(6)).toThrow(twoASide);
    insertGame(7, "pending");
    for (const [player, team] of [
      [1, "A"],
      [2, "A"],
      [3, "B"],
    ] as const) {
      insertPlayer(7, player, team);
    }
    expect(() => confirmGame(7)).toThrow(twoASide);
    insertPlayer(7, 4, "B");
    keep();
    confirmGame(7);
    expect(kept()).toBe(false);
    // Each side is counted: one short on A, one over on B.
    for (const [id, lineup] of [
      [
        8,
        [
          [1, "A"],
          [2, "B"],
          [3, "B"],
        ],
      ],
      [
        9,
        [
          [1, "A"],
          [2, "A"],
          [3, "B"],
          [4, "B"],
          [5, "B"],
        ],
      ],
    ] as const) {
      insertGame(id, "pending");
      for (const [player, team] of lineup) insertPlayer(id, player, team);
      expect(() => confirmGame(id), `game ${id}`).toThrow(twoASide);
    }
    // Nor is a game's row ever replaced: REPLACE would write a confirmed row the lineup
    // check never sees, or an open one over its players.
    expect(() => insertGame(6, "confirmed", "INSERT OR REPLACE")).toThrow(
      /a game is never replaced/,
    );
    expect(() => insertGame(1, "pending", "INSERT OR REPLACE")).toThrow(/a game is never replaced/);

    // No player row takes a rowid below 1: a BEFORE INSERT sees -1 for a row given none,
    // and the REPLACE guard relies on no row having it.
    for (const rowid of [-1, 0]) {
      expect(() =>
        sql.exec(
          `INSERT INTO game_players (rowid, game_id, player_id, team, points, sinks)
           VALUES (?, 4, 1, 'A', 0, 0)`,
          rowid,
        ),
      ).toThrow(/a game_players row has a positive rowid/);
    }
    insertPlayer(4, 1, "A");

    // An open game's players can still change, as an edit replaces them, and the kept
    // pass stands.
    keep();
    sql.exec("UPDATE game_players SET points = 1 WHERE game_id = 1");
    sql.exec("DELETE FROM game_players WHERE game_id = 1");
    expect(kept()).toBe(true);
    // A void clears it: the game stops counting.
    sql.exec(
      `UPDATE games SET status = 'voided', voided_by = 1, voided_at = 0, void_reason = 'x'
       WHERE id = 2`,
    );
    expect(kept()).toBe(false);
  });
});

// S14 (decided with the user after S9's fifth review): anonymizing a player takes their words
// out of the games, and a voided game can't lose its void reason (migration 8's CHECK). So
// migration 12 lets a voided row take one more change: its reason to a fixed placeholder,
// once the admin who voided it is anonymized, and every other column as it was.
it("a voided game's reason changes only to the placeholder, once its author is anonymized", async () => {
  const PLACEHOLDER = "Removed when its author was anonymized.";
  const edited = /a confirmed game is never edited/;
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    for (const id of [1, 2, 3, 4]) {
      sql.exec(
        `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
         VALUES (?, ?, ?, randomblob(16), 0)`,
        id,
        `P${id}`,
        `p${id}`,
      );
    }
    sql.exec(
      `INSERT INTO seasons (id, name, started_at, started_by)
       VALUES (1, 'Season 1', 0, 1), (2, 'Season 2', 1, 1)`,
    );
    sql.exec(
      `INSERT INTO rules (id, target, win_by, sink_rule, created_by, created_at)
       VALUES (1, 7, 2, 'tally', 1, 0), (2, 7, 1, 'tally', 1, 0)`,
    );
    // Game 1 voided by player 2, game 2 by player 1, game 3 confirmed.
    for (const [id, status, voidedBy] of [
      [1, "voided", 2],
      [2, "voided", 1],
      [3, "confirmed", null],
    ] as const) {
      sql.exec(
        `INSERT INTO games (id, status, revision, submitted_by, season_id, rules_id,
           played_at, updated_at, expires_at, score_a, score_b, winner, confirmed_at,
           voided_by, voided_at, void_reason)
         VALUES (?, ?, 1, 1, 1, 1, 0, 0, 1, 7, 5, 'A', 0, ?, ?, ?)`,
        id,
        status,
        voidedBy,
        voidedBy === null ? null : 0,
        voidedBy === null ? null : `Voided by P${voidedBy}`,
      );
      for (const [player, team] of [
        [1, "A"],
        [2, "A"],
        [3, "B"],
        [4, "B"],
      ] as const) {
        sql.exec(
          `INSERT INTO game_players (game_id, player_id, team, points, sinks)
           VALUES (?, ?, ?, 0, 0)`,
          id,
          player,
          team,
        );
      }
    }
    const row = (id: number) => sql.exec("SELECT * FROM games WHERE id = ?", id).one();
    const before = row(1);
    const placeholder = (id: number, more = "", verb = "UPDATE") =>
      sql.exec(`${verb} games SET void_reason = ?${more} WHERE id = ?`, PLACEHOLDER, id);

    // Not while its author keeps their name.
    expect(() => placeholder(1)).toThrow(edited);
    sql.exec("UPDATE players SET anonymized = 1, status = 'removed' WHERE id = 2");
    // Then only the placeholder, and nothing else with it: each other column in turn, to a
    // value its CHECKs allow, status and the rest of the void included.
    expect(() => sql.exec("UPDATE games SET void_reason = 'Something else' WHERE id = 1")).toThrow(
      edited,
    );
    for (const change of [
      "revision = 2",
      "submitted_by = 2",
      "season_id = 2",
      "rules_id = 2",
      "played_at = 1",
      "updated_at = 1",
      "expires_at = 2",
      "score_a = 6",
      "score_b = 4",
      "winner = 'B'",
      "dispute_by = 2",
      "dispute_reason = 'x'",
      "confirmed_at = 1",
      "voided_by = 1",
      "voided_at = 1",
      "status = 'confirmed', voided_by = NULL, voided_at = NULL",
    ]) {
      expect(() => placeholder(1, `, ${change}`), change).toThrow(edited);
    }
    expect(() => placeholder(1, ", score_a = 6", "UPDATE OR REPLACE")).toThrow(edited);
    // Nor on a game someone else voided, nor on a confirmed game, which takes a void only.
    expect(() => placeholder(2)).toThrow(edited);
    expect(() => placeholder(3)).toThrow(edited);
    expect(row(1)).toEqual(before);

    // A voided game doesn't count, so the change leaves the kept pass standing.
    sql.exec("INSERT INTO stats_cache (period, tally) VALUES ('all', '{}')");
    placeholder(1);
    expect(row(1)).toEqual({ ...before, void_reason: PLACEHOLDER });
    expect(sql.exec("SELECT period FROM stats_cache").toArray()).toEqual([{ period: "all" }]);
    expect(row(2).void_reason).toBe("Voided by P1");
  });
});

// S14's security review: a player anonymized before migration 12 can't be anonymized again,
// so the migration takes their words out itself, as anonymizing now does.
it("migration 12 takes out the reasons of players anonymized before it", async () => {
  const PLACEHOLDER = "Removed when its author was anonymized.";
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    for (const { name } of schema(state.storage).filter(({ type }) => type === "table")) {
      sql.exec(`DROP TABLE ${name}`);
    }
    expect(migrate(state.storage, MIGRATIONS.slice(0, 11))).toEqual({ ok: true, version: 11 });
    // Players 1 and 3 were anonymized; 2 and 4 keep their names.
    for (const id of [1, 2, 3, 4]) {
      sql.exec(
        `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, anonymized,
           created_at)
         VALUES (?, ?, ?, randomblob(16), ?, 0)`,
        id,
        `P${id}`,
        `p${id}`,
        id % 2,
      );
    }
    sql.exec("INSERT INTO seasons (id, name, started_at, started_by) VALUES (1, 'Season 1', 0, 2)");
    sql.exec(
      `INSERT INTO rules (id, target, win_by, sink_rule, created_by, created_at)
       VALUES (1, 7, 2, 'tally', 2, 0)`,
    );
    const game = (
      id: number,
      status: string,
      dispute: [number, string] | null,
      voided: [number, string] | null,
    ) =>
      sql.exec(
        `INSERT INTO games (id, status, revision, submitted_by, season_id, rules_id,
           played_at, updated_at, expires_at, score_a, score_b, winner, dispute_by,
           dispute_reason, confirmed_at, voided_by, voided_at, void_reason)
         VALUES (?, ?, 1, 2, 1, 1, 0, 0, 1, 7, 5, 'A', ?, ?, ?, ?, ?, ?)`,
        id,
        status,
        dispute?.[0] ?? null,
        dispute?.[1] ?? null,
        status === "confirmed" || status === "voided" ? 0 : null,
        voided?.[0] ?? null,
        voided ? 0 : null,
        voided?.[1] ?? null,
      );
    game(1, "disputed", [3, "P3 disputes"], null);
    game(2, "withdrawn", [3, "P3 again"], null);
    game(3, "expired", [1, "P1 disputes"], null);
    game(4, "disputed", [2, "P2 disputes"], null);
    game(5, "voided", null, [1, "P1 voided"]);
    game(6, "voided", null, [4, "P4 voided"]);
    // A closed game holding a dispute reason, which the app never writes: the migration must
    // not fail on it, since games_closed_update freezes the row and a failed migration would
    // keep the league from starting.
    game(7, "confirmed", [3, "P3 on a confirmed game"], null);

    expect(migrate(state.storage, MIGRATIONS.slice(0, 12))).toEqual({ ok: true, version: 12 });
    expect(
      sql
        .exec("SELECT id, dispute_by, dispute_reason, void_reason FROM games ORDER BY id")
        .toArray(),
    ).toEqual([
      { id: 1, dispute_by: 3, dispute_reason: null, void_reason: null },
      { id: 2, dispute_by: 3, dispute_reason: null, void_reason: null },
      { id: 3, dispute_by: 1, dispute_reason: null, void_reason: null },
      { id: 4, dispute_by: 2, dispute_reason: "P2 disputes", void_reason: null },
      { id: 5, dispute_by: null, dispute_reason: null, void_reason: PLACEHOLDER },
      { id: 6, dispute_by: null, dispute_reason: null, void_reason: "P4 voided" },
      { id: 7, dispute_by: 3, dispute_reason: "P3 on a confirmed game", void_reason: null },
    ]);
  });
});

// S5: a token setup used must never reopen setup, so migration 7 records the one an
// existing league was set up with.
it("migration 7 records the setup token an existing league used", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    for (const { name } of schema(state.storage).filter(({ type }) => type === "table")) {
      sql.exec(`DROP TABLE ${name}`);
    }
    expect(migrate(state.storage, MIGRATIONS.slice(0, 6))).toEqual({ ok: true, version: 6 });
    const hash = crypto.getRandomValues(new Uint8Array(32));
    sql.exec("INSERT INTO meta (key, value) VALUES ('setup_token_hash', ?)", hash);

    expect(migrate(state.storage, MIGRATIONS.slice(0, 7))).toEqual({ ok: true, version: 7 });
    const used = sql.exec<{ token_hash: ArrayBuffer }>("SELECT token_hash FROM setup_tokens");
    expect(used.toArray().map(({ token_hash }) => new Uint8Array(token_hash))).toEqual([hash]);
  });
});

// SPEC.md §3.13 #11, added in S4: SQLite has no NFKC, so the migration computes the keys of
// players created before it in code.
it("migration 6 fills in display_name_key for existing players", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());
  await runInDurableObject(stub, (_instance, state) => {
    const { sql } = state.storage;
    // Back to an empty database, then up to version 5: the schema before the key existed.
    for (const { name } of schema(state.storage).filter(({ type }) => type === "table")) {
      sql.exec(`DROP TABLE ${name}`);
    }
    expect(migrate(state.storage, MIGRATIONS.slice(0, 5))).toEqual({ ok: true, version: 5 });
    // Names as S2 accepted them: trimmed, nothing more. Full-width, decomposed, and a
    // mathematical bold capital.
    const names = ["Ada", "\u{FF22}\u{FF4F}", "Zoe\u{308}", "\u{1D402}y"];
    for (const name of names) {
      sql.exec(
        "INSERT INTO players (display_name, webauthn_user_id, created_at) VALUES (?, randomblob(16), 0)",
        name,
      );
    }

    expect(migrate(state.storage, MIGRATIONS.slice(0, 6))).toEqual({ ok: true, version: 6 });
    expect(
      sql.exec("SELECT display_name, display_name_key FROM players ORDER BY id").toArray(),
    ).toEqual([
      { display_name: "Ada", display_name_key: "ada" },
      { display_name: "\u{FF22}\u{FF4F}", display_name_key: "bo" },
      { display_name: "Zoe\u{308}", display_name_key: "zo\u{EB}" },
      { display_name: "\u{1D402}y", display_name_key: "cy" },
    ]);
  });
});

it("re-running migrations is a no-op", async () => {
  const stub = env.LEAGUE.get(env.LEAGUE.newUniqueId());

  await runInDurableObject(stub, (_instance, state) => {
    const before = {
      versions: appliedVersions(state.storage),
      schema: schema(state.storage),
      meta: metaRows(state.storage),
    };

    expect(migrate(state.storage)).toEqual({ ok: true, version: LATEST_VERSION });

    expect({
      versions: appliedVersions(state.storage),
      schema: schema(state.storage),
      meta: metaRows(state.storage),
    }).toEqual(before);
  });
});

it("refuses to serve when the database schema is newer than the code", async () => {
  await withNewerSchema(async () => {
    for (const path of ["/health", "/no-such-page"]) {
      const response = await exports.default.fetch(`https://beerdie.test${path}`);
      expect(response.status, path).toBe(503);
      expect(await response.text(), path).toBe("schema newer than code");
    }

    await runInDurableObject(leagueStub(), (_instance, state) => {
      expect(appliedVersions(state.storage)).toEqual([...ALL_VERSIONS, LATEST_VERSION + 1]);
      expect(migrate(state.storage)).toEqual({
        ok: false,
        version: LATEST_VERSION + 1,
        latest: LATEST_VERSION,
      });
    });
  });
});
