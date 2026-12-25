// SPEC.md §3.5 "Submitting" and §3.8: a member records a game through the form; it is
// validated against the current rules and stored pending, with the submitter's own
// confirmation. The other three see it under "Waiting for you", and the nav bar counts it.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { submitGame } from "../src/games/service";
import { ROUTES } from "../src/http/routes";
import {
  edit,
  expectRedirect,
  get,
  IDS,
  section,
  selectOptions,
  submit,
  waitingBadge,
  withdraw,
} from "./helpers/games";
import {
  DAY,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  removePlayer,
  sessionActor,
  T0,
  type TestLeague,
} from "./helpers/league";

async function gameCount(league: TestLeague): Promise<number> {
  const [row] = await league.query<{ count: number }>("SELECT COUNT(*) AS count FROM games");
  return row?.count ?? -1;
}

it("submit records the submitter's confirmation", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const [season] = await league.query<{ id: number }>("SELECT id FROM seasons");
  const [rules] = await league.query<{ id: number }>("SELECT id FROM rules");
  league.clock.now = T0 + 5 * MINUTE;

  await expectRedirect(await submit(league, admin.cookie, { b1Sinks: "2" }), "/");

  const at = T0 + 5 * MINUTE;
  expect(await league.query("SELECT * FROM games")).toEqual([
    {
      id: 1,
      status: "pending",
      revision: 1,
      submitted_by: 1,
      season_id: season?.id,
      rules_id: rules?.id,
      played_at: at,
      updated_at: at,
      expires_at: at + 7 * DAY,
      score_a: 7,
      score_b: 5,
      winner: "A",
      dispute_by: null,
      dispute_reason: null,
      confirmed_at: null,
      voided_by: null,
      voided_at: null,
      void_reason: null,
    },
  ]);
  expect(await league.query("SELECT * FROM game_players ORDER BY player_id")).toEqual([
    { game_id: 1, player_id: 1, team: "A", points: 4, sinks: 0 },
    { game_id: 1, player_id: 2, team: "A", points: 3, sinks: 0 },
    { game_id: 1, player_id: 3, team: "B", points: 3, sinks: 2 },
    { game_id: 1, player_id: 4, team: "B", points: 2, sinks: 0 },
  ]);
  expect(await league.query("SELECT * FROM confirmations")).toEqual([
    { game_id: 1, player_id: 1, revision: 1, confirmed_at: at },
  ]);
});

it("a submitter on team B is confirmed the same way, and team B can win", async () => {
  const { league, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);

  const fields = { a1Points: "3", a2Points: "2", scoreA: "5", b1Points: "5", scoreB: "7" };
  await expectRedirect(await submit(league, players.Di.cookie, fields), "/");

  expect(await league.query("SELECT submitted_by, score_a, score_b, winner FROM games")).toEqual([
    { submitted_by: 4, score_a: 5, score_b: 7, winner: "B" },
  ]);
  expect(await league.query("SELECT player_id, revision FROM confirmations")).toEqual([
    { player_id: 4, revision: 1 },
  ]);
});

it("11th open game is 429", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  for (let game = 1; game <= 10; game++) {
    await expectRedirect(await submit(league, admin.cookie), "/");
  }

  const eleventh = await submit(league, admin.cookie);
  expect(eleventh.status).toBe(429);
  expect(await eleventh.text()).toContain(
    "You have 10 games waiting for confirmation. Record another once one is confirmed, withdrawn or expired.",
  );
  expect(await gameCount(league)).toBe(10);

  // The cap is per submitter: Bo can still record a game.
  await expectRedirect(await submit(league, players.Bo.cookie), "/");
  expect(
    await league.query(
      "SELECT submitted_by, COUNT(*) AS games FROM games GROUP BY submitted_by ORDER BY 1",
    ),
  ).toEqual([
    { submitted_by: 1, games: 10 },
    { submitted_by: 2, games: 1 },
  ]);
});

// Added after S10 (2026-12-22): a game recorded writes 19 rows and an edit 23, and when the
// free plan's daily rows-written quota runs out every write in the league stops until
// midnight UTC. So a player records or edits at most 50 games a UTC day (§3.5 "Daily cap").
// Withdrawing, confirming and rejecting are bounded by those.
const DAILY_CAP =
  "You have recorded or edited 50 games today, the most allowed in a day. Try again after midnight UTC.";

// Records and edits `count` games (2 to 50) as the player, in a league with no games yet:
// game 1, edited up to 24 times, then new games, each withdrawn to stay under the
// open-game cap. Both kinds, so every test of the cap sees them share it.
async function recordAndEdit(league: TestLeague, cookie: string, count: number) {
  await expectRedirect(await submit(league, cookie), "/");
  const edits = Math.min(24, count - 1);
  for (let revision = 1; revision <= edits; revision++) {
    await expectRedirect(await edit(league, cookie, 1, revision), "/games/1");
  }
  for (let id = 2; id <= count - edits; id++) {
    await expectRedirect(await submit(league, cookie), "/");
    await expectRedirect(await withdraw(league, cookie, id), `/games/${id}`);
  }
}

// How many games there are, game 1's revision, and what Ada has used of her daily cap.
function capState(league: TestLeague) {
  return league.query(
    `SELECT (SELECT COUNT(*) FROM games) AS games,
       (SELECT revision FROM games WHERE id = 1) AS revision,
       (SELECT count FROM rate_limits WHERE bucket = 'games:1') AS used`,
  );
}

it("a player's 51st game recorded in a UTC day is 429 and writes nothing", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await recordAndEdit(league, admin.cookie, 50);
  expect(await capState(league)).toEqual([{ games: 26, revision: 25, used: 50 }]);

  const recorded = await submit(league, admin.cookie);
  expect(recorded.status).toBe(429);
  expect(await recorded.text()).toContain(DAILY_CAP);
  expect(await capState(league)).toEqual([{ games: 26, revision: 25, used: 50 }]);
});

it("a player's 51st edit in a UTC day is 429, on the edit form, and writes nothing", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await recordAndEdit(league, admin.cookie, 50);

  const edited = await edit(league, admin.cookie, 1, 25);
  expect(edited.status).toBe(429);
  const form = await edited.text();
  expect(form).toContain(DAILY_CAP);
  expect(form).toContain('<form method="post" action="/games/1/edit">');
  expect(await capState(league)).toEqual([{ games: 26, revision: 25, used: 50 }]);
});

it("a refused recording or edit doesn't count toward the daily cap", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const notWonBy2 = { b1Points: "4", scoreB: "6" };
  await expectRedirect(await submit(league, admin.cookie), "/");
  // A form the rules refuse, recorded or as an edit.
  for (const refused of [
    await submit(league, admin.cookie, notWonBy2),
    await edit(league, admin.cookie, 1, 1, notWonBy2),
  ]) {
    expect(refused.status).toBe(400);
    await refused.arrayBuffer();
  }
  // An edit of a revision that is no longer current.
  await expectRedirect(await edit(league, admin.cookie, 1, 1), "/games/1");
  const stale = await edit(league, admin.cookie, 1, 1);
  expect(stale.status).toBe(409);
  await stale.arrayBuffer();
  // A game past the open-game cap.
  for (let game = 2; game <= 10; game++) {
    await expectRedirect(await submit(league, admin.cookie), "/");
  }
  const eleventh = await submit(league, admin.cookie);
  expect(eleventh.status).toBe(429);
  expect(await eleventh.text()).toContain("You have 10 games waiting for confirmation.");

  // Only the 10 games recorded and the one edit count.
  expect(await capState(league)).toEqual([{ games: 10, revision: 2, used: 11 }]);
});

it("the daily cap is per player", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await recordAndEdit(league, admin.cookie, 50);

  await expectRedirect(await submit(league, players.Bo.cookie), "/");
  expect(
    await league.query(
      "SELECT bucket, count FROM rate_limits WHERE bucket LIKE 'games:%' ORDER BY bucket",
    ),
  ).toEqual([
    { bucket: "games:1", count: 50 },
    { bucket: "games:2", count: 1 },
  ]);
});

it("the daily cap lifts at midnight UTC", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await recordAndEdit(league, admin.cookie, 50);
  const midnight = Date.UTC(2026, 11, 18);

  league.clock.now = midnight - 1;
  const late = await submit(league, admin.cookie);
  expect(late.status).toBe(429);
  expect(await late.text()).toContain(DAILY_CAP);
  league.clock.now = midnight;
  await expectRedirect(await submit(league, admin.cookie), "/");
  expect(
    await league.query("SELECT count, window_start FROM rate_limits WHERE bucket = 'games:1'"),
  ).toEqual([{ count: 1, window_start: midnight }]);
});

// The clock is the platform's, but if it ever goes back across midnight the count must
// carry on rather than restart: a cap that fails open would allow a second 50 in one day.
it("a clock turned back across midnight UTC carries on the daily count", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const midnight = Date.UTC(2026, 11, 18);
  league.clock.now = midnight + MINUTE;
  await recordAndEdit(league, admin.cookie, 49);

  league.clock.now = midnight - MINUTE;
  await expectRedirect(await submit(league, admin.cookie), "/");
  const after = await submit(league, admin.cookie);
  expect(after.status).toBe(429);
  expect(await after.text()).toContain(DAILY_CAP);
  expect(
    await league.query("SELECT count, window_start FROM rate_limits WHERE bucket = 'games:1'"),
  ).toEqual([{ count: 50, window_start: midnight }]);
});

it("pending game appears in the other three's waiting list and badge", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  league.clock.now = Date.UTC(2026, 11, 18, 21, 30);
  await expectRedirect(await submit(league, admin.cookie), "/");
  const line = "Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada · 2026-12-18 21:30 UTC";

  for (const name of ["Bo", "Cy", "Di"] as const) {
    const { cookie } = players[name];
    const home = await (await get(league, "/", cookie)).text();
    expect(section(home, "waiting"), name).toContain(`<li><a href="/games/1">${line}</a></li>`);
    expect(section(home, "open"), name).toContain("No other open games.");
    expect(waitingBadge(home), name).toBe("1");
    // On every member page, not only home.
    expect(waitingBadge(await (await get(league, "/players", cookie)).text()), name).toBe("1");
  }

  const home = await (await get(league, "/", admin.cookie)).text();
  expect(section(home, "waiting")).toContain("Nothing is waiting for you.");
  expect(section(home, "open")).toContain(
    `<li><a href="/games/1">${line} · waiting for Bo, Cy and Di</a></li>`,
  );
  expect(home).toContain('<a href="/games/new">Record a game</a>');
  expect(waitingBadge(home)).toBe("0");
});

// SPEC.md §3.8: the nav bar of every member page counts the games waiting for you, and
// app.js takes a page without the count for one rendered without a session, which clears
// the kept pages. Each handler passes its player to c.render itself, so the walk covers
// every member GET in the route table: a new one without an id here fails until it's added.
it("every member page shows the waiting count", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve", "Fay"]);
  // Game 1: Bo's, with Ada in it, so one game waits for Ada. Game 2: Ada's, for /edit.
  await expectRedirect(await submit(league, players.Bo.cookie, { a1: IDS.Bo, a2: IDS.Ada }), "/");
  await expectRedirect(await submit(league, admin.cookie), "/");
  // Eve (5) is removed and keeps her name, for /anonymize; Fay (6) is active, for /remove.
  await expectRedirect(await removePlayer(league, admin.cookie, 5), "/admin");
  const ids: Record<string, string> = {
    "/players/:id": IDS.Bo,
    "/games/:id": "1",
    "/games/:id/edit": "2",
    "/admin/players/:id/remove": "6",
    "/admin/players/:id/anonymize": "5",
  };
  // A download, not a page: it has no nav bar, and each one spends one of the day's exports.
  const pages = ROUTES.filter(
    ({ method, access, path }) =>
      method === "GET" && access !== "public" && path !== "/admin/export",
  );
  expect(pages.length).toBeGreaterThan(5);

  for (const { path } of pages) {
    const id = ids[path];
    if (path.includes(":id")) expect(id, `an id for ${path}`).toBeDefined();
    const url = path.replace(":id", id ?? "");
    const response = await get(league, url, admin.cookie);
    expect(response.status, url).toBe(200);
    expect(waitingBadge(await response.text()), url).toBe("1");
  }
});

it("an invalid game re-renders the form with errors next to the fields", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);

  const response = await submit(league, admin.cookie, { scoreB: "6", b2Points: "3" });
  expect(response.status).toBe(400);
  const html = await response.text();
  // Hono escapes the apostrophe.
  expect(html).toContain(
    '<p role="alert">7–6 can&#39;t be a final score: first to 7, win by 2.</p>',
  );
  // What was entered is kept.
  expect(html).toMatch(/<input name="scoreB" [^>]*value="6"/);
  expect(html).toMatch(/<input name="b2Points" [^>]*value="3"/);
  expect(selectOptions(html, "b2").find(({ selected }) => selected)?.label).toBe("Di");

  // A field's error sits beside it, and the field points to it.
  const sums = await submit(league, admin.cookie, { a2Points: "2" });
  expect(sums.status).toBe(400);
  const sumsHtml = await sums.text();
  expect(sumsHtml).toMatch(
    /<input name="scoreA" [^>]*aria-invalid="true" aria-describedby="scoreA-error"[^>]*\/> <strong id="scoreA-error">Team A&#39;s points add up to 6, not 7.<\/strong>/,
  );
  expect(await gameCount(league)).toBe(0);
});

it("a removed player is refused", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await removePlayer(league, admin.cookie, IDS.Di), "/admin");

  const response = await submit(league, admin.cookie);
  expect(response.status).toBe(400);
  expect(await response.text()).toContain(
    '<strong id="b2-error">Choose an active player.</strong>',
  );
  expect(await gameCount(league)).toBe(0);
});

it("the form lists active players and preselects the submitter", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  await expectRedirect(await removePlayer(league, admin.cookie, 5), "/admin");

  const response = await get(league, "/games/new", players.Bo.cookie);
  expect(response.status).toBe(200);
  const html = await response.text();
  const listed = [
    { value: "", label: "Choose a player", selected: false },
    { value: "1", label: "Ada", selected: false },
    { value: "2", label: "Bo", selected: false },
    { value: "3", label: "Cy", selected: false },
    { value: "4", label: "Di", selected: false },
  ];
  expect(selectOptions(html, "a1")).toEqual(
    listed.map((option) => ({ ...option, selected: option.value === "2" })),
  );
  for (const slot of ["a2", "b1", "b2"]) {
    expect(selectOptions(html, slot), slot).toEqual(
      listed.map((option) => ({ ...option, selected: option.value === "" })),
    );
  }
  expect(html).toContain('<form method="post" action="/games">');
});

it("a submission whose session ended while it waited changes nothing", async () => {
  const { league } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const actor = await sessionActor(league, 1);
  // Signed out (or recovered, or re-enrolled) while the form's body was arriving.
  await league.query("DELETE FROM sessions WHERE token_hash = ?", actor.sessionHash);

  const result = await runInDurableObject(league.stub, (instance, state) =>
    submitGame(leagueContext(instance, state), actor, {
      scoreA: 7,
      scoreB: 5,
      slots: {
        a1: { playerId: 1, points: 4, sinks: 0 },
        a2: { playerId: 2, points: 3, sinks: 0 },
        b1: { playerId: 3, points: 3, sinks: 0 },
        b2: { playerId: 4, points: 2, sinks: 0 },
      },
    }),
  );
  expect(result).toEqual({ ok: false, status: 401, error: "sign in first" });
  expect(await gameCount(league)).toBe(0);
  expect(await league.query("SELECT * FROM confirmations")).toEqual([]);
});
