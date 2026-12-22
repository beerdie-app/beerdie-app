// SPEC.md §3.7 "Standings and stats": /standings ranks every player with a confirmed game
// by Elo, computed from scratch over the confirmed games in (played_at, id) order whenever
// they change. Everyone starts at 1000, K = 32, a team is rated as the mean of its two players,
// and both players gain or lose the same amount. Only confirmed games count.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { League } from "../src/league";
import { applyGame, type EloGame, eloChange } from "../src/stats/elo";
import { TALLY_VERSION } from "../src/stats/standings";
import { confirm, expectRedirect, get, reject, submit, withdraw } from "./helpers/games";
import {
  adminLeague,
  DAY,
  leagueWithPlayers,
  MINUTE,
  removePlayer,
  T0,
  type TestLeague,
} from "./helpers/league";

// The standings table's body, cell by cell. Cells hold plain text (src/views/standings.tsx),
// so markup turning up in one fails the comparison rather than being stripped away.
function standingsRows(html: string): string[][] {
  const table = /<table id="standings">(.*?)<\/table>/s.exec(html)?.[1];
  if (table === undefined) throw new Error("no standings table");
  const body = /<tbody>(.*?)<\/tbody>/s.exec(table)?.[1] ?? "";
  return [...body.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, row]) =>
    [...(row ?? "").matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/gs)].map(([, cell]) => cell ?? ""),
  );
}

// The table's column headings: each one's text, or its abbreviation's.
function standingsHeadings(html: string): string[] {
  const head = /<table id="standings">.*?<thead>(.*?)<\/thead>/s.exec(html)?.[1] ?? "";
  return [...head.matchAll(/<th[^>]*>(.*?)<\/th>/gs)].map(
    ([, cell = ""]) => /^<abbr title="[^"]*">([^<]*)<\/abbr>$/.exec(cell)?.[1] ?? cell,
  );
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

// What the default 7–5 game, A(Ada 4, Bo 3) B(Cy 3, Di 2) with no sinks, gives on its own.
const ONE_SEVEN_FIVE = [
  ["1", "Ada", "1016", "1", "1", "0", "100%", "7", "5", "+2", "4.0", "0"],
  ["1", "Bo", "1016", "1", "1", "0", "100%", "7", "5", "+2", "3.0", "0"],
  ["3", "Cy", "984", "1", "0", "1", "0%", "5", "7", "−2", "3.0", "0"],
  ["3", "Di", "984", "1", "0", "1", "0%", "5", "7", "−2", "2.0", "0"],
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
    ["1", "Ada", "1016", "1", "1", "0", "100%", "7", "5", "+2", "4.0", "1"],
    ["1", "Bo", "1016", "1", "1", "0", "100%", "7", "5", "+2", "3.0", "0"],
    ["3", "Cy", "984", "1", "0", "1", "0%", "5", "7", "−2", "3.0", "2"],
    ["3", "Di", "984", "1", "0", "1", "0%", "5", "7", "−2", "2.0", "0"],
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
    ["1", "Cy", "1001"],
    ["1", "Di", "1001"],
    ["3", "Ada", "999"],
    ["3", "Bo", "999"],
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
  // Game 6 is confirmed, then voided. Voiding arrives with S12, so it is set here.
  await expectRedirect(await submit(league, admin.cookie, withFay), "/");
  for (const name of ["Bo", "Cy", "Fay"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 6, 1), "/games/6");
  }
  await league.query(
    `UPDATE games SET status = 'voided', voided_by = 1, voided_at = ?, void_reason = 'twice'
     WHERE id = 6`,
    T0 + DAY,
  );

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

// Confirmed games written straight into the database, as an import (S15) writes them:
// each among four of players 1..`players`, played (and confirmed) a minute apart, all
// before T0, unless `times` says otherwise for the game at each index. Returns their ids.
function seedConfirmedGames(
  sql: SqlStorage,
  games: number,
  players: number,
  times: {
    playedAt?: (index: number) => number;
    confirmedAt?: (index: number) => number;
  } = {},
): number[] {
  const { season, rules } = sql
    .exec<{ season: number; rules: number }>(
      "SELECT (SELECT MAX(id) FROM seasons) AS season, (SELECT MAX(id) FROM rules) AS rules",
    )
    .one();
  const ids: number[] = [];
  for (let index = 0; index < games; index++) {
    // Four players in a row from a varying start, paired three different ways.
    const start = (index * 7) % players;
    const [p, q, r, s] = [0, 1, 2, 3].map((offset) => ((start + offset) % players) + 1);
    const lineup =
      [
        [p, q, r, s],
        [p, r, q, s],
        [p, s, q, r],
      ][index % 3] ?? [];
    const winner = index % 5 === 0 ? "B" : "A";
    const [scoreA, scoreB] = winner === "A" ? [7, 5] : [5, 7];
    const at = times.playedAt?.(index) ?? T0 - (games - index) * MINUTE;
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO games (status, revision, submitted_by, season_id, rules_id, played_at,
           updated_at, expires_at, score_a, score_b, winner, confirmed_at)
         VALUES ('confirmed', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        lineup[0] ?? 0,
        season,
        rules,
        at,
        at,
        at + 7 * DAY,
        scoreA,
        scoreB,
        winner,
        times.confirmedAt?.(index) ?? at,
      )
      .one();
    lineup.forEach((playerId, slot) => {
      const score = slot < 2 ? scoreA : scoreB;
      sql.exec(
        "INSERT INTO game_players (game_id, player_id, team, points, sinks) VALUES (?, ?, ?, ?, ?)",
        id,
        playerId ?? 0,
        slot < 2 ? "A" : "B",
        slot % 2 === 0 ? Math.ceil(score / 2) : Math.floor(score / 2),
        slot === index % 4 ? 1 : 0,
      );
    });
    ids.push(id);
  }
  return ids;
}

// How long /standings may take over 5,000 confirmed games, measured from the test around
// the request (workerd's clock moves only at I/O, so not from inside the DO). It took about
// 60 ms when S9 was built (2026-12-21), and four times as many games took four times as
// long; the budget leaves room for a slower machine, not for a slower algorithm. The DO
// has computed nothing yet, so this is the full pass, not the cache.
const BUDGET_MS = 500;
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
});

// The SqlStorage the DO's requests run against, counting the rows each statement reads
// (cursor.rowsRead): what Cloudflare meters, and what the free plan caps per day.
function countingSql(sql: SqlStorage): { sql: SqlStorage; rowsRead: () => number } {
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

it("standings are recomputed only when the confirmed games change", async () => {
  // Without the cache every view reads the whole history: about ten rows per game.
  const HISTORY = 1000;
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await runInDurableObject(league.stub, (_instance, state) =>
    state.storage.transactionSync(() => seedConfirmedGames(state.storage.sql, HISTORY, 4)),
  );
  // A member's page, counting the rows the whole request reads: League reads
  // ctx.storage.sql on every request (src/league.ts), so it gets the counting one.
  const view = async () => {
    let counting: ReturnType<typeof countingSql> | undefined;
    let original: PropertyDescriptor | undefined;
    await runInDurableObject(league.stub, (_instance, state) => {
      original = Object.getOwnPropertyDescriptor(state.storage, "sql");
      counting = countingSql(state.storage.sql);
      Object.defineProperty(state.storage, "sql", { value: counting.sql, configurable: true });
    });
    try {
      const rows = standingsRows(await standingsPage(league, players.Bo.cookie));
      return { rowsRead: counting?.rowsRead() ?? 0, rows };
    } finally {
      await runInDurableObject(league.stub, (_instance, state) => {
        if (original) Object.defineProperty(state.storage, "sql", original);
        else Reflect.deleteProperty(state.storage, "sql");
      });
    }
  };
  // The page from scratch: as if nothing had been kept.
  const fromScratch = async () => {
    await league.query("DELETE FROM stats_cache");
    return standingsRows(await standingsPage(league, players.Bo.cookie));
  };
  // The page passes over the whole history: about ten rows per game.
  const expectPassed = async (games: number) => {
    const { rowsRead, rows } = await view();
    expect(rowsRead).toBeGreaterThan(4 * HISTORY);
    expect(pageGames(rows)).toBe(games);
  };
  // The page reads the kept pass, the session, the open games and the players, and shows
  // what a pass from scratch shows. Some rows, or the page didn't run on the counting sql.
  const expectKept = async (games: number) => {
    const { rowsRead, rows } = await view();
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsRead).toBeLessThan(KEPT_ROWS);
    expect(pageGames(rows)).toBe(games);
    expect(rows).toEqual(await fromScratch());
  };

  await expectPassed(HISTORY);
  await expectKept(HISTORY);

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

  // A fourth confirmation counts: the next page shows it, and is kept in turn.
  await expectRedirect(await submit(league, admin.cookie), "/");
  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(
      await confirm(league, players[name].cookie, next + 2, 1),
      `/games/${next + 2}`,
    );
  }
  await expectPassed(HISTORY + 1);
  await expectKept(HISTORY + 1);

  // So does a void (S12's form; set here, as its tests will).
  await league.query(
    `UPDATE games SET status = 'voided', voided_by = 1, voided_at = ?, void_reason = 'twice'
     WHERE id = ?`,
    league.clock.now,
    next + 2,
  );
  await expectPassed(HISTORY);
  await expectKept(HISTORY);

  // And a confirmed game written straight in, as an import (S15) writes them.
  await runInDurableObject(league.stub, (_instance, state) =>
    seedConfirmedGames(state.storage.sql, 1, 4),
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
});

// A kept pass, as stats_cache holds it.
function keepPass(league: TestLeague, tally: string) {
  return league.query(
    `INSERT INTO stats_cache (period, tally) VALUES ('all', ?)
     ON CONFLICT DO UPDATE SET tally = excluded.tally`,
    tally,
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

it("the page shows the kept pass", async () => {
  const { league, admin } = await adminLeague();
  await keepPass(league, JSON.stringify({ version: TALLY_VERSION, players: [ADA_KEPT] }));
  expect(standingsRows(await standingsPage(league, admin.cookie))).toEqual([
    ["1", "Ada", "1234", "3", "3", "0", "100%", "21", "9", "+12", "4.0", "1"],
  ]);
});

// What the page shows and keeps when it passes over a league with no confirmed games.
async function expectPassedAgain(league: TestLeague, cookie: string) {
  expect(await standingsPage(league, cookie)).toContain("No confirmed games yet.");
  expect(await league.query("SELECT period, tally FROM stats_cache")).toEqual([
    { period: "all", tally: JSON.stringify({ version: TALLY_VERSION, players: [] }) },
  ]);
}

// Older code after an upgrade, newer code after a rollback: either computed it differently.
it("the page passes again over a pass other code kept", async () => {
  const { league, admin } = await adminLeague();
  for (const version of [TALLY_VERSION - 1, TALLY_VERSION + 1]) {
    await keepPass(league, JSON.stringify({ version, players: [ADA_KEPT] }));
    await expectPassedAgain(league, admin.cookie);
  }
});

// Nothing writes these, but a kept pass is data: one that isn't what tally() wrote is
// passed over and replaced, not shown as NaN, Infinity% or a 500.
it("a malformed kept pass is passed over again", async () => {
  const { league, admin } = await adminLeague();
  const version = TALLY_VERSION;
  const pass = (...players: unknown[]) => JSON.stringify({ version, players });
  const counts = ["played", "won", "lost", "pointsFor", "pointsAgainst", "points", "sinks"];
  for (const tally of [
    "null",
    "[]",
    JSON.stringify({ version }),
    pass(null),
    pass({ playerId: 1 }),
    // Each field missing in turn.
    ...Object.keys(ADA_KEPT).map((field) =>
      pass(Object.fromEntries(Object.entries(ADA_KEPT).filter(([key]) => key !== field))),
    ),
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
  ]) {
    await keepPass(league, tally);
    await expectPassedAgain(league, admin.cookie);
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
    "1 Minus 1016",
    "1 Zero 1016",
    "3 Ada 984",
    "3 Seven 984",
  ]);
  // Marked, so a view that passed over the games again would have written it away.
  await league.query("UPDATE stats_cache SET tally = json_set(tally, '$.marker', 1)");
  expect(standingsRows(await standingsPage(league, admin.cookie))).toEqual(first);
  expect(
    await league.query("SELECT json_extract(tally, '$.marker') AS marker FROM stats_cache"),
  ).toEqual([{ marker: 1 }]);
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
  await runInDurableObject(league.stub, (_instance, state) =>
    seedConfirmedGames(state.storage.sql, 6, 4, {
      playedAt: (index) => T0 - (10 - (PLAYED[index] ?? 0)) * MINUTE,
      confirmedAt: (index) => T0 - (index + 1) * MINUTE,
    }),
  );
  await standingsPage(league, admin.cookie);
  const [kept] = await league.query<{ tally: string }>("SELECT tally FROM stats_cache");
  // Exact numbers: toEqual compares them with ===, and JSON keeps a number exactly.
  expect(JSON.parse(kept?.tally ?? "null")).toEqual({
    version: 1,
    players: [
      {
        playerId: 1,
        rating: 969.4695015289755,
        played: 6,
        won: 2,
        lost: 4,
        pointsFor: 34,
        pointsAgainst: 38,
        points: 18,
        sinks: 3,
      },
      {
        playerId: 2,
        rating: 1033.4695015289753,
        played: 6,
        won: 4,
        lost: 2,
        pointsFor: 38,
        pointsAgainst: 34,
        points: 18,
        sinks: 1,
      },
      {
        playerId: 3,
        rating: 1027.5914954130737,
        played: 6,
        won: 4,
        lost: 2,
        pointsFor: 38,
        pointsAgainst: 34,
        points: 18,
        sinks: 1,
      },
      {
        playerId: 4,
        rating: 969.4695015289755,
        played: 6,
        won: 2,
        lost: 4,
        pointsFor: 34,
        pointsAgainst: 38,
        points: 18,
        sinks: 1,
      },
    ],
  });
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
  expect(ratings(before)).toEqual([
    ["1", "Ada", "1031"],
    ["2", "Bo", "1016"],
    ["3", "Eve", "1015"],
    ["4", "Cy", "969"],
    ["4", "Di", "969"],
  ]);

  // Bo is removed and keeps their name; Eve is removed and anonymized.
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");
  await expectRedirect(await removePlayer(league, admin.cookie, 5, { anonymize: true }), "/admin");

  const after = standingsRows(await standingsPage(league, players.Cy.cookie));
  const labels: Record<string, string> = { Bo: "Bo (removed)", Eve: "Former player 5" };
  // The same rows, the history intact; only the two names change.
  expect(after).toEqual(
    before.map(([rank, name, ...stats]) => [
      rank ?? "",
      labels[name ?? ""] ?? name ?? "",
      ...stats,
    ]),
  );
});
