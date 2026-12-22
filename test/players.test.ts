// SPEC.md §3.7 "Pairs table" and "Player page": /standings lists every pair of teammates
// with 3 or more confirmed games together, and /players/:id shows a player's standings row,
// their Elo after each game, their partners and opponents, and their last 20 games of any
// status. Only confirmed games count toward any of it but the last 20 games.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import {
  confirm,
  expectRedirect,
  get,
  playerLink,
  reject,
  section,
  seedConfirmedGames,
  submit,
  tableHeadings,
  tableRows,
  withdraw,
} from "./helpers/games";
import {
  type AcceptedInvite,
  DAY,
  leagueWithPlayers,
  MINUTE,
  removePlayer,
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

async function page(league: TestLeague, path: string, cookie: string): Promise<string> {
  const response = await get(league, path, cookie);
  expect(response.status, path).toBe(200);
  return response.text();
}

// Each of `players` confirms revision 1 of the game.
async function confirmBy(
  league: TestLeague,
  gameId: number,
  players: readonly AcceptedInvite[],
): Promise<void> {
  for (const player of players) {
    await expectRedirect(await confirm(league, player.cookie, gameId, 1), `/games/${gameId}`);
  }
}

const NO_PAIRS = "<p>No pair has played 3 games together yet.</p>";

// Each name links to the player's page in Season 1, the season shown (S11).
const ADA = playerLink(1, "Ada");
const BO = playerLink(2, "Bo");
const CY = playerLink(3, "Cy");
const DI = playerLink(4, "Di");
const EVE = playerLink(5, "Eve");

it("pairs appear only at 3 games", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Games 1 and 2: Ada & Bo beat Cy & Di. Game 3: Ada & Cy beat Bo & Di.
  for (const id of [1, 2]) {
    await expectRedirect(await submit(league, admin.cookie), "/");
    await confirmBy(league, id, [Bo, Cy, Di]);
  }
  await expectRedirect(await submit(league, admin.cookie, { a2: "3", b1: "2" }), "/");
  await confirmBy(league, 3, [Cy, Bo, Di]);
  let html = await page(league, "/standings", Di.cookie);
  expect(html).toContain(NO_PAIRS);
  expect(html).not.toContain('<table id="pairs">');

  // Game 4, Cy & Di beat Ada & Bo: a third game together for both pairs, but it counts only
  // once the fourth player confirms it.
  await expectRedirect(await submit(league, admin.cookie, A_LOSES), "/");
  await confirmBy(league, 4, [Bo, Cy]);
  expect(await page(league, "/standings", Di.cookie)).toContain(NO_PAIRS);
  await confirmBy(league, 4, [Di]);

  html = await page(league, "/standings", Di.cookie);
  expect(html).not.toContain(NO_PAIRS);
  expect(tableHeadings(html, "pairs")).toEqual(["Pair", "GP", "W", "L", "Win %", "+/-"]);
  // Ada & Cy and Bo & Di have one game each, so they aren't listed.
  expect(tableRows(html, "pairs")).toEqual([
    [`${ADA} &amp; ${BO}`, "3", "2", "1", "67%", "+2"],
    [`${CY} &amp; ${DI}`, "3", "1", "2", "33%", "−2"],
  ]);
});

it("pair order is irrelevant", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Ada & Bo win three times: entered Ada first, then Bo first, then as team B.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(
    await submit(league, admin.cookie, { a1: "2", a1Points: "3", a2: "1", a2Points: "4" }),
    "/",
  );
  await expectRedirect(
    await submit(league, admin.cookie, { ...A_LOSES, a1: "3", a2: "4", b1: "2", b2: "1" }),
    "/",
  );
  for (const id of [1, 2, 3]) {
    await confirmBy(league, id, [Bo, Cy, Di]);
  }

  const html = await page(league, "/standings", Cy.cookie);
  expect(tableRows(html, "pairs")).toEqual([
    [`${ADA} &amp; ${BO}`, "3", "3", "0", "100%", "+6"],
    [`${CY} &amp; ${DI}`, "3", "0", "3", "0%", "−6"],
  ]);
  // One pair each, kept by id in either order.
  expect(
    await league.query(
      "SELECT value FROM stats_cache, json_each(tally, '$.pairs') WHERE period = 'all'",
    ),
  ).toEqual([
    {
      value: JSON.stringify({
        playerIds: [1, 2],
        played: 3,
        won: 3,
        lost: 0,
        pointsFor: 21,
        pointsAgainst: 15,
      }),
    },
    {
      value: JSON.stringify({
        playerIds: [3, 4],
        played: 3,
        won: 0,
        lost: 3,
        pointsFor: 15,
        pointsAgainst: 21,
      }),
    },
  ]);
  // Each sees the other as one partner.
  expect(tableRows(await page(league, "/players/2", Cy.cookie), "partners")).toEqual([
    [ADA, "3", "3", "0"],
  ]);
});

it("partner and opponent tables match the fixture", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Cy, Di, Eve } = players;
  // 1: Ada & Bo beat Cy & Di.  2: Ada & Cy beat Bo & Eve.
  // 3: Cy & Eve beat Ada & Di. 4: Di & Eve beat Ada & Bo.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmBy(league, 1, [Bo, Cy, Di]);
  await expectRedirect(await submit(league, admin.cookie, { a2: "3", b1: "2", b2: "5" }), "/");
  await confirmBy(league, 2, [Cy, Bo, Eve]);
  await expectRedirect(
    await submit(league, admin.cookie, { ...A_LOSES, a2: "4", b1: "3", b2: "5" }),
    "/",
  );
  await confirmBy(league, 3, [Di, Cy, Eve]);
  await expectRedirect(await submit(league, admin.cookie, { ...A_LOSES, b1: "4", b2: "5" }), "/");
  await confirmBy(league, 4, [Bo, Di, Eve]);
  // 5: Ada & Cy against Di & Eve, confirmed by three of four, so it doesn't count.
  await expectRedirect(await submit(league, admin.cookie, { a2: "3", b1: "4", b2: "5" }), "/");
  await confirmBy(league, 5, [Cy, Di]);

  const ada = await page(league, "/players/1", Bo.cookie);
  expect(tableHeadings(ada, "partners")).toEqual(["Partner", "GP", "W", "L"]);
  // Most games together first, then by name.
  expect(tableRows(ada, "partners")).toEqual([
    [BO, "2", "1", "1"],
    [CY, "1", "1", "0"],
    [DI, "1", "0", "1"],
  ]);
  expect(tableHeadings(ada, "opponents")).toEqual(["Opponent", "W", "L"]);
  // Most games against first, then by name.
  expect(tableRows(ada, "opponents")).toEqual([
    [EVE, "1", "2"],
    [CY, "1", "1"],
    [DI, "1", "1"],
    [BO, "1", "0"],
  ]);

  const eve = await page(league, "/players/5", Bo.cookie);
  expect(tableRows(eve, "partners")).toEqual([
    [BO, "1", "0", "1"],
    [CY, "1", "1", "0"],
    [DI, "1", "1", "0"],
  ]);
  expect(tableRows(eve, "opponents")).toEqual([
    [ADA, "2", "1"],
    [BO, "1", "0"],
    [CY, "0", "1"],
    [DI, "1", "0"],
  ]);
});

it("elo history lists rating after each game", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Game 1: Ada & Bo win. Game 2, a minute later: Cy & Di win. Game 3 stays pending.
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await submit(league, admin.cookie, A_LOSES), "/");
  league.clock.now = T0 + 2 * MINUTE;
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmBy(league, 3, [Bo]);
  // Game 2 is confirmed first: the history follows the order the games were played in.
  await confirmBy(league, 2, [Bo, Cy, Di]);
  await confirmBy(league, 1, [Bo, Cy, Di]);

  const ada = await page(league, "/players/1", Di.cookie);
  expect(ada).toContain("<h1>Ada</h1>");
  expect(tableHeadings(ada, "elo-history")).toEqual(["Game", "Result", "Change", "Elo"]);
  // Newest first. 1016 after a win between equal teams, then the favourites lose 17.47.
  expect(tableRows(ada, "elo-history")).toEqual([
    ['<a href="/games/2">2026-12-17 20:01 UTC</a>', "L", "−17", "999"],
    ['<a href="/games/1">2026-12-17 20:00 UTC</a>', "W", "+16", "1016"],
  ]);
  // The last rating is the one in the standings row, which is the standings page's.
  expect(tableRows(ada, "player-stats")).toEqual([
    ["3", ADA, "999", "2", "1", "1", "50%", "12", "12", "0", "3.5", "0"],
  ]);
  const standings = tableRows(await page(league, "/standings", Di.cookie), "standings");
  expect(standings.find((row) => row[1] === ADA)).toEqual(tableRows(ada, "player-stats")[0]);

  expect(tableRows(await page(league, "/players/3", Di.cookie), "elo-history")).toEqual([
    ['<a href="/games/2">2026-12-17 20:01 UTC</a>', "W", "+17", "1001"],
    ['<a href="/games/1">2026-12-17 20:00 UTC</a>', "L", "−16", "984"],
  ]);
});

it("the player page lists the last 20 games of every status", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Di, Eve } = players;
  // Games 1–18: confirmed among Ada, Bo, Cy and Di, as an import writes them.
  await runInDurableObject(league.stub, (_instance, state) =>
    seedConfirmedGames(state.storage.sql, 18, 4),
  );
  // Game 18 is voided (S12's form; set here, as its tests will).
  await league.query(
    `UPDATE games SET status = 'voided', voided_by = 1, voided_at = ?, void_reason = 'twice'
     WHERE id = 18`,
    T0,
  );
  // Game 19 expires; 20 is withdrawn; 21 is disputed; 22 is pending, with Eve for Di.
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + 7 * DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await withdraw(league, admin.cookie, 20), "/games/20");
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await reject(league, Di.cookie, 21, 1), "/games/21");
  await expectRedirect(await submit(league, admin.cookie, { b2: "5" }), "/");

  // Each game's id and the status its line ends with.
  const listed = (html: string) =>
    [
      ...section(html, "games").matchAll(/<li><a href="\/games\/(\d+)">[^<]* · (\w+)<\/a><\/li>/g),
    ].map(([, id, status]) => `${id} ${status}`);
  const ada = await page(league, "/players/1", Bo.cookie);
  expect(listed(ada)).toEqual([
    "22 pending",
    "21 disputed",
    "20 withdrawn",
    "19 expired",
    "18 voided",
    ...Array.from({ length: 15 }, (_, index) => `${17 - index} confirmed`),
  ]);
  expect(section(ada, "games")).toContain(
    '<li><a href="/games/22">Ada &amp; Bo 7–5 Cy &amp; Eve · submitted by Ada · 2026-12-24 20:00 UTC · pending</a></li>',
  );
  // Only games the player is in: Di wasn't in game 22.
  expect(listed(await page(league, "/players/4", Bo.cookie))).toEqual([
    "21 disputed",
    "20 withdrawn",
    "19 expired",
    "18 voided",
    ...Array.from({ length: 16 }, (_, index) => `${17 - index} confirmed`),
  ]);
  // Eve has played no confirmed game: no stats, only her one game.
  const eve = await page(league, "/players/5", Eve.cookie);
  expect(eve).toContain("<p>No confirmed games yet.</p>");
  expect(eve).not.toContain("<table");
  expect(listed(eve)).toEqual(["22 pending"]);
  // The player list links to each page.
  expect(await page(league, "/players", Eve.cookie)).toContain(
    '<li><a href="/players/5">Eve</a></li>',
  );
});

it("an unknown player is 404", async () => {
  const { league, players } = await leagueWithPlayers(["Bo"]);
  for (const path of ["/players/99", "/players/0", "/players/01", "/players/1x", "/players/-1"]) {
    const response = await get(league, path, players.Bo.cookie);
    expect(response.status, path).toBe(404);
    expect(await response.text(), path).toBe("There is no such player.");
  }
});

it("removed and anonymized players are labelled on player pages", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Cy, Di, Eve } = players;
  await expectRedirect(await submit(league, admin.cookie), "/");
  await confirmBy(league, 1, [Bo, Cy, Di]);
  // Eve takes Bo's place for a second 7–5.
  await expectRedirect(await submit(league, admin.cookie, { a2: "5" }), "/");
  await confirmBy(league, 2, [Eve, Cy, Di]);
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");
  await expectRedirect(await removePlayer(league, admin.cookie, 5, { anonymize: true }), "/admin");

  const ada = await page(league, "/players/1", Cy.cookie);
  const removed = playerLink(2, "Bo (removed)");
  const anonymized = playerLink(5, "Former player 5");
  expect(tableRows(ada, "partners")).toEqual([
    [removed, "1", "1", "0"],
    [anonymized, "1", "1", "0"],
  ]);
  const cy = await page(league, "/players/3", Cy.cookie);
  expect(tableRows(cy, "opponents")).toEqual([
    [ADA, "0", "2"],
    [removed, "0", "1"],
    [anonymized, "0", "1"],
  ]);
  const bo = await page(league, "/players/2", Cy.cookie);
  expect(bo).toContain("<h1>Bo (removed)</h1>");
  expect(tableRows(bo, "player-stats")[0]?.[1]).toBe(removed);
  const eve = await page(league, "/players/5", Cy.cookie);
  expect(eve).toContain("<h1>Former player 5</h1>");
  expect(eve).not.toContain("Eve");
});
