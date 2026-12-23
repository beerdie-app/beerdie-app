// SPEC.md §3.9 "Import" (S15): on a fresh instance, setup takes an export, validates every
// row, and imports it in one transaction, keeping the original ids. The importer names the
// active player they are; that player becomes admin and registers the only passkey.
// Everyone else re-enrolls through invites. A refused import writes nothing.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { ANONYMIZED_VOID_REASON } from "../src/admin/players";
import { finishImport } from "../src/auth/setup";
import { parseRegistrationJSON } from "../src/auth/webauthn";
import {
  hashImport,
  IMPORT_FIRST_READ_COSTS,
  IMPORT_ROW_BUDGET,
  IMPORT_ROW_COSTS,
  IMPORT_SEASON_CAP,
  importRowsWritten,
  parseImport,
  writeImport,
} from "../src/export/import";
import { expireGames, OPEN_GAME_CAP } from "../src/games/service";
import type { LeagueContext } from "../src/http/context";
import { DISPLAY_NAME_ERROR } from "../src/players";
import { keptStats } from "../src/stats/standings";
import {
  confirm,
  edit,
  expectRedirect,
  get,
  reject,
  seedConfirmedGames,
  selectOptions,
  submit,
  voidGame,
  withdraw,
} from "./helpers/games";
import {
  type ExportFile,
  expectEmpty,
  importLeague,
  type Row,
  startImport,
  validExport,
} from "./helpers/import";
import {
  acceptInvite,
  anonymize,
  blob,
  createInvite,
  createReenroll,
  DAY,
  demote,
  formPost,
  freshLeague,
  jsonPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  ORIGIN,
  promote,
  randomToken,
  removePlayer,
  revokeInvite,
  rotateSetupToken,
  setupAdmin,
  setupOptions,
  signIn,
  startSeason,
  T0,
  type TestLeague,
} from "./helpers/league";
import {
  type CreationOptionsJSON,
  fromBase64url,
  SoftAuthenticator,
  sha256,
  toBase64url,
} from "./helpers/soft-authenticator";

const MB5 = 5 * 1024 * 1024;
const TOO_LARGE = "The export is over 5 MB, the most an import takes.";
const ALREADY_SET_UP =
  "This league already has players: an export can only be imported on a fresh instance.";

// `sql`, with each statement that writes reported to `wrote` as Cloudflare meters it. Reads
// pass through untouched, so code that iterates a cursor still can.
function metered(sql: SqlStorage, wrote: (query: string, rows: number) => void): SqlStorage {
  return new Proxy(sql, {
    get(target, property) {
      if (property === "exec") {
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...(bindings as SqlStorageValue[]));
          if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(query)) {
            cursor.toArray();
            wrote(query, cursor.rowsWritten);
          }
          return cursor;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function download(league: TestLeague, cookie: string): Promise<ExportFile> {
  const response = await get(league, "/admin/export", cookie);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as ExportFile;
}

// A fresh league, set to import at T0 unless `now` says otherwise.
async function importTarget(now = T0) {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  league.clock.now = now;
  return { league, token };
}

// The first step of an import of `validExport()` changed by `change`: refused with `error`
// and `status`, and nothing written.
async function expectRefused(
  change: (file: ExportFile) => void,
  error: string,
  status = 400,
): Promise<void> {
  const { league, token } = await importTarget();
  const file = validExport();
  change(file);
  const response = await startImport(league, token, file);
  expect(await response.json(), error).toEqual({ error });
  expect(response.status, error).toBe(status);
  await expectEmpty(league, error);
}

function row(file: ExportFile, table: string, index: number): Row {
  const found = (file[table] as Row[] | undefined)?.[index];
  if (!found) throw new Error(`no ${table} row ${index + 1}`);
  return found;
}

it("the importer becomes the admin, with the league's only passkey", async () => {
  const { league, token } = await importTarget();
  const file = validExport();
  // Bo isn't an admin in the file; whoever imports becomes one. Matched by key, as in
  // recovery.
  const imported = await importLeague(league, { token, file, displayName: "BO" });
  expect(await imported.response.json()).toEqual({ redirect: "/" });
  expect(imported.response.status).toBe(200);
  expect(imported.options.user.displayName).toBe("Bo");
  expect(imported.options.rp.id).toBe("league.test");

  // Every row as the file has it, with the original ids, but Bo now an admin.
  const players = await league.query(
    "SELECT id, display_name, display_name_key, is_admin, status, anonymized, created_at, removed_at FROM players ORDER BY id",
  );
  expect(players).toEqual(
    file.players.map((player) => (player.id === 2 ? { ...player, is_admin: 1 } : player)),
  );
  for (const table of ["rules", "seasons", "games", "audit_log"]) {
    expect(await league.query(`SELECT * FROM ${table} ORDER BY id`), table).toEqual(file[table]);
  }
  for (const table of ["game_players", "confirmations"]) {
    expect(await league.query(`SELECT * FROM ${table} ORDER BY game_id, player_id`), table).toEqual(
      file[table],
    );
  }
  // Setup made neither Season 1 nor default rules, so the current season is the file's
  // latest, and it wrote no audit row of its own.
  const standings = await (await get(league, "/standings", imported.cookie)).text();
  expect(selectOptions(standings, "season").find(({ selected }) => selected)).toEqual({
    value: "2",
    label: "Spring 2027",
    selected: true,
  });

  // Bo's passkey and session are the only ones, under the handle the options gave. Every
  // player has a handle of their own.
  const passkeys = await league.query("SELECT player_id, credential_id FROM passkeys");
  expect(passkeys.map((key) => ({ ...key, credential_id: blob(key.credential_id) }))).toEqual([
    { player_id: 2, credential_id: fromBase64url(imported.credential.rawId) },
  ]);
  expect(await league.query("SELECT player_id FROM sessions")).toEqual([{ player_id: 2 }]);
  const handles = await league.query<{ id: number; handle: ArrayBuffer }>(
    "SELECT id, webauthn_user_id AS handle FROM players ORDER BY id",
  );
  expect(blob(handles[1]?.handle)).toEqual(fromBase64url(imported.options.user.id));
  const distinct = new Set(handles.map(({ handle }) => blob(handle).join(",")));
  expect(distinct.size).toBe(5);
  for (const { handle } of handles) expect(blob(handle)).toHaveLength(16);

  // Signed in as the admin; the passkey signs in again; setup has closed.
  const home = await (await get(league, "/", imported.cookie)).text();
  expect(home).toContain("Signed in as Bo");
  expect((await get(league, "/admin", imported.cookie)).status).toBe(200);
  expect((await signIn(league, imported.authenticator)).response.status).toBe(200);
  expect((await league.fetch("/setup")).status).toBe(404);
  for (const path of ["/setup/import/options", "/setup/import/register"]) {
    expect((await league.fetch(path, jsonPost({ token, file }))).status, path).toBe(404);
  }
  const meta = await league.query<{ key: string; value: string | ArrayBuffer }>(
    "SELECT key, value FROM meta WHERE key IN ('origin', 'setup_token_hash') ORDER BY key",
  );
  expect(meta[0]).toEqual({ key: "origin", value: ORIGIN });
  expect(blob(meta[1]?.value)).toEqual(await sha256(token));
  expect(await league.query("SELECT COUNT(*) AS rows FROM setup_tokens")).toEqual([{ rows: 1 }]);
});

it("the importer names an active player in the file", async () => {
  const { league, token } = await importTarget();
  for (const name of ["Nobody", "Former player 5"]) {
    const response = await startImport(league, token, validExport(), name);
    expect(await response.json(), name).toEqual({
      error: "no active player in the export has that display name",
    });
    expect(response.status, name).toBe(404);
  }
  const malformed = await startImport(league, token, validExport(), "A\u202Eda");
  expect(await malformed.json()).toEqual({ error: DISPLAY_NAME_ERROR });
  expect(malformed.status).toBe(400);
  await expectEmpty(league);
});

it("export → import → export round-trips", async () => {
  // Every kind of row the app writes: games of every status, an edit, a void, a rules
  // change with points, two seasons, invites made and revoked, a promotion and demotion, a
  // re-enrollment, a recovery, and a player removed then anonymized later.
  const { league, token, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Di } = players;
  let cy = players.Cy.cookie;
  let ada = admin.cookie;
  const confirmedBy = async (gameId: number, revision: number, cookies: string[]) => {
    for (const cookie of cookies) {
      await expectRedirect(await confirm(league, cookie, gameId, revision), `/games/${gameId}`);
    }
  };
  await expectRedirect(await promote(league, ada, 2), "/admin");
  await expectRedirect(await demote(league, ada, 2), "/admin");
  const spare = await createInvite(league, ada, "Fay");
  await expectRedirect(await revokeInvite(league, ada, 5), "/admin");
  expect(spare.token).not.toBe("");
  const reenroll = await createReenroll(league, ada, 3);
  cy = (await acceptInvite(league, reenroll.token)).cookie;
  // Game 1 is confirmed; game 2 is edited, confirmed, then voided.
  await expectRedirect(await submit(league, ada), "/");
  await confirmedBy(1, 1, [Bo.cookie, cy, Di.cookie]);
  await expectRedirect(await submit(league, ada), "/");
  await expectRedirect(await reject(league, Di.cookie, 2, 1, "Not 7–5"), "/games/2");
  await expectRedirect(
    await edit(league, ada, 2, 1, { scoreA: "8", scoreB: "6", a1Points: "5", b1Points: "4" }),
    "/games/2",
  );
  await confirmedBy(2, 2, [Bo.cookie, cy, Di.cookie]);
  await expectRedirect(await voidGame(league, ada, 2, "Entered twice"), "/games/2");
  // Game 3 is withdrawn after a dispute; game 4 expires; game 5 is disputed and open.
  await expectRedirect(await submit(league, ada), "/");
  await expectRedirect(await reject(league, cy, 3, 1, "Wrong day"), "/games/3");
  await expectRedirect(await withdraw(league, ada, 3), "/games/3");
  await expectRedirect(await submit(league, ada), "/");
  league.clock.now = T0 + 8 * DAY;
  await expectRedirect(await submit(league, ada), "/");
  await expectRedirect(await reject(league, cy, 5, 1, "It was 7–6"), "/games/5");
  // Rules with points per sink, Season 2, Eve removed and anonymized later, and a recovery.
  const rules = { target: "7", winBy: "1", sinkRule: "points", sinkPoints: "2" };
  await expectRedirect(await league.fetch("/admin/rules", formPost(rules, ada)), "/admin");
  await expectRedirect(await startSeason(league, ada, "Season 2"), "/admin");
  await expectRedirect(await removePlayer(league, ada, 5), "/admin");
  await expectRedirect(await anonymize(league, ada, 5), "/admin");
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);
  ada = (await setupAdmin(league, { token: newToken })).cookie;
  league.clock.now = T0 + 9 * DAY;

  const first = await download(league, ada);
  expect(new Set(first.audit_log.map(({ action }) => action))).toEqual(
    new Set([
      "invite.create",
      "invite.revoke",
      "player.promote",
      "player.demote",
      "player.reenrolled",
      "game.void",
      "rules.change",
      "season.start",
      "player.remove",
      "player.anonymize",
      "admin.recover",
    ]),
  );
  expect(first.games.map(({ status }) => status)).toEqual([
    "confirmed",
    "voided",
    "withdrawn",
    "expired",
    "disputed",
  ]);

  const { league: target, token: targetToken } = await importTarget(T0 + 9 * DAY + MINUTE);
  const imported = await importLeague(target, { token: targetToken, file: first });
  expect(imported.response.status).toBe(200);
  const second = await download(target, imported.cookie);
  expect(second.exported_at).toBe(T0 + 9 * DAY + MINUTE);
  expect({ ...second, exported_at: first.exported_at }).toEqual(first);
  expect(token).not.toBe(targetToken);
});

it("imported standings are identical", async () => {
  // A history over two seasons, recorded through the app and seeded as an import writes
  // it, so every table and period has rows to compare.
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const others = [players.Bo.cookie, players.Cy.cookie, players.Di.cookie];
  await expectRedirect(await submit(league, admin.cookie), "/");
  for (const cookie of others)
    await expectRedirect(await confirm(league, cookie, 1, 1), "/games/1");
  const seed = (count: number, season: number, from: number) =>
    runInDurableObject(league.stub, (_instance, state) => {
      const { sql } = state.storage;
      const ids = seedConfirmedGames(sql, count, 5, {
        playedAt: (index) => from + index * MINUTE,
        season: () => season,
      });
      // As the app keeps them: every player's confirmation of the game's revision.
      sql.exec(
        `INSERT INTO confirmations (game_id, player_id, revision, confirmed_at)
         SELECT game_players.game_id, game_players.player_id, 1, games.confirmed_at
         FROM game_players JOIN games ON games.id = game_players.game_id
         WHERE game_players.game_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      );
    });
  await seed(60, 1, T0 - 200 * MINUTE);
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await startSeason(league, admin.cookie, "Season 2"), "/admin");
  await seed(40, 2, T0 - 100 * MINUTE);
  await expectRedirect(await submit(league, admin.cookie), "/");
  for (const cookie of others) {
    await expectRedirect(await confirm(league, cookie, 102, 1), "/games/102");
  }
  league.clock.now = T0 + 2 * MINUTE;

  const file = await download(league, admin.cookie);
  // Past the 16 KB that bounds every other request body.
  expect(JSON.stringify(file).length).toBeGreaterThan(16 * 1024);
  const { league: target, token } = await importTarget(league.clock.now);
  const imported = await importLeague(target, { token, file });
  expect(imported.response.status).toBe(200);

  // The same pages, signed in as Ada on both, at the same time: identical.
  for (const season of ["all", "1", "2"]) {
    const path = `/standings?season=${season}`;
    const source = await (await get(league, path, admin.cookie)).text();
    const copy = await (await get(target, path, imported.cookie)).text();
    expect(source, path).toContain('<table id="standings">');
    expect(source, path).toContain('<table id="pairs">');
    expect(copy, path).toBe(source);
  }
});

it("pending games keep their timestamps and may expire at once", async () => {
  // Imported a week after the export: game 5 (disputed) and game 6 (pending) are past
  // their expiry, and the first read of games expires them.
  const { league, token } = await importTarget(T0 + 7 * DAY);
  const imported = await importLeague(league, { token, file: validExport() });
  expect(imported.response.status).toBe(200);
  expect(await league.query("SELECT id, status FROM games WHERE id IN (5, 6)")).toEqual([
    { id: 5, status: "disputed" },
    { id: 6, status: "pending" },
  ]);
  expect((await get(league, "/", imported.cookie)).status).toBe(200);
  expect(
    await league.query("SELECT id, status, updated_at FROM games WHERE id IN (5, 6) ORDER BY id"),
  ).toEqual([
    { id: 5, status: "expired", updated_at: row(validExport(), "games", 4).updated_at },
    { id: 6, status: "expired", updated_at: row(validExport(), "games", 5).updated_at },
  ]);
});

it("the import checks the setup token as setup does", async () => {
  const { league, token } = await importTarget();
  for (let failure = 1; failure <= 5; failure++) {
    const response = await startImport(league, randomToken(), validExport());
    expect(response.status, `failure ${failure}`).toBe(403);
  }
  // The sixth wrong token is turned away, by either form: one count for both.
  const limited = await startImport(league, randomToken(), validExport());
  expect(await limited.json()).toEqual({ error: "too many wrong tokens; try again later" });
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  const plain = await league.fetch(
    "/setup/options",
    jsonPost({ token: randomToken(), displayName: "Ada" }),
  );
  expect(plain.status).toBe(429);
  const correct = await startImport(league, token, validExport());
  expect(correct.status).toBe(200);
  expect(await league.query("SELECT bucket FROM rate_limits")).toEqual([{ bucket: "setup" }]);

  const weak = await freshLeague({ SETUP_TOKEN: "too short" });
  expect((await startImport(weak, "too short", validExport())).status).toBe(503);
  expect((await weak.fetch("/setup/import/register", jsonPost({}))).status).toBe(503);
});

it("each setup form refuses the other's challenge", async () => {
  // Started as an import, finished as a plain setup: refused, and nothing is created.
  const { league, token } = await importTarget();
  const started = await startImport(league, token, validExport());
  const options = await started.json<CreationOptionsJSON>();
  const credential = await new SoftAuthenticator().register(options, { origin: ORIGIN });
  const plain = await league.fetch("/setup/register", jsonPost(credential));
  expect(await plain.json()).toEqual({ error: "this setup started from an export" });
  expect(plain.status).toBe(400);
  await expectEmpty(league);

  // Started as a plain setup, finished as an import: refused too.
  const setupStarted = await setupOptions(league, token);
  const other = await new SoftAuthenticator().register(setupStarted, { origin: ORIGIN });
  const asImport = await league.fetch(
    "/setup/import/register",
    jsonPost({ credential: other, file: validExport() }),
  );
  expect(await asImport.json()).toEqual({ error: "this setup didn't start from an export" });
  expect(asImport.status).toBe(400);
  await expectEmpty(league);
});

it("the import routes refuse a malformed request", async () => {
  const { league, token } = await importTarget();
  const file = validExport();
  const notJson = { ...jsonPost({}), body: "{" };
  for (const [path, init] of [
    ["/setup/import/options", notJson],
    ["/setup/import/options", jsonPost([token])],
    ["/setup/import/options", jsonPost({ displayName: "Ada", file })],
    ["/setup/import/options", jsonPost({ token: 7, displayName: "Ada", file })],
    ["/setup/import/register", notJson],
    ["/setup/import/register", jsonPost([file])],
    ["/setup/import/register", jsonPost({ file })],
    ["/setup/import/register", jsonPost({ credential: "a passkey", file })],
  ] as const) {
    const response = await league.fetch(path, init);
    const label = `${path} ${String(init.body).slice(0, 30)}`;
    expect(await response.json(), label).toEqual({ error: "malformed request" });
    expect(response.status, label).toBe(400);
  }
  await expectEmpty(league);
});

it("the second step checks its challenge before the file", async () => {
  // Without a challenge this instance gave, the file isn't read: the setup token's holder
  // is the only one who can have the server check one.
  const { league, token } = await importTarget();
  const started = await startImport(league, token, validExport());
  const options = await started.json<CreationOptionsJSON>();
  const challenge = toBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const stranger = await new SoftAuthenticator().register(
    { ...options, challenge },
    { origin: ORIGIN },
  );
  const response = await league.fetch(
    "/setup/import/register",
    jsonPost({ credential: stranger, file: { ...validExport(), format: "something else" } }),
  );
  expect(await response.json()).toEqual({ error: "unknown challenge" });
  expect(response.status).toBe(400);
  expect(await league.query("SELECT COUNT(*) AS rows FROM players")).toEqual([{ rows: 0 }]);
});

it("an import whose setup closed while its passkey was checked writes nothing", async () => {
  // The route turns the second step away once setup has closed; the transaction checks
  // again, for a setup that finishes while the passkey is verified.
  const { league, token } = await importTarget();
  const started = await startImport(league, token, validExport());
  const options = await started.json<CreationOptionsJSON>();
  const credential = parseRegistrationJSON(
    await new SoftAuthenticator().register(options, { origin: ORIGIN }),
  );
  if (!credential) throw new Error("the soft authenticator's credential didn't parse");
  await setupAdmin(league, { token, displayName: "Zed" });
  const hashed = await hashImport(validExport());
  if (!hashed.ok) throw new Error(hashed.error);
  const result = await runInDurableObject(league.stub, (instance, state) =>
    finishImport(leagueContext(instance, state), ORIGIN, credential, {
      file: validExport(),
      hash: hashed.hash,
    }),
  );
  expect(result).toEqual({ ok: false, status: 404 });
  expect(await league.query("SELECT id, display_name FROM players")).toEqual([
    { id: 1, display_name: "Zed" },
  ]);
  expect(await league.query("SELECT COUNT(*) AS rows FROM games")).toEqual([{ rows: 0 }]);
});

it("after an import, the audit log's old invite entries don't name new invites", async () => {
  // Invites aren't exported, so the league's first new one takes id 1 again: the file's
  // invite:1 must still show as it is, not as that invite.
  const { league, token } = await importTarget();
  const imported = await importLeague(league, { token, file: validExport() });
  league.clock.now += MINUTE;
  const link = await createReenroll(league, imported.cookie, 2);
  expect(link.response.status).toBe(200);
  expect(await league.query("SELECT id FROM invites")).toEqual([{ id: 1 }]);
  const audit = await (await get(league, "/admin/audit", imported.cookie)).text();
  expect(audit.match(/re-enroll link for Bo/g)).toEqual(["re-enroll link for Bo"]);
  expect(audit).toContain("created an invite for invite:1");
});

it("import is refused when the instance already has players", async () => {
  // Recovery: setup is open again, but the league exists.
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  await setupAdmin(league, { token });
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);
  const recovery = await startImport(league, newToken, validExport());
  expect(await recovery.json()).toEqual({ error: ALREADY_SET_UP });
  expect(recovery.status).toBe(409);
  expect(await league.query("SELECT id FROM players")).toEqual([{ id: 1 }]);

  // A plain setup that finishes while an import is under way closes setup to it.
  const racing = await importTarget();
  const started = await startImport(racing.league, racing.token, validExport());
  const options = await started.json<CreationOptionsJSON>();
  await setupAdmin(racing.league, { token: racing.token, displayName: "Zed" });
  const late = await racing.league.fetch(
    "/setup/import/register",
    jsonPost({
      credential: await new SoftAuthenticator().register(options, { origin: ORIGIN }),
      file: validExport(),
    }),
  );
  expect(late.status).toBe(404);
  expect(await racing.league.query("SELECT id, display_name FROM players")).toEqual([
    { id: 1, display_name: "Zed" },
  ]);
  expect(await racing.league.query("SELECT COUNT(*) AS rows FROM games")).toEqual([{ rows: 0 }]);

  // The transaction checks for players itself, not only through the setup state.
  const guarded = await importTarget();
  const first = await startImport(guarded.league, guarded.token, validExport());
  const guardOptions = await first.json<CreationOptionsJSON>();
  await guarded.league.query(
    `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
     VALUES (9, 'Zed', 'zed', randomblob(16), 0)`,
  );
  const refused = await guarded.league.fetch(
    "/setup/import/register",
    jsonPost({
      credential: await new SoftAuthenticator().register(guardOptions, { origin: ORIGIN }),
      file: validExport(),
    }),
  );
  expect(await refused.json()).toEqual({ error: ALREADY_SET_UP });
  expect(refused.status).toBe(409);
  expect(await guarded.league.query("SELECT id FROM players")).toEqual([{ id: 9 }]);
});

it("an export over 5 MB is refused", async () => {
  // Over 5 MB as the file is written, though the request is within the route's limit.
  const { league, token } = await importTarget();
  const padded = { ...validExport(), padding: "x".repeat(MB5) };
  const response = await startImport(league, token, padded);
  expect(await response.json()).toEqual({ error: TOO_LARGE });
  expect(response.status).toBe(413);
  // A request past the route's limit is refused before it is read.
  const huge = await league.fetch(
    "/setup/import/options",
    jsonPost({ token, displayName: "Ada", file: { padding: "x".repeat(MB5 + 32 * 1024) } }),
  );
  expect(await huge.json()).toEqual({ error: TOO_LARGE });
  expect(huge.status).toBe(413);
  // The second step weighs the file before it looks for a challenge, so any passkey will do:
  // one made for another league's options.
  const other = await importTarget();
  const options = await (
    await startImport(other.league, other.token, validExport())
  ).json<CreationOptionsJSON>();
  const credential = await new SoftAuthenticator().register(options, { origin: ORIGIN });
  const register = await league.fetch(
    "/setup/import/register",
    jsonPost({ credential, file: padded }),
  );
  expect(await register.json()).toEqual({ error: TOO_LARGE });
  expect(register.status).toBe(413);
  await expectEmpty(league);
});

it("a file that isn't a version 1 export is refused", async () => {
  const notAnExport = "This file isn't a beerdie-app export.";
  const wrongVersion = "This export's version isn't one this instance can read.";
  const wrongFields = "The export's fields aren't those of a version 1 export.";
  for (const [change, error] of [
    [(file: ExportFile) => (file.format = "something-else"), notAnExport],
    [(file: ExportFile) => delete file.format, notAnExport],
    [(file: ExportFile) => (file.version = "1"), wrongVersion],
    [(file: ExportFile) => (file.version = 0), wrongVersion],
    [(file: ExportFile) => (file.version = 1.5), wrongVersion],
    [(file: ExportFile) => delete file.version, wrongVersion],
    [(file: ExportFile) => (file.extra = []), wrongFields],
    [(file: ExportFile) => delete (file as Record<string, unknown>).audit_log, wrongFields],
    [(file: ExportFile) => (file.games = {} as Row[]), "games must be a list of rows."],
    [
      (file: ExportFile) => (row(file, "seasons", 1).webauthn_user_id = "AAAA"),
      "seasons row 2: its columns aren't those of a version 1 export",
    ],
    [
      (file: ExportFile) => delete row(file, "games", 0).void_reason,
      "games row 1: its columns aren't those of a version 1 export",
    ],
    [
      (file: ExportFile) => (file.players[0] = null as unknown as Row),
      "players row 1: its columns aren't those of a version 1 export",
    ],
  ] as const) {
    await expectRefused(change, error);
  }
  for (const file of [[], "beerdie-export", null, 7]) {
    const { league, token } = await importTarget();
    const response = await startImport(league, token, file);
    expect(await response.json(), JSON.stringify(file)).toEqual({ error: notAnExport });
    expect(response.status).toBe(400);
  }
});

it("an export from a newer version is refused", async () => {
  await expectRefused(
    (file) => (file.version = 2),
    "This export is from a newer version of beerdie-app (export version 2). Update this instance first.",
  );
});

it("a dangling foreign key is refused", async () => {
  const cases: [table: string, index: number, column: string, target: string][] = [
    ["rules", 0, "created_by", "players"],
    ["seasons", 1, "started_by", "players"],
    ["games", 0, "submitted_by", "players"],
    ["games", 0, "season_id", "seasons"],
    ["games", 0, "rules_id", "rules"],
    ["games", 4, "dispute_by", "players"],
    ["games", 1, "voided_by", "players"],
    ["game_players", 0, "game_id", "games"],
    ["game_players", 0, "player_id", "players"],
    ["audit_log", 0, "actor_id", "players"],
  ];
  for (const [table, index, column, target] of cases) {
    await expectRefused(
      (file) => (row(file, table, index)[column] = 99),
      `${table} row ${index + 1}: ${column} 99 names no row in ${target}`,
    );
  }
});

it("a game without four players, two a side, is refused", async () => {
  await expectRefused(
    (file) => file.game_players.splice(3, 1),
    "games row 1: a game has four players in game_players, two a side",
  );
  await expectRefused(
    (file) => (row(file, "game_players", 2).team = "A"),
    "games row 1: a game has four players in game_players, two a side",
  );
  await expectRefused(
    (file) => file.game_players.push({ ...row(file, "game_players", 0), player_id: 4 }),
    "games row 1: a game has four players in game_players, two a side",
  );
  await expectRefused(
    (file) => (row(file, "game_players", 1).player_id = 1),
    "game_players row 2: game 1 already lists player 1",
  );
  // The submitter is always one of the game's players.
  await expectRefused(
    (file) => (row(file, "games", 0).submitted_by = 4),
    "games row 1: submitted_by must be one of the game's players",
  );
});

it("a confirmation's revision above the game's is refused", async () => {
  await expectRefused(
    (file) => (row(file, "confirmations", file.confirmations.length - 1).revision = 3),
    "confirmations row 14: revision must be a whole number from 1 to the game's revision",
  );
  await expectRefused(
    (file) => (row(file, "confirmations", 0).revision = 0),
    "confirmations row 1: revision must be a whole number from 1 to the game's revision",
  );
});

it("an invalid enum value is refused", async () => {
  const cases: [string, number, string, unknown, string][] = [
    ["games", 0, "status", "finished", "pending, disputed, confirmed, expired, withdrawn, voided"],
    ["games", 0, "winner", "C", "A, B"],
    ["game_players", 0, "team", "C", "A, B"],
    ["players", 0, "status", "gone", "active, removed"],
    ["audit_log", 0, "action", "invite.delete", ""],
  ];
  for (const [table, index, column, value, allowed] of cases) {
    const error =
      column === "action"
        ? `${table} row ${index + 1}: action isn't one the app records`
        : `${table} row ${index + 1}: ${column} must be one of ${allowed}`;
    await expectRefused((file) => (row(file, table, index)[column] = value as string), error);
  }
  await expectRefused(
    (file) => (row(file, "players", 1).is_admin = 2),
    "players row 2: is_admin must be 0 or 1",
  );
  await expectRefused(
    (file) => (row(file, "games", 0).score_a = 100),
    "games row 1: score_a must be a whole number from 0 to 99",
  );
  await expectRefused(
    (file) => (row(file, "game_players", 0).sinks = 10),
    "game_players row 1: sinks must be a whole number from 0 to 9",
  );
});

it("a game whose columns contradict its status is refused", async () => {
  await expectRefused(
    (file) => (row(file, "games", 5).confirmed_at = T0 - MINUTE),
    "games row 6: confirmed_at must be set exactly when the game is confirmed or voided",
  );
  await expectRefused(
    (file) => (row(file, "games", 0).confirmed_at = null),
    "games row 1: confirmed_at must be set exactly when the game is confirmed or voided",
  );
  await expectRefused(
    (file) => (row(file, "games", 1).void_reason = null),
    "games row 2: voided_by, voided_at and void_reason must be set exactly when the game is voided",
  );
  await expectRefused(
    (file) => (row(file, "games", 0).voided_at = T0 - MINUTE),
    "games row 1: voided_by, voided_at and void_reason must be set exactly when the game is voided",
  );
  await expectRefused((file) => {
    row(file, "games", 4).dispute_by = null;
    row(file, "games", 4).dispute_reason = null;
  }, "games row 5: a disputed game has dispute_by");
  await expectRefused(
    (file) => (row(file, "games", 3).dispute_reason = "Late"),
    "games row 4: dispute_reason needs dispute_by",
  );
});

it("dispute columns on a game that isn't disputed, withdrawn or expired are refused", async () => {
  // The app never writes them, and anonymizing relies on it (S9's note).
  for (const index of [0, 1, 5]) {
    await expectRefused(
      (file) => (row(file, "games", index).dispute_by = 3),
      `games row ${index + 1}: only a disputed, withdrawn or expired game has dispute_by or dispute_reason`,
    );
  }
});

it("a confirmation by a player who isn't in the game is refused", async () => {
  await expectRefused(
    (file) => (row(file, "confirmations", 0).player_id = 4),
    "confirmations row 1: player 4 isn't one of game 1's players",
  );
  await expectRefused(
    (file) => file.confirmations.push({ ...row(file, "confirmations", 0), game_id: 99 }),
    "confirmations row 15: player 1 isn't one of game 99's players",
  );
  await expectRefused(
    (file) => file.confirmations.push({ ...row(file, "confirmations", 0) }),
    "confirmations row 15: game 1 already has player 1's confirmation",
  );
});

it("confirmations that disagree with the game's status are refused", async () => {
  // A confirmed game missing one would count in standings without everyone's say.
  await expectRefused(
    (file) => file.confirmations.splice(2, 1),
    "games row 1: a confirmed game has every player's confirmation of its revision",
  );
  await expectRefused(
    (file) => (row(file, "confirmations", 4).revision = 1),
    "games row 2: a voided game has every player's confirmation of its revision",
  );
  // A pending game everyone confirmed could never be confirmed.
  await expectRefused(
    (file) =>
      file.confirmations.push(
        ...[2, 4].map((player) => ({
          game_id: 6,
          player_id: player,
          revision: 2,
          confirmed_at: T0 - MINUTE,
        })),
      ),
    "games row 6: a pending game can't have every player's confirmation of its revision",
  );
});

it("a dispute or void reason not as the app stores it is refused", async () => {
  const dispute = "games row 5: dispute_reason isn't a reason as the app stores it";
  for (const reason of ["It was \u202E7–6", " It was 7–6", "It  was", "", "x".repeat(201), 7]) {
    await expectRefused((file) => (row(file, "games", 4).dispute_reason = reason), dispute);
  }
  await expectRefused(
    (file) => (row(file, "games", 1).void_reason = "Entered \u2067twice"),
    "games row 2: void_reason isn't a reason as the app stores it",
  );
});

it("a void reason of only invisible characters is refused", async () => {
  await expectRefused(
    (file) => (row(file, "games", 1).void_reason = "\u200B"),
    "games row 2: void_reason isn't a reason as the app stores it",
  );
});

it("a timestamp outside 0 to the import time is refused", async () => {
  await expectRefused(
    (file) => (row(file, "games", 0).played_at = T0 + 1),
    "games row 1: played_at must be a time in ms from 0 to the import time",
  );
  const cases: [string, number, string, unknown][] = [
    ["players", 0, "created_at", -1],
    ["players", 4, "removed_at", 1.5],
    ["confirmations", 0, "confirmed_at", 8.64e15 + 1],
    ["audit_log", 0, "at", "0"],
    ["seasons", 0, "started_at", T0 + 1],
  ];
  for (const [table, index, column, value] of cases) {
    await expectRefused(
      (file) => (row(file, table, index)[column] = value as number),
      `${table} row ${index + 1}: ${column} must be a time in ms from 0 to the import time`,
    );
  }
  await expectRefused(
    (file) => (file.exported_at = T0 + 1),
    "exported_at must be a time in ms from 0 to the import time",
  );
  // The one exception: expiry is a week after the last change, as the app writes it.
  await expectRefused(
    (file) => (row(file, "games", 4).expires_at = T0 + 7 * DAY),
    "games row 5: expires_at must be updated_at plus 7 days",
  );
});

it("ids that aren't positive safe integers, or repeat, are refused", async () => {
  for (const [table, value] of [
    ["players", 0],
    ["players", -1],
    ["games", 2 ** 53],
    ["seasons", 1.5],
    ["rules", "1"],
    ["audit_log", null],
  ] as const) {
    await expectRefused(
      (file) => (row(file, table, 0).id = value),
      `${table} row 1: id must be a whole number from 1 to 9007199254740991`,
    );
  }
  await expectRefused(
    (file) => (row(file, "games", 1).id = 1),
    "games row 2: id 1 is used by an earlier row",
  );
});

it("display names not as the app stores them are refused", async () => {
  const name = "players row 2: display_name isn't a display name as the app stores it";
  for (const value of ["B\u202Eo", " Bo", "B  o", "", "x".repeat(25), 7]) {
    await expectRefused((file) => (row(file, "players", 1).display_name = value), name);
  }
  await expectRefused(
    (file) => (row(file, "players", 1).display_name_key = "Bo"),
    "players row 2: display_name_key isn't the key of display_name",
  );
  await expectRefused((file) => {
    row(file, "players", 1).display_name = "ADA";
    row(file, "players", 1).display_name_key = "ada";
  }, "players row 2: display_name_key is the same as an earlier player's");
  // "Former player N" names, and the suffix that keeps them apart, are what anonymizing
  // writes; one may run past 24 characters. Only an anonymized player has such a name
  // without passing the display-name rules.
  const { league, token } = await importTarget();
  const file = validExport();
  Object.assign(row(file, "players", 4), {
    display_name: "Former player 5 (12345678)",
    display_name_key: "former player 5 (12345678)",
  });
  expect((await importLeague(league, { token, file })).response.status).toBe(200);
  await expectRefused((changed) => {
    Object.assign(row(changed, "players", 4), {
      anonymized: 0,
      display_name: "Former player 5 (12345678)",
      display_name_key: "former player 5 (12345678)",
    });
  }, "players row 5: display_name isn't a display name as the app stores it");
  // N is the player's id, and a suffix starts at 2, so the name stays short: nothing else
  // bounds it, and anonymizing again can't rename an anonymized player.
  for (const anonymous of [
    "Former player 6",
    "Former player 05",
    "Former player 5 (1)",
    "Former player 5 (02)",
    "Former player 5 ()",
    `Former player 5 (${"9".repeat(17)})`,
    `Former player ${"5".repeat(100_000)}`,
  ]) {
    await expectRefused((changed) => {
      Object.assign(row(changed, "players", 4), {
        display_name: anonymous,
        display_name_key: anonymous.toLowerCase(),
      });
    }, "players row 5: display_name isn't a display name as the app stores it");
  }
});

it("a player's status columns must agree", async () => {
  await expectRefused(
    (file) => (row(file, "players", 1).removed_at = T0 - DAY),
    "players row 2: removed_at must be set exactly when the player is removed",
  );
  await expectRefused(
    (file) => (row(file, "players", 4).is_admin = 1),
    "players row 5: a removed player can't be an admin",
  );
  await expectRefused(
    (file) => (row(file, "players", 1).anonymized = 1),
    "players row 2: only a removed player can be anonymized",
  );
  await expectRefused((file) => {
    for (const player of file.players.slice(0, 4)) {
      Object.assign(player, { status: "removed", removed_at: T0 - DAY, is_admin: 0 });
    }
  }, "The export has no active player to import as.");
});

it("rules the app can't apply are refused", async () => {
  // ('points', NULL) passes migration 2's CHECK; the game form and /admin would then throw.
  await expectRefused(
    (file) => (row(file, "rules", 1).sink_points = null),
    "rules row 2: these aren't rules the app can apply",
  );
  for (const [column, value] of [
    ["target", 22],
    ["win_by", 3],
    ["sink_rule", "bonus"],
  ] as const) {
    await expectRefused(
      (file) => (row(file, "rules", 0)[column] = value),
      "rules row 1: these aren't rules the app can apply",
    );
  }
  // Points per sink only when sinks score points, as the app stores them.
  await expectRefused(
    (file) => (row(file, "rules", 0).sink_points = 2),
    "rules row 1: these aren't rules the app can apply",
  );
  await expectRefused((file) => {
    file.rules = [];
    for (const game of file.games) game.rules_id = 99;
  }, "The export has no rules: the game form needs the league's current rules.");
});

it("season names not as startSeason stores them are refused", async () => {
  const name = "seasons row 2: name isn't a season name as the app stores it";
  for (const value of ["Spring\u202E 2027", " Spring", "Spring  2027", "", "x".repeat(41)]) {
    await expectRefused((file) => (row(file, "seasons", 1).name = value), name);
  }
  for (const value of ["All time", "ALL TIME", "ａｌｌ ｔｉｍｅ"]) {
    await expectRefused(
      (file) => (row(file, "seasons", 1).name = value),
      "seasons row 2: name can't be “All time”, the picker's name for every season together",
    );
  }
});

it("two seasons whose names share a key are refused", async () => {
  await expectRefused(
    (file) => (row(file, "seasons", 1).name = "season 1"),
    "seasons row 2: name is the same as an earlier season's",
  );
});

it("a file with no season is refused", async () => {
  await expectRefused((file) => {
    file.seasons = [];
    for (const game of file.games) game.season_id = 99;
    file.audit_log = file.audit_log.filter(({ action }) => action !== "season.start");
  }, "The export has no season: the league needs at least one.");
});

it("an export with more seasons than an import may is refused", async () => {
  // Each season adds a row to every pass over the games and an option to every picker, for
  // good; the app starts at most one a day.
  const seasons = (file: ExportFile, count: number) => {
    for (let id = file.seasons.length + 1; id <= count; id++) {
      file.seasons.push({ id, name: `Season ${id}`, started_at: T0 - DAY, started_by: 1 });
    }
  };
  await expectRefused(
    (file) => seasons(file, IMPORT_SEASON_CAP + 1),
    `The export has ${IMPORT_SEASON_CAP + 1} seasons, more than the ${IMPORT_SEASON_CAP} an import may: each adds a row to every pass over the games, for good.`,
  );
  const most = validExport();
  seasons(most, IMPORT_SEASON_CAP);
  expect(parseImport(most, T0).ok).toBe(true);
});

it("an anonymized player's reasons are refused, as anonymizing removes them", async () => {
  // Player 5 is anonymized. A dispute reason of theirs is cleared, and a void reason
  // replaced by the placeholder (src/admin/players.ts). Here they play games 3 and 5 in
  // Di's place (game_players rows 12 and 20).
  await expectRefused((file) => {
    row(file, "game_players", 19).player_id = 5;
    row(file, "games", 4).dispute_by = 5;
  }, "games row 5: dispute_by is an anonymized player, so dispute_reason must be empty");
  const withdrawn = (file: ExportFile) => {
    row(file, "game_players", 11).player_id = 5;
    Object.assign(row(file, "games", 2), { dispute_by: 5, dispute_reason: null });
  };
  await expectRefused((file) => {
    withdrawn(file);
    row(file, "games", 2).dispute_reason = "Wrong score";
  }, "games row 3: dispute_by is an anonymized player, so dispute_reason must be empty");
  await expectRefused(
    (file) => (row(file, "games", 1).voided_by = 5),
    `games row 2: voided_by is an anonymized player, so void_reason must be “${ANONYMIZED_VOID_REASON}”`,
  );
  const scrubbed = validExport();
  withdrawn(scrubbed);
  Object.assign(row(scrubbed, "games", 1), { voided_by: 5, void_reason: ANONYMIZED_VOID_REASON });
  expect(parseImport(scrubbed, T0)).toMatchObject({ ok: true });
});

it("audit targets must name rows in the file, except invites", async () => {
  // Invites are never exported, so an invite target never resolves: the valid export's
  // invite:1 to invite:3 have no rows. Every other kind must.
  for (const [index, target] of [
    [3, "player:9"],
    [10, "rules:9"],
    [11, "season:9"],
    [12, "game:9"],
  ] as const) {
    await expectRefused(
      (file) => (row(file, "audit_log", index).target = target),
      `audit_log row ${index + 1}: target ${target} names no row in the export`,
    );
  }
  // The kind of target follows from the action.
  await expectRefused(
    (file) => (row(file, "audit_log", 12).target = "player:1"),
    "audit_log row 13: target must be game:<id> for game.void",
  );
  await expectRefused(
    (file) => (row(file, "audit_log", 0).target = "invite:01"),
    "audit_log row 1: target must be invite:<id> for invite.create",
  );
});

it("audit actors and details must be as the app writes them", async () => {
  await expectRefused(
    (file) => (row(file, "audit_log", 9).actor_id = 1),
    "audit_log row 10: actor_id must be empty exactly for admin.recover",
  );
  await expectRefused(
    (file) => (row(file, "audit_log", 0).actor_id = null),
    "audit_log row 1: actor_id must be empty exactly for admin.recover",
  );
  // A removal records whether it anonymized; nothing else records a detail.
  for (const detail of [
    '{"name":"Ada"}',
    "[]",
    "{",
    '{"n":null}',
    "7",
    null,
    "{}",
    '{"anonymized":1}',
    '{ "anonymized": false }',
    '{"anonymized":false,"n":1}',
    `{"anonymized":false${" ".repeat(1_000)}}`,
  ]) {
    await expectRefused(
      (file) => (row(file, "audit_log", 7).detail = detail),
      "audit_log row 8: detail isn't what the app records for player.remove",
    );
  }
  for (const detail of ['{"anonymized":true}', '{"n":1}', "{ }"]) {
    await expectRefused(
      (file) => (row(file, "audit_log", 0).detail = detail),
      "audit_log row 1: detail isn't what the app records for invite.create",
    );
  }
  const removal = validExport();
  row(removal, "audit_log", 7).detail = '{"anonymized":true}';
  expect(parseImport(removal, T0).ok).toBe(true);
});

it("a submitter with more than the open-game cap is refused", async () => {
  // Every member page reads the open games, bounded by the cap per submitter.
  await expectRefused((file) => {
    for (let index = 0; index < OPEN_GAME_CAP - 1; index++) {
      const id = 100 + index;
      file.games.push({ ...row(file, "games", 5), id, revision: 1 });
      file.game_players.push(
        ...[1, 2, 3, 4].map((player) => ({
          game_id: id,
          player_id: player,
          team: player <= 2 ? "A" : "B",
          points: player % 2 === 1 ? 4 : 3,
          sinks: 0,
        })),
      );
    }
  }, `games row 15: submitted_by 1 has more than ${OPEN_GAME_CAP} open games`);
});

it("an export that would write more rows than an import may is refused", async () => {
  // A confirmed game writes 23 rows (§3.9): this one writes over the budget, in well under
  // 5 MB.
  const games = Math.ceil(IMPORT_ROW_BUDGET / 23) + 10;
  const file = validExport();
  for (let index = 0; index < games; index++) {
    const id = 1000 + index;
    file.games.push({ ...row(file, "games", 0), id });
    const players = [1, 2, 3, 4];
    file.game_players.push(
      ...players.map((player) => ({
        game_id: id,
        player_id: player,
        team: player <= 2 ? "A" : "B",
        points: player % 2 === 1 ? 4 : 3,
        sinks: 0,
      })),
    );
    file.confirmations.push(
      ...players.map((player) => ({
        game_id: id,
        player_id: player,
        revision: 1,
        confirmed_at: T0 - DAY,
      })),
    );
  }
  expect(JSON.stringify(file).length).toBeLessThan(MB5);
  const { league, token } = await importTarget();
  const response = await startImport(league, token, file);
  const { error } = await response.json<{ error: string }>();
  expect(error).toMatch(
    /^Importing this export would write [\d,]+ rows, more than the 90,000 an import may: the free plan stops writes for the day at 100,000\.$/,
  );
  expect(response.status).toBe(400);
  await expectEmpty(league);
});

it("the import writes the rows it counts", async () => {
  // Measured per table: what Cloudflare meters as rows written, indexes included.
  const counted = await runInDurableObject(
    env.LEAGUE.get(env.LEAGUE.newUniqueId()),
    (_instance, state) => {
      const parsed = parseImport(validExport(), T0);
      if (!parsed.ok) throw new Error(parsed.error);
      const written = new Map<string, number>();
      const sql = new Proxy(state.storage.sql, {
        get(target, property) {
          if (property === "exec") {
            return (query: string, ...bindings: unknown[]) => {
              const cursor = target.exec(query, ...(bindings as SqlStorageValue[]));
              const table = /^\s*INSERT INTO (\w+)/i.exec(query)?.[1] ?? "other";
              cursor.toArray();
              written.set(table, (written.get(table) ?? 0) + cursor.rowsWritten);
              return cursor;
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      state.storage.transactionSync(() =>
        writeImport(sql, parsed.rows, {
          importerId: 1,
          importerHandle: new Uint8Array(16),
        }),
      );
      return { written: Object.fromEntries(written) };
    },
  );
  const file = validExport();
  const expected = Object.fromEntries(
    Object.entries(IMPORT_ROW_COSTS).map(([table, cost]) => [
      table,
      cost * (file[table] as Row[]).length,
    ]),
  );
  expect(counted.written).toEqual(expected);
  // A confirmed game, with its four players and four confirmations.
  expect(
    IMPORT_ROW_COSTS.games + 4 * IMPORT_ROW_COSTS.game_players + 4 * IMPORT_ROW_COSTS.confirmations,
  ).toBe(23);
});

it("the import counts what the first reads after it write", async () => {
  // A member page expires the open games; the first view of the standings keeps a pass:
  // a row per period (all time and each season) and an Elo history per player who has a
  // confirmed game. Measured as the import's own rows are.
  const measured = await runInDurableObject(
    env.LEAGUE.get(env.LEAGUE.newUniqueId()),
    (_instance, state) => {
      const parsed = parseImport(validExport(), T0);
      if (!parsed.ok) throw new Error(parsed.error);
      let inserts = 0;
      state.storage.transactionSync(() =>
        writeImport(
          metered(state.storage.sql, (_query, rows) => {
            inserts += rows;
          }),
          parsed.rows,
          { importerId: 1, importerHandle: new Uint8Array(16) },
        ),
      );
      let written = 0;
      const sql = metered(state.storage.sql, (_query, rows) => {
        written += rows;
      });
      // Games 5 and 6 are open: a week and a day on, both have expired.
      expireGames(sql, T0 + 8 * DAY);
      const expiry = written;
      written = 0;
      keptStats({ sql, storage: state.storage } as unknown as LeagueContext, "all");
      return { inserts, expiry, pass: written, counted: importRowsWritten(parsed.rows) };
    },
  );
  expect(measured.expiry).toBe(2 * IMPORT_FIRST_READ_COSTS.expiry);
  // All time and two seasons; Ada, Bo, Cy and player 5 played the one confirmed game.
  expect(measured.pass).toBe(
    3 * IMPORT_FIRST_READ_COSTS.period + 4 * IMPORT_FIRST_READ_COSTS.history,
  );
  expect(measured.counted).toBe(measured.inserts + measured.expiry + measured.pass);
});

it("a rejected import leaves the database empty", async () => {
  // Refused at the second step: the file changed since the first, or the token did.
  const changed = await importTarget();
  const moved = { ...validExport(), exported_at: T0 - 2 * MINUTE };
  const second = await importLeague(changed.league, {
    token: changed.token,
    file: validExport(),
    finishWith: moved,
  });
  expect(await second.response.json()).toEqual({
    error: "the export changed since the first step",
  });
  expect(second.response.status).toBe(400);
  await expectEmpty(changed.league, "changed file");

  const rotated = await importTarget();
  const started = await startImport(rotated.league, rotated.token, validExport());
  const options = await started.json<CreationOptionsJSON>();
  await rotateSetupToken(rotated.league, randomToken());
  const late = await rotated.league.fetch(
    "/setup/import/register",
    jsonPost({
      credential: await new SoftAuthenticator().register(options, { origin: ORIGIN }),
      file: validExport(),
    }),
  );
  expect(await late.json()).toEqual({ error: "setup token changed" });
  expect(late.status).toBe(400);
  await expectEmpty(rotated.league, "rotated token");

  // A write that fails partway takes back everything before it: the database refuses an
  // audit row whose detail isn't JSON (migration 7's CHECK), after every other table is
  // written.
  const failing = await freshLeague({ SETUP_TOKEN: randomToken() });
  await runInDurableObject(failing.stub, (_instance, state) => {
    const parsed = parseImport(validExport(), T0);
    if (!parsed.ok) throw new Error(parsed.error);
    const last = parsed.rows.audit_log.at(-1);
    if (last) last.detail = "{";
    expect(() =>
      state.storage.transactionSync(() =>
        writeImport(state.storage.sql, parsed.rows, {
          importerId: 1,
          importerHandle: new Uint8Array(16),
        }),
      ),
    ).toThrow();
  });
  await expectEmpty(failing, "failed write");
});
