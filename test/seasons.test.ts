// SPEC.md §3.7 "Seasons": an admin starts a named season, which begins now. Games take the
// season they were submitted in, and keep it. Standings, pairs and player pages show one
// period at a time, a season or All time, the current season unless the picker says
// otherwise, and each season starts everyone at 1000 again.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ADMINS_ONLY } from "../src/admin/access";
import { startSeason as startSeasonService } from "../src/admin/seasons";
import type { League } from "../src/league";
import {
  confirm,
  edit,
  expectRedirect,
  get,
  playerLink,
  selectOptions,
  submit,
  tableRows,
} from "./helpers/games";
import {
  type AcceptedInvite,
  DAY,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  sessionActor,
  startSeason,
  T0,
  type TestLeague,
} from "./helpers/league";

// Team A loses 5–7: A(3, 2) B(4, 3), with the default form's slots.
const A_LOSES = {
  a1Points: "3",
  a2Points: "2",
  scoreA: "5",
  b1Points: "4",
  b2Points: "3",
  scoreB: "7",
};

const NO_GAMES = "<p>No confirmed games yet.</p>";
const NO_SEASON = "There is no such season.";
const NAME_ERROR =
  "A season name must be 1 to 40 characters, with no control, zero-width or bidi characters.";
const NAME_TAKEN = "There is already a season with that name.";
const ALL_TIME_NAME =
  "“All time” is what the picker calls every season together: choose another name.";
const ONE_A_DAY = "A season has started today already. Start the next after midnight UTC.";
// The first midnight UTC after T0.
const MIDNIGHT = Date.UTC(2026, 11, 18);

async function page(league: TestLeague, path: string, cookie: string): Promise<string> {
  const response = await get(league, path, cookie);
  expect(response.status, path).toBe(200);
  return response.text();
}

// Each of `players` confirms the game at `revision`.
async function confirmBy(
  league: TestLeague,
  gameId: number,
  players: readonly AcceptedInvite[],
  revision = 1,
): Promise<void> {
  for (const player of players) {
    await expectRedirect(
      await confirm(league, player.cookie, gameId, revision),
      `/games/${gameId}`,
    );
  }
}

// Rank, player and Elo: the columns that ratings decide.
function ratings(html: string): string[][] {
  return tableRows(html, "standings").map((row) => row.slice(0, 3));
}

// The audit page's "what" column, newest first.
function auditWhat(html: string): string[] {
  return [...html.matchAll(/<tr><td>.*?<\/td><td>.*?<\/td><td>(.*?)<\/td><\/tr>/g)].map(
    (match) => match[1] ?? "",
  );
}

// The value the season form's name box holds.
function nameValue(html: string): string | undefined {
  const tag = /<input name="name"[^>]*>/.exec(html)?.[0] ?? "";
  return / value="([^"]*)"/.exec(tag)?.[1];
}

async function seasonRows(league: TestLeague) {
  return league.query<{ id: number; name: string }>("SELECT id, name FROM seasons ORDER BY id");
}

it("new season resets elo to 1000", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Season 1: Ada & Bo beat Cy & Di.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmBy(league, 1, [Bo, Cy, Di]);
  league.clock.now = T0 + DAY;
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
  // The new season is the one shown, and nothing has counted in it yet.
  expect(await page(league, "/standings", Bo.cookie)).toContain(NO_GAMES);

  // Season 2: Cy & Di beat Ada & Bo, rated from 1000 again. Carried over, Cy and Di would
  // have gained 17 from 984, as underdogs.
  await expectRedirect(await submit(league, admin.cookie, A_LOSES), "/");
  await confirmBy(league, 2, [Bo, Cy, Di]);
  expect(ratings(await page(league, "/standings", Bo.cookie))).toEqual([
    ["1", playerLink(3, "Cy", 2), "1016"],
    ["1", playerLink(4, "Di", 2), "1016"],
    ["3", playerLink(1, "Ada", 2), "984"],
    ["3", playerLink(2, "Bo", 2), "984"],
  ]);
  // So does each player's Elo history in it.
  expect(tableRows(await page(league, "/players/1", Bo.cookie), "elo-history")).toEqual([
    ['<a href="/games/2">2026-12-18 20:00 UTC</a>', "L", "−16", "984"],
  ]);
  // Season 1 is as it was.
  expect(ratings(await page(league, "/standings?season=1", Bo.cookie))).toEqual([
    ["1", playerLink(1, "Ada"), "1016"],
    ["1", playerLink(2, "Bo"), "1016"],
    ["3", playerLink(3, "Cy"), "984"],
    ["3", playerLink(4, "Di"), "984"],
  ]);
  expect(tableRows(await page(league, "/players/1?season=1", Bo.cookie), "elo-history")).toEqual([
    ['<a href="/games/1">2026-12-17 20:00 UTC</a>', "W", "+16", "1016"],
  ]);
});

it("game submitted in season 1 and confirmed in season 2 counts in season 1", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmBy(league, 1, [Bo, Cy]);
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await startSeason(league, admin.cookie, "Season 2"), "/admin");
  // The fourth confirmation lands in season 2.
  league.clock.now = T0 + 2 * MINUTE;
  await confirmBy(league, 1, [Di]);

  expect(await league.query("SELECT status, season_id FROM games")).toEqual([
    { status: "confirmed", season_id: 1 },
  ]);
  expect(await page(league, "/standings", Bo.cookie)).toContain(NO_GAMES);
  expect(ratings(await page(league, "/standings?season=1", Bo.cookie))).toEqual([
    ["1", playerLink(1, "Ada"), "1016"],
    ["1", playerLink(2, "Bo"), "1016"],
    ["3", playerLink(3, "Cy"), "984"],
    ["3", playerLink(4, "Di"), "984"],
  ]);
});

// §3.3: season_id is fixed when a game is submitted. An edit takes the current rules, but
// keeps the game's season.
it("an edit after a new season keeps the game's season", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await startSeason(league, admin.cookie, "Season 2"), "/admin");
  const eightSix = {
    a1Points: "4",
    a2Points: "4",
    scoreA: "8",
    b1Points: "3",
    b2Points: "3",
    scoreB: "6",
  };
  await expectRedirect(await edit(league, admin.cookie, 1, 1, eightSix), "/games/1");
  await confirmBy(league, 1, [Bo, Cy, Di], 2);

  expect(await league.query("SELECT status, revision, season_id FROM games")).toEqual([
    { status: "confirmed", revision: 2, season_id: 1 },
  ]);
  expect(await page(league, "/standings", Bo.cookie)).toContain(NO_GAMES);
  expect(tableRows(await page(league, "/standings?season=1", Bo.cookie), "standings")).toHaveLength(
    4,
  );
});

it("all time spans seasons", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Game 1 in season 1: Ada & Bo win. Game 2 in season 2: Cy & Di win.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmBy(league, 1, [Bo, Cy, Di]);
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await startSeason(league, admin.cookie, "Season 2"), "/admin");
  await expectRedirect(await submit(league, admin.cookie, A_LOSES), "/");
  await confirmBy(league, 2, [Bo, Cy, Di]);

  // Both games, rated one after the other: Ada & Bo go to 1016, then lose as favourites.
  const html = await page(league, "/standings?season=all", Bo.cookie);
  expect(tableRows(html, "standings")).toEqual([
    ["1", playerLink(3, "Cy", "all"), "1001", "2", "1", "1", "50%", "12", "12", "0", "3.5", "0"],
    ["1", playerLink(4, "Di", "all"), "1001", "2", "1", "1", "50%", "12", "12", "0", "2.5", "0"],
    ["3", playerLink(1, "Ada", "all"), "999", "2", "1", "1", "50%", "12", "12", "0", "3.5", "0"],
    ["3", playerLink(2, "Bo", "all"), "999", "2", "1", "1", "50%", "12", "12", "0", "2.5", "0"],
  ]);
  expect(tableRows(await page(league, "/players/1?season=all", Bo.cookie), "elo-history")).toEqual([
    ['<a href="/games/2">2026-12-17 20:01 UTC</a>', "L", "−17", "999"],
    ['<a href="/games/1">2026-12-17 20:00 UTC</a>', "W", "+16", "1016"],
  ]);
});

it("members cannot start seasons", async () => {
  const { league, players } = await leagueWithPlayers(["Bo"]);
  const response = await startSeason(league, players.Bo.cookie, "Bo's season");
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("admins only");

  // The service checks too, not only the route guard.
  const actor = await sessionActor(league, 2);
  const result = await runInDurableObject(league.stub, (instance: League, state) =>
    startSeasonService(leagueContext(instance, state), actor, "Bo's season"),
  );
  expect(result).toEqual(ADMINS_ONLY);

  expect(await seasonRows(league)).toEqual([{ id: 1, name: "Season 1" }]);
  expect(await league.query("SELECT action FROM audit_log WHERE action = 'season.start'")).toEqual(
    [],
  );
});

it("starting a season inserts a row and an audit entry", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  league.clock.now = T0 + 5 * MINUTE;
  // Trimmed, with inner spaces collapsed, as a display name is.
  await expectRedirect(await startSeason(league, admin.cookie, "  Spring   2027 "), "/admin");

  expect(await league.query("SELECT * FROM seasons ORDER BY id")).toEqual([
    { id: 1, name: "Season 1", started_at: T0, started_by: 1 },
    { id: 2, name: "Spring 2027", started_at: T0 + 5 * MINUTE, started_by: 1 },
  ]);
  expect(
    await league.query(
      "SELECT at, actor_id, action, target, detail FROM audit_log WHERE action = 'season.start'",
    ),
  ).toEqual([
    { at: T0 + 5 * MINUTE, actor_id: 1, action: "season.start", target: "season:2", detail: "{}" },
  ]);

  // The admin page lists the seasons, newest first, and the audit log names the new one.
  const adminPage = await page(league, "/admin", admin.cookie);
  expect(tableRows(adminPage, "seasons")).toEqual([
    ["Spring 2027", "2026-12-17 20:05 UTC"],
    ["Season 1", "2026-12-17 20:00 UTC"],
  ]);
  expect(auditWhat(await page(league, "/admin/audit", admin.cookie))[0]).toBe(
    "started the season Spring 2027",
  );
});

// 1–40 characters (code points), and none that shows nothing or reorders the text around
// it: names show in the picker, where nothing isolates them.
it("a season name that isn't allowed is refused", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  for (const name of [
    "",
    "   ",
    "x".repeat(41),
    "Spring\u0007",
    // A tab or newline inside a name is refused, not spaced, as in a display name.
    "Spring\t2027",
    "Spring\u202E",
    "Spr\u200Bing",
    "\u2800",
    // Emoji variation selectors alone show nothing: their key is empty, as a display name's.
    "\uFE0F",
    "\uFE0E\uFE0F",
  ]) {
    const response = await startSeason(league, admin.cookie, name);
    expect(response.status, JSON.stringify(name)).toBe(400);
    const html = await response.text();
    expect(html, JSON.stringify(name)).toContain(`<p role="alert">${NAME_ERROR}</p>`);
  }
  // The form keeps what was typed.
  const long = await startSeason(league, admin.cookie, "x".repeat(41));
  expect(nameValue(await long.text())).toBe("x".repeat(41));
  // A form without the field at all.
  const missing = await league.fetch("/admin/seasons", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: admin.cookie },
    body: "",
  });
  expect(missing.status).toBe(400);
  await missing.arrayBuffer();
  expect(await seasonRows(league)).toEqual([{ id: 1, name: "Season 1" }]);

  // 40 is allowed, counted in code points, not UTF-16 units.
  await expectRedirect(await startSeason(league, admin.cookie, "🍺".repeat(40)), "/admin");
  expect((await seasonRows(league)).map(({ name }) => name)).toEqual(["Season 1", "🍺".repeat(40)]);
});

// Every season in the picker needs its own name, and a form posted twice mustn't start two
// seasons, the first left empty.
it("a season name already in use is refused", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
  for (const name of ["Spring", "SPRING", "Season 1", " season  1 ", "Ｓｐｒｉｎｇ"]) {
    const response = await startSeason(league, admin.cookie, name);
    expect(response.status, name).toBe(409);
    const html = await response.text();
    expect(html, name).toContain(`<p role="alert">${NAME_TAKEN}</p>`);
    expect(nameValue(html), name).toBe(name);
  }
  expect(await seasonRows(league)).toEqual([
    { id: 1, name: "Season 1" },
    { id: 2, name: "Spring" },
  ]);
  expect(await league.query("SELECT target FROM audit_log WHERE action = 'season.start'")).toEqual([
    { target: "season:2" },
  ]);
});

// The picker's own option for every season together; a season called that would show a
// season's table as "Showing All time."
it("a season can't be called All time", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  for (const name of ["All time", "all  TIME", "ＡＬＬ ＴＩＭＥ"]) {
    const response = await startSeason(league, admin.cookie, name);
    expect(response.status, name).toBe(400);
    expect(await response.text(), name).toContain(`<p role="alert">${ALL_TIME_NAME}</p>`);
  }
  expect(await seasonRows(league)).toEqual([{ id: 1, name: "Season 1" }]);
});

// Every season adds a row to every pass and an option to every picker, for good, so
// starting one is bounded per UTC day, league-wide, like every write a caller can repeat
// (found by S11's security review).
it("a second season in one UTC day is refused", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
  league.clock.now = T0 + 60 * MINUTE;
  const response = await startSeason(league, admin.cookie, "Summer");
  expect(response.status).toBe(429);
  const html = await response.text();
  expect(html).toContain(`<p role="alert">${ONE_A_DAY}</p>`);
  expect(nameValue(html)).toBe("Summer");
  expect(await seasonRows(league)).toEqual([
    { id: 1, name: "Season 1" },
    { id: 2, name: "Spring" },
  ]);
  expect(await league.query("SELECT target FROM audit_log WHERE action = 'season.start'")).toEqual([
    { target: "season:2" },
  ]);
});

it("a refused season start doesn't count toward the day's", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  const refused = async (cookie: string, name: string, status: number) => {
    const response = await startSeason(league, cookie, name);
    expect(response.status, name).toBe(status);
    await response.arrayBuffer();
  };
  await refused(admin.cookie, "", 400);
  await refused(admin.cookie, "All time", 400);
  await refused(admin.cookie, "Season 1", 409);
  await refused(players.Bo.cookie, "Bo's season", 403);
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
});

it("the next season can start at midnight UTC", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
  league.clock.now = MIDNIGHT - 1;
  const early = await startSeason(league, admin.cookie, "Summer");
  expect(early.status).toBe(429);
  await early.arrayBuffer();
  league.clock.now = MIDNIGHT;
  await expectRedirect(await startSeason(league, admin.cookie, "Summer"), "/admin");
});

// As the daily game cap (§3.5): a day counted before the clock went back is still today's.
it("turning the clock back doesn't restart the day's season count", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  league.clock.now = MIDNIGHT;
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
  league.clock.now = MIDNIGHT - MINUTE;
  const response = await startSeason(league, admin.cookie, "Summer");
  expect(response.status).toBe(429);
  await response.arrayBuffer();
  expect((await seasonRows(league)).map(({ name }) => name)).toEqual(["Season 1", "Spring"]);
});

it("the season picker lists every season, the current one by default", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  await expectRedirect(await startSeason(league, admin.cookie, "Spring"), "/admin");
  league.clock.now = T0 + DAY;
  await expectRedirect(await startSeason(league, admin.cookie, "Summer"), "/admin");
  const options = (selected: string) =>
    [
      { value: "3", label: "Summer" },
      { value: "2", label: "Spring" },
      { value: "1", label: "Season 1" },
      { value: "all", label: "All time" },
    ].map((option) => ({ ...option, selected: option.value === selected }));

  const current = await page(league, "/standings", players.Bo.cookie);
  expect(current).toContain('<form method="get" action="/standings">');
  expect(selectOptions(current, "season")).toEqual(options("3"));
  expect(current).toContain("<p>Showing Summer. Only games all four players confirmed count.</p>");
  for (const season of ["1", "2", "3", "all"]) {
    const html = await page(league, `/standings?season=${season}`, players.Bo.cookie);
    expect(selectOptions(html, "season"), season).toEqual(options(season));
  }
  expect(await page(league, "/standings?season=all", players.Bo.cookie)).toContain(
    "<p>Showing All time. Only games all four players confirmed count.</p>",
  );

  // The same on a player's page, which it submits to.
  const bo = await page(league, "/players/2", players.Bo.cookie);
  expect(bo).toContain('<form method="get" action="/players/2">');
  expect(selectOptions(bo, "season")).toEqual(options("3"));
  expect(
    selectOptions(await page(league, "/players/2?season=2", players.Bo.cookie), "season"),
  ).toEqual(options("2"));
});

it("player names link to their page in the season shown", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Ada & Bo beat Cy & Di three times, so both pairs are listed.
  for (const id of [1, 2, 3]) {
    await expectRedirect(await submit(league, admin.cookie), "/");
    await confirmBy(league, id, [Bo, Cy, Di]);
  }
  for (const season of [1, "all"] as const) {
    const query = `?season=${season}`;
    const standings = await page(league, `/standings${query}`, Bo.cookie);
    expect(tableRows(standings, "standings").map((row) => row[1])).toEqual([
      playerLink(1, "Ada", season),
      playerLink(2, "Bo", season),
      playerLink(3, "Cy", season),
      playerLink(4, "Di", season),
    ]);
    expect(tableRows(standings, "pairs").map((row) => row[0])).toEqual([
      `${playerLink(1, "Ada", season)} &amp; ${playerLink(2, "Bo", season)}`,
      `${playerLink(3, "Cy", season)} &amp; ${playerLink(4, "Di", season)}`,
    ]);
    const ada = await page(league, `/players/1${query}`, Bo.cookie);
    expect(tableRows(ada, "partners")).toEqual([[playerLink(2, "Bo", season), "3", "3", "0"]]);
    expect(tableRows(ada, "opponents")).toEqual([
      [playerLink(3, "Cy", season), "3", "0"],
      [playerLink(4, "Di", season), "3", "0"],
    ]);
  }
  // The default period links to itself by id, so a link keeps its season once a new one
  // starts.
  const current = await page(league, "/standings", Bo.cookie);
  expect(tableRows(current, "standings")[0]?.[1]).toBe(playerLink(1, "Ada", 1));
});

// Refused before the kept pass is read: there is no index on games.season_id, and an
// unknown id must neither cost a pass nor write a row.
it("an unknown or malformed season is 404", async () => {
  const { league, players } = await leagueWithPlayers(["Bo"]);
  for (const path of [
    "/standings?season=2",
    "/standings?season=0",
    "/standings?season=01",
    "/standings?season=-1",
    "/standings?season=1.0",
    "/standings?season=x",
    "/standings?season=ALL",
    "/standings?season=",
    "/players/1?season=2",
    "/players/1?season=x",
    "/players/1?season=",
  ]) {
    const response = await get(league, path, players.Bo.cookie);
    expect(response.status, path).toBe(404);
    expect(await response.text(), path).toBe(NO_SEASON);
  }
  expect(await league.query("SELECT period FROM stats_cache")).toEqual([]);
  expect(await league.query("SELECT player_id FROM history_cache")).toEqual([]);
});
