// SPEC.md §3.9 "Export": an admin downloads the league as a versioned JSON file. Each listed
// table comes as stored, and nothing that signs anyone in comes at all: no passkey, session,
// invite, challenge, rate limit, meta or setup token, no derived cache, no schema version,
// and no player's WebAuthn user handle. Exports are capped per UTC day, league-wide.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ADMINS_ONLY } from "../src/admin/access";
import { EXPORTS_PER_DAY, exportLeague } from "../src/export/export";
import type { League } from "../src/league";
import { confirm, expectRedirect, get, reject, submit, voidGame, withdraw } from "./helpers/games";
import {
  type AcceptedInvite,
  createInvite,
  createReenroll,
  DAY,
  formPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  promote,
  removePlayer,
  sessionActor,
  signinOptions,
  startSeason,
  T0,
  type TestLeague,
} from "./helpers/league";
import { toBase64url } from "./helpers/soft-authenticator";

// The file's keys, in order (§3.9).
const FILE_KEYS = [
  "format",
  "version",
  "exported_at",
  "players",
  "rules",
  "seasons",
  "games",
  "game_players",
  "confirmations",
  "audit_log",
];
const LISTED = FILE_KEYS.slice(3);
// The tables never exported, and the one column of a listed table that isn't.
const NEVER_EXPORTED = [
  "passkeys",
  "sessions",
  "invites",
  "challenges",
  "rate_limits",
  "meta",
  "setup_tokens",
  "stats_cache",
  "history_cache",
  "schema_migrations",
];
const LEFT_OUT: Record<string, readonly string[]> = { players: ["webauthn_user_id"] };
const DAILY_EXPORTS = `<p role="alert">The league has been exported ${EXPORTS_PER_DAY} times today, the most allowed in a day. Export it again after midnight UTC.</p>`;
const FROM_ADMIN_PAGE = "Open the export from the admin page.";
// The first midnight UTC after T0.
const MIDNIGHT = Date.UTC(2026, 11, 18);

type ExportFile = Record<string, unknown>;

async function download(league: TestLeague, cookie: string): Promise<ExportFile> {
  const response = await get(league, "/admin/export", cookie);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as ExportFile;
}

async function columns(league: TestLeague, table: string): Promise<string[]> {
  const rows = await league.query<{ name: string }>(
    "SELECT name FROM pragma_table_info(?) ORDER BY cid",
    table,
  );
  return rows.map(({ name }) => name);
}

// A table's rows as the database holds them, every column but those left out, by key.
async function storedRows(league: TestLeague, table: string) {
  const kept = (await columns(league, table)).filter(
    (name) => !(LEFT_OUT[table] ?? []).includes(name),
  );
  const order = table === "game_players" || table === "confirmations" ? "game_id, player_id" : "id";
  return league.query(`SELECT ${kept.join(", ")} FROM ${table} ORDER BY ${order}`);
}

async function confirmedBy(
  league: TestLeague,
  gameId: number,
  confirmers: readonly AcceptedInvite[],
): Promise<void> {
  for (const player of confirmers) {
    await expectRedirect(await confirm(league, player.cookie, gameId, 1), `/games/${gameId}`);
  }
}

it("export includes every listed table", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Cy, Di } = players;
  // Game 1 is confirmed, then voided; game 2 stays confirmed.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmedBy(league, 1, [Bo, Cy, Di]);
  await expectRedirect(await voidGame(league, admin.cookie, 1, "Entered twice"), "/games/1");
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmedBy(league, 2, [Bo, Cy, Di]);
  // Game 3 is withdrawn after Bo confirms it.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmedBy(league, 3, [Bo]);
  await expectRedirect(await withdraw(league, admin.cookie, 3), "/games/3");
  // Game 4 is left pending a day later, and expires just before the export. Game 5, a day
  // after that, is disputed with a reason, and is still open then.
  league.clock.now = T0 + DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + 2 * DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await reject(league, Cy.cookie, 5, 1, "It was 7–6"), "/games/5");
  // New rules, with points per sink, a second season, and Eve removed and anonymized.
  const rules = formPost(
    { target: "7", winBy: "1", sinkRule: "points", sinkPoints: "2" },
    admin.cookie,
  );
  await expectRedirect(await league.fetch("/admin/rules", rules), "/admin");
  await expectRedirect(await startSeason(league, admin.cookie, "Season 2"), "/admin");
  await expectRedirect(await removePlayer(league, admin.cookie, 5, { anonymize: true }), "/admin");
  league.clock.now = T0 + 8 * DAY + MINUTE;

  const file = await download(league, admin.cookie);

  expect(Object.keys(file)).toEqual(FILE_KEYS);
  expect(file.format).toBe("beerdie-export");
  expect(file.version).toBe(1);
  expect(file.exported_at).toBe(league.clock.now);
  // Each table as stored, row by row in key order, every column but the user handle.
  for (const table of LISTED) {
    const stored = await storedRows(league, table);
    expect(stored.length, table).toBeGreaterThan(0);
    expect(file[table], table).toEqual(stored);
  }
  // What the rows hold: every status the league has, the second rules and season, the
  // anonymized player, and the audit rows of each kind of change made.
  expect(
    (file.games as { id: number; status: string }[]).map(({ id, status }) => [id, status]),
  ).toEqual([
    [1, "voided"],
    [2, "confirmed"],
    [3, "withdrawn"],
    // Expired as every page would show it: the export runs expiry first.
    [4, "expired"],
    [5, "disputed"],
  ]);
  expect(file.rules).toHaveLength(2);
  expect(file.seasons).toHaveLength(2);
  expect(file.players).toContainEqual(
    expect.objectContaining({ id: 5, display_name: "Former player 5", anonymized: 1 }),
  );
  expect(new Set((file.audit_log as { action: string }[]).map(({ action }) => action))).toEqual(
    new Set(["invite.create", "game.void", "rules.change", "season.start", "player.remove"]),
  );
});

it("export contains no passkey, session, invite, challenge, meta, setup_tokens, stats_cache, history_cache, schema_migrations or user-handle fields", async () => {
  const { league, token, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Fill every table that never leaves: a confirmed game and the pages that keep its pass
  // and the Elo histories, an open invite and a re-enroll link, and a sign-in started.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmedBy(league, 1, [Bo, Cy, Di]);
  expect((await get(league, "/standings", Bo.cookie)).status).toBe(200);
  expect((await get(league, "/players/1", Bo.cookie)).status).toBe(200);
  const invite = await createInvite(league, admin.cookie, "Eve");
  const reenroll = await createReenroll(league, admin.cookie, 3);
  expect(invite.token).not.toBe("");
  expect(reenroll.token).not.toBe("");
  await signinOptions(league);
  for (const table of NEVER_EXPORTED) {
    const [{ rows } = { rows: 0 }] = await league.query<{ rows: number }>(
      `SELECT COUNT(*) AS rows FROM ${table}`,
    );
    expect(rows, table).toBeGreaterThan(0);
  }

  const response = await get(league, "/admin/export", admin.cookie);
  const text = await response.text();
  expect(response.status).toBe(200);
  const file = JSON.parse(text) as ExportFile;

  // No table of its own, and no column of one in any row. A name a listed table shares
  // (id, player_id, created_at) is that table's.
  expect(Object.keys(file)).toEqual(FILE_KEYS);
  const listedColumns = new Set<string>();
  for (const table of LISTED) {
    for (const name of await columns(league, table)) {
      if (!(LEFT_OUT[table] ?? []).includes(name)) listedColumns.add(name);
    }
  }
  const forbidden = new Set(["webauthn_user_id"]);
  for (const table of NEVER_EXPORTED) {
    for (const name of await columns(league, table)) {
      if (!listedColumns.has(name)) forbidden.add(name);
    }
  }
  expect(forbidden).toContain("token_hash");
  expect(forbidden).toContain("credential_id");
  expect(forbidden).toContain("public_key_jwk");
  expect(forbidden).toContain("tally");
  const keys = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null) {
      for (const [key, inner] of Object.entries(value)) {
        keys.add(key);
        walk(inner);
      }
    }
  };
  for (const table of LISTED) walk(file[table]);
  expect([...keys].filter((key) => forbidden.has(key))).toEqual([]);

  // Nor any secret's value, in any encoding: the tokens the test holds, and every BLOB and
  // credential the database keeps outside the listed tables, user handles included.
  const secrets = [
    token,
    admin.sessionToken,
    ...[Bo, Cy, Di].map((player) => player.cookie.replace("__Host-bd_session=", "")),
    invite.token,
    reenroll.token,
  ];
  const blobs = await runInDurableObject(league.stub, (_instance, state) => {
    const { sql } = state.storage;
    const found: Uint8Array[] = [];
    for (const query of [
      "SELECT webauthn_user_id AS value FROM players",
      "SELECT credential_id AS value FROM passkeys",
      "SELECT token_hash AS value FROM sessions",
      "SELECT token_hash AS value FROM invites",
      "SELECT challenge AS value FROM challenges",
      "SELECT token_hash AS value FROM setup_tokens",
      "SELECT value FROM meta WHERE typeof(value) = 'blob'",
    ]) {
      for (const { value } of sql.exec<{ value: ArrayBuffer }>(query)) {
        found.push(new Uint8Array(value));
      }
    }
    const texts = sql
      .exec<{ value: string }>(
        `SELECT public_key_jwk AS value FROM passkeys
         UNION ALL SELECT value FROM meta WHERE typeof(value) = 'text'`,
      )
      .toArray()
      .map(({ value }) => value);
    return { found, texts };
  });
  expect(blobs.found.length).toBeGreaterThan(10);
  for (const bytes of blobs.found) {
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const base64 = btoa(String.fromCharCode(...bytes));
    secrets.push(toBase64url(bytes), base64, hex, hex.toUpperCase());
  }
  for (const jwkOrMeta of blobs.texts) {
    secrets.push(jwkOrMeta);
    try {
      const { x, y } = JSON.parse(jwkOrMeta) as { x?: string; y?: string };
      if (x) secrets.push(x);
      if (y) secrets.push(y);
    } catch {
      // A meta value such as instance_id: the whole value is the secret here.
    }
  }
  for (const secret of secrets) {
    expect(secret.length).toBeGreaterThan(8);
    expect(text.includes(secret), `the export carries ${secret.slice(0, 6)}…`).toBe(false);
  }
});

it("the export downloads as a dated JSON attachment that nothing keeps", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  league.clock.now = T0 + 5 * DAY;
  const response = await get(league, "/admin/export", admin.cookie);
  await response.arrayBuffer();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  expect(response.headers.get("content-disposition")).toBe(
    'attachment; filename="beerdie-export-2026-12-22.json"',
  );
  // The whole league's names and results: no cache, the browser's included, keeps a copy.
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie");
});

it("an export another site opens, or a prefetch, is refused and counts for nothing", async () => {
  // The session cookie is SameSite=Lax, so a browser sends it when another site navigates
  // to the export. Each such navigation would download the league to the admin's device
  // and use up one of the day's exports (S14's security review). A prefetch or prerender
  // of the admin page's link would do the same.
  const { league, admin } = await leagueWithPlayers([]);
  const refused: Record<string, string>[] = [
    { "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "same-site" },
    { "Sec-Fetch-Site": "same-origin", "Sec-Purpose": "prefetch" },
    { "Sec-Fetch-Site": "same-origin", "Sec-Purpose": "prefetch;prerender" },
    { Purpose: "prefetch" },
  ];
  for (const headers of refused) {
    const label = JSON.stringify(headers);
    const response = await league.fetch("/admin/export", {
      headers: { ...headers, Cookie: admin.cookie },
    });
    expect(await response.text(), label).toBe(FROM_ADMIN_PAGE);
    expect(response.status, label).toBe(403);
    expect(response.headers.get("content-disposition"), label).toBeNull();
    expect(response.headers.get("cache-control"), label).toBe("private, no-store");
  }
  expect(await league.query("SELECT * FROM rate_limits WHERE bucket = 'exports'")).toEqual([]);

  // The admin page's link (same-origin), a typed address or bookmark (none), and a client
  // that sends no fetch metadata all download it.
  const allowed: Record<string, string>[] = [
    { "Sec-Fetch-Site": "same-origin" },
    { "Sec-Fetch-Site": "none" },
    {},
  ];
  for (const headers of allowed) {
    const response = await league.fetch("/admin/export", {
      headers: { ...headers, Cookie: admin.cookie },
    });
    await response.arrayBuffer();
    expect(response.status, JSON.stringify(headers)).toBe(200);
  }
});

it("members cannot export", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy"]);
  const member = await get(league, "/admin/export", players.Bo.cookie);
  expect(await member.text()).toBe("admins only");
  expect(member.status).toBe(403);
  await expectRedirect(await league.fetch("/admin/export"), "/signin");

  // The service checks too: for a member, and for an admin removed while a request of
  // theirs was under way.
  await expectRedirect(await promote(league, admin.cookie, 3), "/admin");
  await league.query("UPDATE players SET status = 'removed' WHERE id = 3");
  for (const actor of [await sessionActor(league, 2), await sessionActor(league, 3)]) {
    const result = await runInDurableObject(league.stub, (instance: League, state) =>
      exportLeague(leagueContext(instance, state), actor),
    );
    expect(result, `player ${actor.id}`).toEqual(ADMINS_ONLY);
  }
  // A refused export counts for nothing.
  expect(await league.query("SELECT * FROM rate_limits WHERE bucket = 'exports'")).toEqual([]);
});

it("exports are capped per UTC day, league-wide", async () => {
  // Each export reads every game, player, confirmation and audit row: without a cap, a
  // scripted admin session could use up the free plan's daily rows read, which stops the
  // whole league until midnight UTC.
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  // Split between two admins: the cap is the league's, not each admin's.
  for (let index = 0; index < EXPORTS_PER_DAY; index++) {
    league.clock.now = T0 + index * MINUTE;
    await download(league, index % 2 === 0 ? admin.cookie : players.Bo.cookie);
  }
  for (const cookie of [admin.cookie, players.Bo.cookie]) {
    const refused = await get(league, "/admin/export", cookie);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("content-disposition")).toBeNull();
    expect(await refused.text()).toContain(DAILY_EXPORTS);
  }
  expect(await league.query("SELECT count FROM rate_limits WHERE bucket = 'exports'")).toEqual([
    { count: EXPORTS_PER_DAY },
  ]);

  // A new UTC day starts a new count.
  league.clock.now = MIDNIGHT;
  await download(league, admin.cookie);
  expect(await league.query("SELECT count FROM rate_limits WHERE bucket = 'exports'")).toEqual([
    { count: 1 },
  ]);
});
