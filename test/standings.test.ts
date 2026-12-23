// SPEC.md §3.7 "Standings and stats": /standings ranks every player with a confirmed game
// by Elo, computed from scratch over the confirmed games in (played_at, id) order whenever
// they change. Everyone starts at 1000, K = 32, a team is rated as the mean of its two players,
// and both players gain or lose the same amount. Only confirmed games count.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { EXPORTS_PER_DAY } from "../src/export/export";
import { ROUTES } from "../src/http/routes";
import type { League } from "../src/league";
import { applyGame, type EloGame, eloChange } from "../src/stats/elo";
import { TALLY_VERSION } from "../src/stats/standings";
import {
  confirm,
  expectRedirect,
  get,
  playerLink,
  reject,
  seedConfirmedGames,
  submit,
  tableHeadings,
  tableRows,
  voidGame,
  withdraw,
} from "./helpers/games";
import {
  adminLeague,
  DAY,
  leagueWithPlayers,
  MINUTE,
  removePlayer,
  startSeason,
  T0,
  type TestLeague,
} from "./helpers/league";

// The standings table's body, cell by cell. Cells hold plain text (src/views/standings.tsx),
// and the player's name its link (S11), so other markup turning up in one fails the
// comparison rather than being stripped away.
function standingsRows(html: string): string[][] {
  return tableRows(html, "standings");
}

// The table's column headings: each one's text, or its abbreviation's.
function standingsHeadings(html: string): string[] {
  return tableHeadings(html, "standings");
}

async function standingsPage(league: TestLeague, cookie: string): Promise<string> {
  const response = await get(league, "/standings", cookie);
  expect(response.status).toBe(200);
  return response.text();
}

// Rank, player and Elo: the columns that ratings decide.
function ratings(rows: string[][]): string[][] {
  return rows.map((row) => row.slice(0, 3));
}

// Ada is player 1; Bo, Cy and Di are 2, 3 and 4 (leagueWithPlayers), each name linked to
// their page in Season 1, the current season.
const ADA = playerLink(1, "Ada");
const BO = playerLink(2, "Bo");
const CY = playerLink(3, "Cy");
const DI = playerLink(4, "Di");

// What the default 7–5 game, A(Ada 4, Bo 3) B(Cy 3, Di 2) with no sinks, gives on its own.
const ONE_SEVEN_FIVE = [
  ["1", ADA, "1016", "1", "1", "0", "100%", "7", "5", "+2", "4.0", "0"],
  ["1", BO, "1016", "1", "1", "0", "100%", "7", "5", "+2", "3.0", "0"],
  ["3", CY, "984", "1", "0", "1", "0%", "5", "7", "−2", "3.0", "0"],
  ["3", DI, "984", "1", "0", "1", "0%", "5", "7", "−2", "2.0", "0"],
];

it("elo is zero-sum", () => {
  // Six players, so the teams meet at different ratings after the first game.
  const games: EloGame[] = [
    { teamA: [1, 2], teamB: [3, 4], winner: "A" },
    { teamA: [1, 3], teamB: [5, 6], winner: "B" },
    { teamA: [2, 5], teamB: [1, 4], winner: "A" },
    { teamA: [6, 4], teamB: [2, 3], winner: "B" },
    { teamA: [1, 6], teamB: [2, 5], winner: "A" },
    { teamA: [3, 5], teamB: [4, 6], winner: "B" },
  ];
  const ratings = new Map<number, number>();
  const deltas: number[] = [];
  for (const game of games) {
    const players = [...game.teamA, ...game.teamB];
    const before = players.map((id) => ratings.get(id) ?? 1000);
    const delta = applyGame(ratings, game);
    deltas.push(delta);
    const changes = players.map(
      (id, index) => (ratings.get(id) ?? Number.NaN) - (before[index] ?? 0),
    );
    // Both of team A gain Δ, and both of team B lose it.
    expect(changes[0]).toBeCloseTo(delta, 9);
    expect(changes[1]).toBeCloseTo(delta, 9);
    expect(changes[2]).toBeCloseTo(-delta, 9);
    expect(changes[3]).toBeCloseTo(-delta, 9);
    expect(changes.reduce((sum, change) => sum + change, 0)).toBeCloseTo(0, 9);
  }
  // Not only even games: some moved by something other than 16.
  expect(deltas.filter((delta) => Math.abs(delta) !== 16)).not.toEqual([]);
  expect([...ratings.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  expect([...ratings.values()].reduce((sum, rating) => sum + rating, 0)).toBeCloseTo(6000, 9);
});

it("equal teams move by exactly 16", async () => {
  expect(eloChange(1000, 1000, "A")).toBe(16);
  expect(eloChange(1000, 1000, "B")).toBe(-16);
  // Equal means from unequal players: each player still moves by exactly 16.
  const ratings = new Map([
    [1, 1040],
    [2, 960],
    [3, 1000],
    [4, 1000],
  ]);
  expect(applyGame(ratings, { teamA: [1, 2], teamB: [3, 4], winner: "B" })).toBe(-16);
  expect([...ratings]).toEqual([
    [1, 1024],
    [2, 944],
    [3, 1016],
    [4, 1016],
  ]);

  // The same through the page: one confirmed 7–5, with sinks as a tally.
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie, { a1Sinks: "1", b1Sinks: "2" }), "/");
  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 1, 1), "/games/1");
  }
  const html = await standingsPage(league, players.Di.cookie);
  expect(standingsHeadings(html)).toEqual([
    "#",
    "Player",
    "Elo",
    "GP",
    "W",
    "L",
    "Win %",
    "PF",
    "PA",
    "+/-",
    "Pts/game",
    "Sinks",
  ]);
  // Level players share a rank, and are listed by name.
  expect(standingsRows(html)).toEqual([
    ["1", ADA, "1016", "1", "1", "0", "100%", "7", "5", "+2", "4.0", "1"],
    ["1", BO, "1016", "1", "1", "0", "100%", "7", "5", "+2", "3.0", "0"],
    ["3", CY, "984", "1", "0", "1", "0%", "5", "7", "−2", "3.0", "2"],
    ["3", DI, "984", "1", "0", "1", "0%", "5", "7", "−2", "2.0", "0"],
  ]);
  // Linked from the nav bar on every member page.
  const home = await (await get(league, "/", players.Bo.cookie)).text();
  expect(home).toContain('<a href="/standings">Standings</a>');
});

it("confirmation order does not change ratings", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  // Game 1: Ada & Bo win 7–5. Game 2, a minute later: Cy & Di win 7–5.
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + MINUTE;
  const reversed = {
    a1Points: "3",
    a2Points: "2",
    scoreA: "5",
    b1Points: "4",
    b2Points: "3",
    scoreB: "7",
  };
  await expectRedirect(await submit(league, admin.cookie, reversed), "/");

  // Game 2 is confirmed first.
  league.clock.now = T0 + 2 * MINUTE;
  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 2, 1), "/games/2");
  }
  league.clock.now = T0 + 3 * MINUTE;
  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 1, 1), "/games/1");
  }
  expect(await league.query("SELECT id, played_at, confirmed_at FROM games ORDER BY id")).toEqual([
    { id: 1, played_at: T0, confirmed_at: T0 + 3 * MINUTE },
    { id: 2, played_at: T0 + MINUTE, confirmed_at: T0 + 2 * MINUTE },
  ]);

  // Rated in the order played: Ada & Bo go 1016, then lose as favourites.
  expect(ratings(standingsRows(await standingsPage(league, admin.cookie)))).toEqual([
    ["1", CY, "1001"],
    ["1", DI, "1001"],
    ["3", ADA, "999"],
    ["3", BO, "999"],
  ]);
  // The order matters for these two games: in confirmation order, Ada would be on 1001.
  const confirmationOrder = new Map<number, number>();
  applyGame(confirmationOrder, { teamA: [1, 2], teamB: [3, 4], winner: "B" });
  applyGame(confirmationOrder, { teamA: [1, 2], teamB: [3, 4], winner: "A" });
  expect(Math.round(confirmationOrder.get(1) ?? 0)).toBe(1001);
});

it("only confirmed games count", async () => {
  // Fay plays in every game that doesn't count, so she is never listed.
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Fay"]);
  const withFay = { b2: "5" };
  const empty = await standingsPage(league, admin.cookie);
  expect(empty).toContain("No confirmed games yet.");
  expect(empty).not.toContain("<table");

  // Game 1 expires: nobody confirms it within 7 days.
  await expectRedirect(await submit(league, admin.cookie, withFay), "/");
  league.clock.now = T0 + DAY;
  // Game 2 is confirmed by all four.
  await expectRedirect(await submit(league, admin.cookie), "/");
  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 2, 1), "/games/2");
  }
  // Game 3 has three confirmations of four.
  await expectRedirect(await submit(league, admin.cookie, withFay), "/");
  for (const name of ["Bo", "Cy"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 3, 1), "/games/3");
  }
  // Game 4 is disputed.
  await expectRedirect(await submit(league, admin.cookie, withFay), "/");
  await expectRedirect(await reject(league, players.Fay.cookie, 4, 1), "/games/4");
  // Game 5 is withdrawn.
  await expectRedirect(await submit(league, admin.cookie, withFay), "/");
  await expectRedirect(await withdraw(league, admin.cookie, 5), "/games/5");
  // Game 6 is confirmed, then voided through the admin's form (S12).
  await expectRedirect(await submit(league, admin.cookie, withFay), "/");
  for (const name of ["Bo", "Cy", "Fay"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 6, 1), "/games/6");
  }
  await expectRedirect(await voidGame(league, admin.cookie, 6, "twice"), "/games/6");

  league.clock.now = T0 + 7 * DAY;
  const html = await standingsPage(league, players.Fay.cookie);
  expect(standingsRows(html)).toEqual(ONE_SEVEN_FIVE);
  expect(await league.query("SELECT id, status FROM games ORDER BY id")).toEqual([
    { id: 1, status: "expired" },
    { id: 2, status: "confirmed" },
    { id: 3, status: "pending" },
    { id: 4, status: "disputed" },
    { id: 5, status: "withdrawn" },
    { id: 6, status: "voided" },
  ]);
});

// How long /standings may take over 5,000 confirmed games, measured from the test around
// the request (workerd's clock moves only at I/O, so not from inside the DO). It took about
// 60 ms when S9 was built (2026-12-21), and four times as many games took four times as
// long; the budget leaves room for a slower machine, not for a slower algorithm. The DO
// has computed nothing yet, so this is the full pass, not the cache.
const BUDGET_MS = 500;
// The most a kept Elo history entry may take, in bytes (S10).
const HISTORY_ENTRY_BYTES = 100;
const GAMES = 5000;
const PLAYERS = 20;

it("5,000 games render within budget", async () => {
  const { league, admin } = await adminLeague();
  await runInDurableObject(league.stub, (_instance, state) => {
    const { sql } = state.storage;
    state.storage.transactionSync(() => {
      for (let id = 2; id <= PLAYERS; id++) {
        sql.exec(
          `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
           VALUES (?, ?, ?, randomblob(16), ?)`,
          id,
          `P${id}`,
          `p${id}`,
          T0,
        );
      }
      seedConfirmedGames(sql, GAMES, PLAYERS);
    });
  });

  const start = performance.now();
  const response = await get(league, "/standings", admin.cookie);
  const html = await response.text();
  const elapsed = performance.now() - start;

  expect(response.status).toBe(200);
  const rows = standingsRows(html);
  expect(rows).toHaveLength(PLAYERS);
  // Every game is counted once for each of its four players.
  expect(rows.reduce((sum, row) => sum + Number(row[3]), 0)).toBe(4 * GAMES);
  expect(elapsed).toBeLessThan(BUDGET_MS);

  // A player's page, from the kept pass: their row, and their Elo after each of the
  // thousand or so games they played (S10).
  const pageStart = performance.now();
  const page = await get(league, "/players/1", admin.cookie);
  const pageHtml = await page.text();
  const pageElapsed = performance.now() - pageStart;
  expect(page.status).toBe(200);
  const played = Number(tableRows(pageHtml, "player-stats")[0]?.[3]);
  expect(played).toBeGreaterThan(GAMES / PLAYERS);
  expect(tableRows(pageHtml, "elo-history")).toHaveLength(played);
  expect(pageElapsed).toBeLessThan(BUDGET_MS);

  // Each player's kept history is one row, and Cloudflare caps a row at 2 MB (local
  // workerd doesn't, so nothing else here would notice one over it). An entry took 80 bytes
  // when S10 was built: about 26,000 games in a row, or 13,000 now that seasons (S11) keep
  // two entries a game, one for all time and one for its season. A row over the cap rolls
  // back the whole pass (SPEC.md S10's notes).
  const [largest] = await league.query<{ bytes: number; entries: number }>(
    `SELECT length(history) AS bytes,
       (SELECT SUM(json_array_length(value)) FROM json_each(history, '$.periods')) AS entries
     FROM history_cache ORDER BY bytes DESC LIMIT 1`,
  );
  expect(largest?.entries).toBeGreaterThan((2 * GAMES) / PLAYERS);
  expect((largest?.bytes ?? Number.POSITIVE_INFINITY) / (largest?.entries ?? 1)).toBeLessThan(
    HISTORY_ENTRY_BYTES,
  );
});

// The SqlStorage the DO's requests run against, counting the rows each statement reads
// and writes (cursor.rowsRead, cursor.rowsWritten): what Cloudflare meters, and what the
// free plan caps per day.
function countingSql(sql: SqlStorage): {
  sql: SqlStorage;
  rowsRead: () => number;
  rowsWritten: () => number;
} {
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const counting = new Proxy(sql, {
    get(target, property) {
      if (property === "exec") {
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    sql: counting,
    rowsRead: () => cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0),
    rowsWritten: () => cursors.reduce((sum, { rowsWritten }) => sum + rowsWritten, 0),
  };
}

// The games a standings page counts: its GP column adds up to four per game.
function pageGames(rows: readonly string[][]): number {
  return rows.reduce((sum, row) => sum + Number(row[3]), 0) / 4;
}

// What a repeat view of /standings may read, whatever the history: the session, the open
// games, the kept pass and the players. It read 14 to 19 rows when S9 was built
// (2026-12-21), where a pass over 1,000 games reads over 4,000.
const KEPT_ROWS = 50;
// What a repeat view of any other page may read, whatever the history. The most is
// /players/:id, whose last 20 games read each game, its submitter and its four players:
// 374 rows when S10 was built (2026-12-21), and the home page 184.
const PAGE_ROWS = 500;
// What a pass may write, and what clearing it may: the kept pass, a row per period (all
// time, and each season from S11), and one Elo history per player (S10), however many
// games. A history kept a row per game would write about four per game. A pass wrote 6
// rows here when S10 was built (5, and the session's last use).
function rebuildRows(players: number, periods: number): number {
  return 2 * (players + periods);
}
// What a confirmation writes besides the clear, which counts as written (a trigger's
// DELETE adds its rows to the statement's rowsWritten): the confirmation, the game, their
// indexes. The fourth confirmation wrote 12 rows here, 5 of them the clear.
const CONFIRM_ROWS = 10;

it("standings are recomputed only when the confirmed games change", async () => {
  // Without the cache every view reads the whole history: about ten rows per game.
  const HISTORY = 1000;
  const PLAYERS = 4;
  // Season 1 and all time, until the end, where a season starts.
  const PERIODS = 2;
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await runInDurableObject(league.stub, (_instance, state) =>
    state.storage.transactionSync(() => seedConfirmedGames(state.storage.sql, HISTORY, PLAYERS)),
  );
  // A request, counting the rows the whole of it reads and writes: League reads
  // ctx.storage.sql on every request (src/league.ts), so it gets the counting one.
  const counted = async (request: () => Promise<Response>) => {
    let counting: ReturnType<typeof countingSql> | undefined;
    let original: PropertyDescriptor | undefined;
    await runInDurableObject(league.stub, (_instance, state) => {
      original = Object.getOwnPropertyDescriptor(state.storage, "sql");
      counting = countingSql(state.storage.sql);
      Object.defineProperty(state.storage, "sql", { value: counting.sql, configurable: true });
    });
    try {
      const response = await request();
      const html = await response.text();
      return {
        status: response.status,
        html,
        rowsRead: counting?.rowsRead() ?? 0,
        rowsWritten: counting?.rowsWritten() ?? 0,
      };
    } finally {
      await runInDurableObject(league.stub, (_instance, state) => {
        if (original) Object.defineProperty(state.storage, "sql", original);
        else Reflect.deleteProperty(state.storage, "sql");
      });
    }
  };
  // A member's page.
  const view = async (path = "/standings", cookie = players.Bo.cookie) => {
    const result = await counted(() => get(league, path, cookie));
    expect(result.status, path).toBe(200);
    return result;
  };
  // The page from scratch: as if nothing had been kept.
  const fromScratch = async (path = "/standings") => {
    await league.query("DELETE FROM stats_cache");
    await league.query("DELETE FROM history_cache");
    return (await view(path)).html;
  };
  // Ada's page, the tables that come from the pass: she plays in every seeded game.
  const adaTables = (html: string) =>
    ["player-stats", "elo-history", "partners", "opponents"].map((id) => tableRows(html, id));
  // The page passes over the whole history, about ten rows per game, and writes the pass:
  // the kept pass, and a history per player.
  const expectPassed = async (games: number) => {
    const { rowsRead, rowsWritten, html } = await view();
    expect(rowsRead).toBeGreaterThan(4 * HISTORY);
    expect(rowsWritten).toBeGreaterThan(PLAYERS);
    expect(rowsWritten).toBeLessThanOrEqual(rebuildRows(PLAYERS, PERIODS));
    expect(pageGames(standingsRows(html))).toBe(games);
    expect(await league.query("SELECT COUNT(*) AS rows FROM history_cache")).toEqual([
      { rows: PLAYERS },
    ]);
  };
  // The pages read the kept pass, the session, the open games and the players, and show
  // what a pass from scratch shows. Some rows, or the page didn't run on the counting sql.
  // Ada's page reads her kept history too, and her last 20 games.
  const expectKept = async (games: number) => {
    const standings = await view();
    expect(standings.rowsRead).toBeGreaterThan(0);
    expect(standings.rowsRead).toBeLessThan(KEPT_ROWS);
    expect(pageGames(standingsRows(standings.html))).toBe(games);
    const ada = await view("/players/1");
    expect(ada.rowsRead).toBeGreaterThan(0);
    expect(ada.rowsRead).toBeLessThan(PAGE_ROWS);
    expect(Number(adaTables(ada.html)[0]?.[0]?.[3])).toBe(games);
    expect(standingsRows(standings.html)).toEqual(standingsRows(await fromScratch()));
    expect(adaTables(ada.html)).toEqual(adaTables(await fromScratch("/players/1")));
  };

  await expectPassed(HISTORY);
  await expectKept(HISTORY);

  // One pass keeps every period (S11): switching between them, on either page, reads no
  // history and writes nothing. Every seeded game is in Season 1, which Ada plays in.
  for (const path of [
    "/standings?season=all",
    "/standings?season=1",
    "/players/1?season=all",
    "/standings",
    "/players/1?season=1",
    "/standings?season=all",
  ]) {
    const { rowsRead, rowsWritten, html } = await view(path);
    const standings = path.startsWith("/standings");
    expect(rowsRead, path).toBeGreaterThan(0);
    expect(rowsRead, path).toBeLessThan(standings ? KEPT_ROWS : PAGE_ROWS);
    expect(rowsWritten, path).toBe(0);
    const games = standings
      ? pageGames(standingsRows(html))
      : Number(tableRows(html, "player-stats")[0]?.[3]);
    expect(games, path).toBe(HISTORY);
  }
  // An unknown season is refused before the kept pass is read: no pass, nothing written.
  const unknown = await counted(() => get(league, "/standings?season=9", players.Bo.cookie));
  expect(unknown.status).toBe(404);
  expect(unknown.rowsRead).toBeLessThan(KEPT_ROWS);
  expect(unknown.rowsWritten).toBe(0);

  // Every page a member or an admin can view, viewed again, reads a bounded number of rows:
  // none reads the history on its own. Walked as Ada, the admin, who plays in every game.
  // The export (S14) is the history, so each one reads every row, and the league may make
  // only EXPORTS_PER_DAY a UTC day ("exports are capped per UTC day, league-wide" in
  // test/export.test.ts). Those are made first. What a script can repeat is the refusal
  // after them, so that is walked: it must refuse before reading the history.
  for (let index = 0; index < EXPORTS_PER_DAY; index++) {
    const { status, rowsRead } = await counted(() => get(league, "/admin/export", admin.cookie));
    expect(status).toBe(200);
    expect(rowsRead).toBeGreaterThan(4 * HISTORY);
  }
  for (const route of ROUTES) {
    if (route.method !== "GET" || route.access === "public") continue;
    const path = route.path.replaceAll(/:[A-Za-z]+/g, "1");
    await counted(() => get(league, path, admin.cookie));
    const { status, rowsRead } = await counted(() => get(league, path, admin.cookie));
    if (path === "/admin/export") expect(status).toBe(429);
    expect(rowsRead, path).toBeLessThan(PAGE_ROWS);
  }

  // Open games don't count, so recording, confirming short of four, disputing,
  // withdrawing and expiry keep it. A member can't make every view read the history.
  await expectRedirect(await submit(league, admin.cookie), "/");
  const [open] = await league.query<{ id: number }>("SELECT MAX(id) AS id FROM games");
  const next = open?.id ?? 0;
  await expectRedirect(await confirm(league, players.Bo.cookie, next, 1), `/games/${next}`);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await reject(league, players.Di.cookie, next + 1, 1), `/games/${next + 1}`);
  await expectRedirect(await withdraw(league, admin.cookie, next), `/games/${next}`);
  league.clock.now = T0 + 7 * DAY;
  await expectKept(HISTORY);
  expect(await league.query("SELECT status FROM games WHERE id >= ? ORDER BY id", next)).toEqual([
    { status: "withdrawn" },
    { status: "expired" },
  ]);

  // A fourth confirmation counts: the next page shows it, and is kept in turn. Clearing the
  // kept pass writes what the pass wrote, beside the confirmation itself.
  await expectRedirect(await submit(league, admin.cookie), "/");
  for (const name of ["Bo", "Cy"] as const) {
    await expectRedirect(
      await confirm(league, players[name].cookie, next + 2, 1),
      `/games/${next + 2}`,
    );
  }
  const fourth = await counted(() => confirm(league, players.Di.cookie, next + 2, 1));
  expect(fourth.status).toBe(303);
  expect(await league.query("SELECT COUNT(*) AS rows FROM history_cache")).toEqual([{ rows: 0 }]);
  expect(fourth.rowsWritten).toBeLessThanOrEqual(rebuildRows(PLAYERS, PERIODS) + CONFIRM_ROWS);
  await expectPassed(HISTORY + 1);
  await expectKept(HISTORY + 1);

  // So does a void, through the admin's form (S12). It writes no more than a confirmation:
  // the game, its index, the audit row, and the clear.
  const voided = await counted(() => voidGame(league, admin.cookie, next + 2, "twice"));
  expect(voided.status).toBe(303);
  expect(await league.query("SELECT COUNT(*) AS rows FROM history_cache")).toEqual([{ rows: 0 }]);
  expect(voided.rowsWritten).toBeLessThanOrEqual(rebuildRows(PLAYERS, PERIODS) + CONFIRM_ROWS);
  await expectPassed(HISTORY);
  await expectKept(HISTORY);

  // And a confirmed game written straight in, as an import (S15) writes them.
  await runInDurableObject(league.stub, (_instance, state) =>
    seedConfirmedGames(state.storage.sql, 1, PLAYERS),
  );
  await expectPassed(HISTORY + 1);
  await expectKept(HISTORY + 1);

  // It is kept in the database, not the DO's memory: a DO that was evicted (idle) or
  // restarted doesn't read the history again. Eviction waits for every response body, and
  // setup's and the enrollments' haven't been read.
  for (const { response } of [admin, ...Object.values(players)]) {
    if (!response.bodyUsed) await response.arrayBuffer();
  }
  await evictDurableObject(league.stub);
  await runInDurableObject(league.stub, (instance: League) => {
    instance.now = () => league.clock.now;
  });
  await expectKept(HISTORY + 1);

  // A new season clears the kept pass in the transaction that starts it (S11), at what a
  // confirmation costs...
  const started = await counted(() => startSeason(league, admin.cookie, "Season 2"));
  expect(started.status).toBe(303);
  expect(started.rowsWritten).toBeLessThanOrEqual(rebuildRows(PLAYERS, PERIODS) + CONFIRM_ROWS);
  expect(await league.query("SELECT COUNT(*) AS rows FROM stats_cache")).toEqual([{ rows: 0 }]);
  expect(await league.query("SELECT COUNT(*) AS rows FROM history_cache")).toEqual([{ rows: 0 }]);
  // ...so the next view passes once, and writes a row for the new season, empty as it is.
  const first = await view();
  expect(first.html).toContain("<p>No confirmed games yet.</p>");
  expect(first.rowsRead).toBeGreaterThan(4 * HISTORY);
  expect(first.rowsWritten).toBeLessThanOrEqual(rebuildRows(PLAYERS, PERIODS + 1));
  expect(await league.query("SELECT period FROM stats_cache ORDER BY period")).toEqual([
    { period: "1" },
    { period: "2" },
    { period: "all" },
  ]);
  // Then the empty season is kept like any other: no view of it passes over the games again.
  for (const path of ["/standings", "/players/1", "/standings?season=1", "/standings?season=all"]) {
    const { rowsRead, rowsWritten } = await view(path);
    expect(rowsRead, path).toBeLessThan(path.startsWith("/standings") ? KEPT_ROWS : PAGE_ROWS);
    expect(rowsWritten, path).toBe(0);
  }
});

// A kept pass, as stats_cache holds it: by default, Season 1's, which the pages show while
// it is the current season (S11).
function keepPass(league: TestLeague, tally: string, period = "1") {
  return league.query(
    `INSERT INTO stats_cache (period, tally) VALUES (?, ?)
     ON CONFLICT DO UPDATE SET tally = excluded.tally`,
    period,
    tally,
  );
}

// A kept Elo history (S10), as history_cache holds it.
function keepHistory(league: TestLeague, playerId: number, history: string) {
  return league.query(
    `INSERT INTO history_cache (player_id, history) VALUES (?, ?)
     ON CONFLICT DO UPDATE SET history = excluded.history`,
    playerId,
    history,
  );
}

// A kept pass's entry saying Ada has played three, in a league with no confirmed games.
const ADA_KEPT = {
  playerId: 1,
  rating: 1234,
  played: 3,
  won: 3,
  lost: 0,
  pointsFor: 21,
  pointsAgainst: 9,
  points: 12,
  sinks: 1,
};

// The same for Bo and Cy (players 2 and 3): Bo partnered Ada three times, against Cy.
const BO_KEPT = { ...ADA_KEPT, playerId: 2, points: 9, sinks: 0 };
const CY_KEPT = {
  ...ADA_KEPT,
  playerId: 3,
  rating: 900,
  won: 0,
  lost: 3,
  pointsFor: 9,
  pointsAgainst: 21,
  points: 5,
  sinks: 0,
};
const PAIR_KEPT = {
  playerIds: [1, 2],
  played: 3,
  won: 3,
  lost: 0,
  pointsFor: 21,
  pointsAgainst: 9,
};
const OPPONENTS_KEPT = { playerIds: [1, 3], won: [3, 0] };

// Ada's three games in Season 1, as her history_cache row keeps them: three wins, the
// last to 1234.
const ADA_HISTORY = [
  { gameId: 1, playedAt: T0 - 3 * MINUTE, won: true, rating: 1016 },
  { gameId: 2, playedAt: T0 - 2 * MINUTE, won: true, rating: 1100 },
  { gameId: 3, playedAt: T0 - MINUTE, won: true, rating: 1234 },
];

// The players a kept pass names, beside Ada.
async function addBoAndCy(league: TestLeague) {
  await league.query(
    `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
     VALUES (2, 'Bo', 'bo', randomblob(16), 0), (3, 'Cy', 'cy', randomblob(16), 0)`,
  );
}

it("the page shows the kept pass", async () => {
  const { league, admin } = await adminLeague();
  await addBoAndCy(league);
  const tally = JSON.stringify({
    version: TALLY_VERSION,
    players: [ADA_KEPT, BO_KEPT, CY_KEPT],
    pairs: [PAIR_KEPT],
    opponents: [OPPONENTS_KEPT],
  });
  await keepPass(league, tally);
  const html = await standingsPage(league, admin.cookie);
  expect(standingsRows(html)).toEqual([
    ["1", ADA, "1234", "3", "3", "0", "100%", "21", "9", "+12", "4.0", "1"],
    ["1", BO, "1234", "3", "3", "0", "100%", "21", "9", "+12", "3.0", "0"],
    ["3", CY, "900", "3", "0", "3", "0%", "9", "21", "−12", "1.7", "0"],
  ]);
  expect(tableRows(html, "pairs")).toEqual([[`${ADA} &amp; ${BO}`, "3", "3", "0", "100%", "+12"]]);
  expect(await league.query("SELECT tally FROM stats_cache")).toEqual([{ tally }]);
});

// S10: there are no games, so the page can only have read these from the kept pass and
// Ada's kept history.
it("the player page shows the kept history", async () => {
  const { league, admin } = await adminLeague();
  await addBoAndCy(league);
  const tally = JSON.stringify({
    version: TALLY_VERSION,
    players: [ADA_KEPT, BO_KEPT, CY_KEPT],
    pairs: [PAIR_KEPT],
    opponents: [OPPONENTS_KEPT],
  });
  const history = JSON.stringify({ version: TALLY_VERSION, periods: { 1: ADA_HISTORY } });
  await keepPass(league, tally);
  await keepHistory(league, 1, history);
  const response = await get(league, "/players/1", admin.cookie);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(tableRows(html, "player-stats")).toEqual([
    ["1", ADA, "1234", "3", "3", "0", "100%", "21", "9", "+12", "4.0", "1"],
  ]);
  expect(tableRows(html, "elo-history")).toEqual([
    ['<a href="/games/3">2026-12-17 19:59 UTC</a>', "W", "+134", "1234"],
    ['<a href="/games/2">2026-12-17 19:58 UTC</a>', "W", "+84", "1100"],
    ['<a href="/games/1">2026-12-17 19:57 UTC</a>', "W", "+16", "1016"],
  ]);
  expect(tableRows(html, "partners")).toEqual([[BO, "3", "3", "0"]]);
  expect(tableRows(html, "opponents")).toEqual([[CY, "3", "0"]]);
  expect(await league.query("SELECT tally FROM stats_cache")).toEqual([{ tally }]);
  expect(await league.query("SELECT player_id, history FROM history_cache")).toEqual([
    { player_id: 1, history },
  ]);
});

// What a pass over a league with no confirmed games keeps: an empty pass for each period,
// Season 1 and all time (S11), and no histories.
async function expectEmptyPassKept(league: TestLeague) {
  const tally = JSON.stringify({ version: TALLY_VERSION, players: [], pairs: [], opponents: [] });
  expect(await league.query("SELECT period, tally FROM stats_cache ORDER BY period")).toEqual([
    { period: "1", tally },
    { period: "all", tally },
  ]);
  expect(await league.query("SELECT player_id FROM history_cache")).toEqual([]);
}

// What the page shows and keeps when it passes over a league with no confirmed games.
async function expectPassedAgain(league: TestLeague, cookie: string) {
  expect(await standingsPage(league, cookie)).toContain("No confirmed games yet.");
  await expectEmptyPassKept(league);
}

// Older code after an upgrade, newer code after a rollback: either computed it differently.
it("the page passes again over a pass other code kept", async () => {
  const { league, admin } = await adminLeague();
  for (const version of [TALLY_VERSION - 1, TALLY_VERSION + 1]) {
    await keepPass(
      league,
      JSON.stringify({ version, players: [ADA_KEPT], pairs: [], opponents: [] }),
    );
    await keepHistory(league, 1, JSON.stringify({ version, periods: { 1: ADA_HISTORY } }));
    await expectPassedAgain(league, admin.cookie);
  }
});

// Nothing writes these, but a kept pass is data: one that isn't what tally() wrote is
// passed over and replaced, not shown as NaN, Infinity% or a 500.
it("a malformed kept pass is passed over again", async () => {
  const { league, admin } = await adminLeague();
  const version = TALLY_VERSION;
  const pass = (...players: unknown[]) =>
    JSON.stringify({ version, players, pairs: [], opponents: [] });
  // Valid apart from its pairs, or its opponents (S10).
  const withPairs = (...pairs: unknown[]) =>
    JSON.stringify({ version, players: [ADA_KEPT], pairs, opponents: [] });
  const withOpponents = (...opponents: unknown[]) =>
    JSON.stringify({ version, players: [ADA_KEPT], pairs: [], opponents });
  const without = (value: Record<string, unknown>, field: string) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));
  // Not malformed: what each case below breaks one way.
  for (const tally of [pass(ADA_KEPT), withPairs(PAIR_KEPT), withOpponents(OPPONENTS_KEPT)]) {
    await keepPass(league, tally);
    expect(standingsRows(await standingsPage(league, admin.cookie))[0]?.[2]).toBe("1234");
  }
  const counts = ["played", "won", "lost", "pointsFor", "pointsAgainst", "points", "sinks"];
  const pairCounts = ["played", "won", "lost", "pointsFor", "pointsAgainst"];
  // A pair of ids, as pairs and opponents key them: two whole numbers, ascending.
  const badIds = [null, 1, [], [1], [1, 2, 3], [2, 1], [1, 1], [1, 2.5], ["1", 2]];
  for (const tally of [
    "null",
    "[]",
    JSON.stringify({ version }),
    pass(null),
    pass({ playerId: 1 }),
    // Each field missing in turn.
    ...Object.keys(ADA_KEPT).map((field) => pass(without(ADA_KEPT, field))),
    pass({ ...ADA_KEPT, rating: "1234" }),
    // JSON has no Infinity, but parses a number too large for a double as one.
    pass(ADA_KEPT).replace('"rating":1234', '"rating":1e999'),
    pass({ ...ADA_KEPT, playerId: 1.5 }),
    // Counts are whole and not negative, a player in the pass has played, and every game
    // played was won or lost.
    ...counts.flatMap((field) => [
      pass({ ...ADA_KEPT, [field]: -1 }),
      pass({ ...ADA_KEPT, [field]: 1.5 }),
    ]),
    pass({ ...ADA_KEPT, played: 0, won: 0, lost: 0 }),
    pass({ ...ADA_KEPT, won: 2 }),
    // json_valid stops at a NUL; JSON.parse doesn't.
    `${pass(ADA_KEPT)}\u0000x`,
    // S10: no pairs or opponents at all, or not a list.
    JSON.stringify({ version, players: [ADA_KEPT], opponents: [] }),
    JSON.stringify({ version, players: [ADA_KEPT], pairs: [] }),
    JSON.stringify({ version, players: [ADA_KEPT], pairs: {}, opponents: [] }),
    JSON.stringify({ version, players: [ADA_KEPT], pairs: [], opponents: {} }),
    // A pair: each field missing, ids that aren't a pair, counts as for a player.
    withPairs(null),
    ...Object.keys(PAIR_KEPT).map((field) => withPairs(without(PAIR_KEPT, field))),
    ...badIds.map((playerIds) => withPairs({ ...PAIR_KEPT, playerIds })),
    ...pairCounts.flatMap((field) => [
      withPairs({ ...PAIR_KEPT, [field]: -1 }),
      withPairs({ ...PAIR_KEPT, [field]: 1.5 }),
    ]),
    withPairs({ ...PAIR_KEPT, played: 0, won: 0, lost: 0 }),
    withPairs({ ...PAIR_KEPT, won: 2 }),
    // Opponents: each field missing, ids that aren't a pair, two whole wins, at least one.
    withOpponents(null),
    ...Object.keys(OPPONENTS_KEPT).map((field) => withOpponents(without(OPPONENTS_KEPT, field))),
    ...badIds.map((playerIds) => withOpponents({ ...OPPONENTS_KEPT, playerIds })),
    ...[null, 3, [3], [3, 0, 0], [-1, 3], [1.5, 0], ["3", 0], [0, 0]].map((won) =>
      withOpponents({ ...OPPONENTS_KEPT, won }),
    ),
  ]) {
    await keepPass(league, tally);
    await expectPassedAgain(league, admin.cookie);
  }
});

// S10: a player's kept history is data too. One that isn't what the pass wrote for the
// player the kept pass describes is passed over again, not shown as NaN or a 500: the
// whole pass, since only a pass writes a history.
it("a malformed kept history is passed over again", async () => {
  const { league, admin } = await adminLeague();
  const version = TALLY_VERSION;
  const tally = JSON.stringify({ version, players: [ADA_KEPT], pairs: [], opponents: [] });
  const history = (games: unknown) => JSON.stringify({ version, periods: { 1: games } });
  const [first, second, last] = ADA_HISTORY;
  const without = (field: string) =>
    Object.fromEntries(Object.entries(last ?? {}).filter(([key]) => key !== field));
  // Each case below breaks one way what this is.
  const valid = history(ADA_HISTORY);
  await keepPass(league, tally);
  await keepHistory(league, 1, valid);
  expect(
    tableRows(await (await get(league, "/players/1", admin.cookie)).text(), "elo-history"),
  ).toHaveLength(3);
  for (const text of [
    // No row at all, for a player the kept pass says has played.
    null,
    "null",
    "[]",
    JSON.stringify({ version }),
    JSON.stringify({ version: version - 1, periods: { 1: ADA_HISTORY } }),
    JSON.stringify({ version: version + 1, periods: { 1: ADA_HISTORY } }),
    // S11: S10's shape, periods that aren't an object of lists, or none for this period.
    JSON.stringify({ version, games: ADA_HISTORY }),
    JSON.stringify({ version, periods: null }),
    JSON.stringify({ version, periods: ADA_HISTORY }),
    JSON.stringify({ version, periods: [null, ADA_HISTORY] }),
    JSON.stringify({ version, periods: { all: ADA_HISTORY } }),
    history({}),
    history([first, second, null]),
    // Each field of an entry missing, or not what the pass writes.
    ...Object.keys(last ?? {}).map((field) => history([first, second, without(field)])),
    history([first, second, { ...last, gameId: 1.5 }]),
    history([first, second, { ...last, gameId: "3" }]),
    history([first, second, { ...last, playedAt: 0.5 }]),
    history([first, second, { ...last, playedAt: "x" }]),
    history([first, second, { ...last, won: 1 }]),
    history([first, second, { ...last, rating: "1234" }]),
    valid.replace('"rating":1234', '"rating":1e999'),
    // Not this player's pass: a game short, a win short, or another last rating.
    history([first, last]),
    history([{ ...first, won: false }, second, last]),
    history([first, second, { ...last, rating: 1233 }]),
    `${valid}\u0000x`,
  ]) {
    await keepPass(league, tally);
    await league.query("DELETE FROM history_cache");
    if (text !== null) await keepHistory(league, 1, text);
    const response = await get(league, "/players/1", admin.cookie);
    expect(response.status, String(text)).toBe(200);
    expect(await response.text(), String(text)).toContain("<p>No confirmed games yet.</p>");
    await expectEmptyPassKept(league);
  }
});

// players.id has no bound, and an import (S15) keeps the ids it is given, so a pass over a
// player with id 0 or below is what the pass writes, and is reused like any other.
it("a kept pass is reused whatever ids the players have", async () => {
  const { league, admin } = await adminLeague();
  await runInDurableObject(league.stub, (_instance, state) => {
    const { sql } = state.storage;
    for (const [id, name] of [
      [0, "Zero"],
      [-3, "Minus"],
      [7, "Seven"],
    ] as const) {
      sql.exec(
        `INSERT INTO players (id, display_name, display_name_key, webauthn_user_id, created_at)
         VALUES (?, ?, ?, randomblob(16), 0)`,
        id,
        name,
        name.toLowerCase(),
      );
    }
    const { season, rules } = sql
      .exec<{ season: number; rules: number }>(
        "SELECT (SELECT MAX(id) FROM seasons) AS season, (SELECT MAX(id) FROM rules) AS rules",
      )
      .one();
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO games (status, revision, submitted_by, season_id, rules_id, played_at,
           updated_at, expires_at, score_a, score_b, winner, confirmed_at)
         VALUES ('confirmed', 1, 1, ?, ?, ?, ?, ?, 7, 5, 'A', ?) RETURNING id`,
        season,
        rules,
        T0 - MINUTE,
        T0 - MINUTE,
        T0 + 7 * DAY,
        T0 - MINUTE,
      )
      .one();
    for (const [player, team] of [
      [0, "A"],
      [-3, "A"],
      [1, "B"],
      [7, "B"],
    ] as const) {
      sql.exec(
        "INSERT INTO game_players (game_id, player_id, team, points, sinks) VALUES (?, ?, ?, 0, 0)",
        id,
        player,
        team,
      );
    }
  });
  const first = standingsRows(await standingsPage(league, admin.cookie));
  expect(first.map(([rank, name, elo]) => `${rank} ${name} ${elo}`)).toEqual([
    `1 ${playerLink(-3, "Minus")} 1016`,
    `1 ${playerLink(0, "Zero")} 1016`,
    `3 ${ADA} 984`,
    `3 ${playerLink(7, "Seven")} 984`,
  ]);
  // Marked, so a view that passed over the games again would have written it away.
  await league.query("UPDATE stats_cache SET tally = json_set(tally, '$.marker', 1)");
  expect(standingsRows(await standingsPage(league, admin.cookie))).toEqual(first);
  expect(
    await league.query("SELECT json_extract(tally, '$.marker') AS marker FROM stats_cache"),
  ).toEqual([{ marker: 1 }, { marker: 1 }]);
});

// S10: games.played_at has no bound, so an imported game (S15) can carry a time JS reads
// imprecisely. The history the pass writes from it is reused like any other: a stricter
// check would pass over the games on every view of the player's page (found by S10's
// security review, 2026-12-21).
it("a kept history is reused whatever times the games have", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  // 2^53: the first whole number JS can't tell from the next one.
  await runInDurableObject(league.stub, (_instance, state) =>
    seedConfirmedGames(state.storage.sql, 1, 4, { playedAt: () => 2 ** 53 }),
  );
  await standingsPage(league, admin.cookie);
  const marked = () =>
    league.query("SELECT json_extract(history, '$.marker') AS marker FROM history_cache");
  // Marked, so a view that passed over the games again would have written it away.
  await league.query("UPDATE history_cache SET history = json_set(history, '$.marker', 1)");
  // The page itself can't show a time past the year 275760 (formatTime's Date); S15 must
  // refuse one. What matters here is what the view reads, not what it renders.
  await (await get(league, "/players/1", admin.cookie)).arrayBuffer();
  expect(await marked()).toEqual([{ marker: 1 }, { marker: 1 }, { marker: 1 }, { marker: 1 }]);
});

// The pass's exact output for a fixed history, as stats_cache keeps it. Nothing clears a kept
// pass when the code changes, so a change to what the pass computes must bump TALLY_VERSION
// (src/stats/standings.ts): if this fails, bump it, then update the version and the numbers.
it("the kept pass is pinned to TALLY_VERSION", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  // Played in neither id nor confirmation order, and games 1 and 6 at the same time. Id
  // order, games 6 before 1, confirmation order and the reverse each move a rating by
  // about 3 (worked out apart from src/). SQLite returns the tie in id order even without
  // the tiebreak, so no test here catches games.id dropped from the ORDER BY.
  const PLAYED = [0, 3, 1, 4, 2, 0];
  // S11: Season 1 holds the first three games played (1, 6 and 3), Season 2 the last three
  // (5, 2 and 4). Each season is rated from 1000; the all-time row is S10's, over all six.
  const SEASON = [1, 2, 1, 2, 2, 1];
  await league.query(
    "INSERT INTO seasons (name, started_at, started_by) VALUES ('Season 2', ?, 1)",
    T0 - 8 * MINUTE,
  );
  await runInDurableObject(league.stub, (_instance, state) =>
    seedConfirmedGames(state.storage.sql, 6, 4, {
      playedAt: (index) => T0 - (10 - (PLAYED[index] ?? 0)) * MINUTE,
      confirmedAt: (index) => T0 - (index + 1) * MINUTE,
      season: (index) => SEASON[index] ?? 1,
    }),
  );
  await standingsPage(league, admin.cookie);
  const kept = await league.query<{ period: string; tally: string }>(
    "SELECT period, tally FROM stats_cache ORDER BY period",
  );
  // A player's entry: their unrounded rating, then their counts.
  const player = (
    playerId: number,
    rating: number,
    [played, won, lost, pointsFor, pointsAgainst, points, sinks]: number[],
  ) => ({ playerId, rating, played, won, lost, pointsFor, pointsAgainst, points, sinks });
  const pair = (
    playerIds: [number, number],
    [played, won, lost, pointsFor, pointsAgainst]: number[],
  ) => ({ playerIds, played, won, lost, pointsFor, pointsAgainst });
  // Exact numbers: toEqual compares them with ===, and JSON keeps a number exactly. The
  // pairs, opponents and histories were worked out apart from src/ too (S10, 2026-12-21),
  // and so were the seasons (S11, 2026-12-22).
  expect(kept.map(({ period, tally }) => [period, JSON.parse(tally)])).toEqual([
    [
      "1",
      {
        version: 3,
        players: [
          player(1, 985.4695015289755, [3, 1, 2, 17, 19, 9, 1]),
          player(2, 1017.4695015289755, [3, 2, 1, 19, 17, 8, 0]),
          player(3, 1014.5304984710245, [3, 2, 1, 19, 17, 10, 1]),
          player(4, 982.5304984710245, [3, 1, 2, 17, 19, 9, 1]),
        ],
        pairs: [
          pair([1, 2], [2, 1, 1, 12, 12]),
          pair([1, 4], [1, 0, 1, 5, 7]),
          pair([2, 3], [1, 1, 0, 7, 5]),
          pair([3, 4], [2, 1, 1, 12, 12]),
        ],
        opponents: [
          { playerIds: [1, 2], won: [0, 1] },
          { playerIds: [1, 3], won: [1, 2] },
          { playerIds: [1, 4], won: [1, 1] },
          { playerIds: [2, 3], won: [1, 1] },
          { playerIds: [2, 4], won: [2, 1] },
          { playerIds: [3, 4], won: [1, 0] },
        ],
      },
    ],
    [
      "2",
      {
        version: 3,
        players: [
          player(1, 982.5304984710245, [3, 1, 2, 17, 19, 9, 2]),
          player(2, 1017.4695015289755, [3, 2, 1, 19, 17, 10, 1]),
          player(3, 1014.5304984710245, [3, 2, 1, 19, 17, 8, 0]),
          player(4, 985.4695015289755, [3, 1, 2, 17, 19, 9, 0]),
        ],
        pairs: [
          pair([1, 3], [2, 1, 1, 12, 12]),
          pair([1, 4], [1, 0, 1, 5, 7]),
          pair([2, 3], [1, 1, 0, 7, 5]),
          pair([2, 4], [2, 1, 1, 12, 12]),
        ],
        opponents: [
          { playerIds: [1, 2], won: [1, 2] },
          { playerIds: [1, 3], won: [0, 1] },
          { playerIds: [1, 4], won: [1, 1] },
          { playerIds: [2, 3], won: [1, 1] },
          { playerIds: [2, 4], won: [1, 0] },
          { playerIds: [3, 4], won: [2, 1] },
        ],
      },
    ],
    [
      "all",
      {
        version: 3,
        players: [
          player(1, 969.4695015289755, [6, 2, 4, 34, 38, 18, 3]),
          player(2, 1033.4695015289753, [6, 4, 2, 38, 34, 18, 1]),
          player(3, 1027.5914954130737, [6, 4, 2, 38, 34, 18, 1]),
          player(4, 969.4695015289755, [6, 2, 4, 34, 38, 18, 1]),
        ],
        // Every pair of teammates, kept however few games they share.
        pairs: [
          pair([1, 2], [2, 1, 1, 12, 12]),
          pair([1, 3], [2, 1, 1, 12, 12]),
          pair([1, 4], [2, 0, 2, 10, 14]),
          pair([2, 3], [2, 2, 0, 14, 10]),
          pair([2, 4], [2, 1, 1, 12, 12]),
          pair([3, 4], [2, 1, 1, 12, 12]),
        ],
        // Each pair of opponents, with how often each of the two won.
        opponents: [
          { playerIds: [1, 2], won: [1, 3] },
          { playerIds: [1, 3], won: [1, 3] },
          { playerIds: [1, 4], won: [2, 2] },
          { playerIds: [2, 3], won: [2, 2] },
          { playerIds: [2, 4], won: [3, 1] },
          { playerIds: [3, 4], won: [3, 1] },
        ],
      },
    ],
  ]);
  // Each player's Elo after each game, in the order played, for each period: all time is
  // games 1 and 6, then 3, 5, 2, 4; Season 1 the first three of those, Season 2 the rest.
  const entry = (gameId: number, minutesBefore: number, won: boolean, rating: number) => ({
    gameId,
    playedAt: T0 - minutesBefore * MINUTE,
    won,
    rating,
  });
  const histories = await league.query<{ player_id: number; history: string }>(
    "SELECT player_id, history FROM history_cache ORDER BY player_id",
  );
  expect(histories.map(({ player_id, history }) => [player_id, JSON.parse(history)])).toEqual([
    [
      1,
      {
        version: 3,
        periods: {
          all: [
            entry(1, 10, false, 984),
            entry(6, 10, true, 1001.4695015289755),
            entry(3, 9, false, 985.4695015289755),
            entry(5, 8, true, 1001.4695015289755),
            entry(2, 7, false, 984),
            entry(4, 6, false, 969.4695015289755),
          ],
          1: [
            entry(1, 10, false, 984),
            entry(6, 10, true, 1001.4695015289755),
            entry(3, 9, false, 985.4695015289755),
          ],
          2: [
            entry(5, 8, true, 1016),
            entry(2, 7, false, 998.5304984710245),
            entry(4, 6, false, 982.5304984710245),
          ],
        },
      },
    ],
    [
      2,
      {
        version: 3,
        periods: {
          all: [
            entry(1, 10, false, 984),
            entry(6, 10, true, 1001.4695015289755),
            entry(3, 9, true, 1017.4695015289755),
            entry(5, 8, false, 1001.4695015289755),
            entry(2, 7, true, 1018.9390030579509),
            entry(4, 6, true, 1033.4695015289753),
          ],
          1: [
            entry(1, 10, false, 984),
            entry(6, 10, true, 1001.4695015289755),
            entry(3, 9, true, 1017.4695015289755),
          ],
          2: [
            entry(5, 8, false, 984),
            entry(2, 7, true, 1001.4695015289755),
            entry(4, 6, true, 1017.4695015289755),
          ],
        },
      },
    ],
    [
      3,
      {
        version: 3,
        periods: {
          all: [
            entry(1, 10, true, 1016),
            entry(6, 10, false, 998.5304984710245),
            entry(3, 9, true, 1014.5304984710245),
            entry(5, 8, true, 1030.5304984710247),
            entry(2, 7, false, 1013.0609969420492),
            entry(4, 6, true, 1027.5914954130737),
          ],
          1: [
            entry(1, 10, true, 1016),
            entry(6, 10, false, 998.5304984710245),
            entry(3, 9, true, 1014.5304984710245),
          ],
          2: [
            entry(5, 8, true, 1016),
            entry(2, 7, false, 998.5304984710245),
            entry(4, 6, true, 1014.5304984710245),
          ],
        },
      },
    ],
    [
      4,
      {
        version: 3,
        periods: {
          all: [
            entry(1, 10, true, 1016),
            entry(6, 10, false, 998.5304984710245),
            entry(3, 9, false, 982.5304984710245),
            entry(5, 8, false, 966.5304984710245),
            entry(2, 7, true, 984),
            entry(4, 6, false, 969.4695015289755),
          ],
          1: [
            entry(1, 10, true, 1016),
            entry(6, 10, false, 998.5304984710245),
            entry(3, 9, false, 982.5304984710245),
          ],
          2: [
            entry(5, 8, false, 984),
            entry(2, 7, true, 1001.4695015289755),
            entry(4, 6, false, 985.4695015289755),
          ],
        },
      },
    ],
  ]);
});

it("removed and anonymized players are labelled", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 1, 1), "/games/1");
  }
  // Eve takes Bo's place for a second 7–5.
  await expectRedirect(await submit(league, admin.cookie, { a2: "5" }), "/");
  for (const name of ["Eve", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 2, 1), "/games/2");
  }
  const before = standingsRows(await standingsPage(league, players.Cy.cookie));
  const eve = playerLink(5, "Eve");
  expect(ratings(before)).toEqual([
    ["1", ADA, "1031"],
    ["2", BO, "1016"],
    ["3", eve, "1015"],
    ["4", CY, "969"],
    ["4", DI, "969"],
  ]);

  // Bo is removed and keeps their name; Eve is removed and anonymized.
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");
  await expectRedirect(await removePlayer(league, admin.cookie, 5, { anonymize: true }), "/admin");

  const after = standingsRows(await standingsPage(league, players.Cy.cookie));
  const labels: Record<string, string> = {
    [BO]: playerLink(2, "Bo (removed)"),
    [eve]: playerLink(5, "Former player 5"),
  };
  // The same rows, the history intact; only the two names change.
  expect(after).toEqual(
    before.map(([rank, name, ...stats]) => [
      rank ?? "",
      labels[name ?? ""] ?? name ?? "",
      ...stats,
    ]),
  );
});
