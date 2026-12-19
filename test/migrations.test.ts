import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { migrate } from "../src/db/migrate";
import { LATEST_VERSION, MIGRATIONS } from "../src/db/migrations";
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
      "index passkeys_player",
      "index players_display_name_key",
      "index sessions_expires",
      "index sessions_player",
      "table challenges",
      "table invites",
      "table meta",
      "table passkeys",
      "table players",
      "table rate_limits",
      "table rules",
      "table schema_migrations",
      "table seasons",
      "table sessions",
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
        `EXPLAIN QUERY PLAN SELECT id, display_name FROM invites
         WHERE token_hash = x'00' AND kind = 'new'
           AND used_at IS NULL AND revoked_at IS NULL AND expires_at > 0`,
      )
      .toArray()
      .map(({ detail }) => detail);
    expect(plan).toEqual([
      expect.stringMatching(/USING INDEX sqlite_autoindex_invites_\d \(token_hash=\?\)/),
    ]);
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
