// SPEC.md §3.5 "Voiding": an admin voids a confirmed game, with a required reason. It leaves
// every standing and stat, still shows as voided, and is audited. A confirmed game is never
// edited, only voided and recorded again; a void is the only change its row takes
// (migration 9's games_closed_update), and it happens once.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { ADMINS_ONLY } from "../src/admin/access";
import { VOIDS_PER_DAY, voidGame as voidGameService } from "../src/admin/games";
import type { League } from "../src/league";
import {
  confirm,
  expectRedirect,
  get,
  playerLink,
  reject,
  section,
  seedConfirmedGames,
  submit,
  tableRows,
  voidGame,
  withdraw,
} from "./helpers/games";
import {
  type AcceptedInvite,
  DAY,
  formPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  promote,
  sessionActor,
  T0,
  type TestLeague,
} from "./helpers/league";

const REASON_REQUIRED = "Enter a reason.";
const CONTROL = "The reason must not contain control characters.";
const TOO_LONG = "The reason must be 200 characters or fewer.";
const CONFIRMED_ONLY = '<p role="alert">Only a confirmed game can be voided.</p>';
const ALREADY_VOIDED = '<p role="alert">This game was voided.</p>';
const VOID_FORM = /<form method="post" action="\/games\/\d+\/void">/;
const DAILY_VOIDS = `<p role="alert">${VOIDS_PER_DAY} games have been voided today, the most allowed in a day. Void this one after midnight UTC.</p>`;
// The first midnight UTC after T0.
const MIDNIGHT = Date.UTC(2026, 11, 18);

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

// Ada records game `gameId` (the default 7–5 unless `fields` says otherwise), and the
// other three confirm it.
async function confirmedGame(
  league: TestLeague,
  adminCookie: string,
  others: readonly AcceptedInvite[],
  gameId: number,
  fields: Record<string, string> = {},
): Promise<void> {
  await expectRedirect(await submit(league, adminCookie, fields), "/");
  for (const player of others) {
    await expectRedirect(await confirm(league, player.cookie, gameId, 1), `/games/${gameId}`);
  }
}

// Where the game stands, as its page says it.
function statusLine(html: string): string | undefined {
  return /<p id="status">(.*?)<\/p>/s.exec(html)?.[1];
}

// The void form's reason box marked invalid, with this message beside it.
function voidReasonError(message: string): RegExp {
  return new RegExp(
    `<input name="reason" id="void-reason" [^>]*aria-invalid="true" aria-describedby="void-reason-error"[^>]*/> <strong id="void-reason-error">${message}</strong>`,
  );
}

async function voidColumns(league: TestLeague) {
  return league.query(
    "SELECT id, status, voided_by, voided_at, void_reason FROM games ORDER BY id",
  );
}

async function voidAudits(league: TestLeague) {
  return league.query("SELECT target FROM audit_log WHERE action = 'game.void' ORDER BY id");
}

// The audit page's "what" column, newest first.
function auditWhat(html: string): string[] {
  return [...html.matchAll(/<tr><td>.*?<\/td><td>.*?<\/td><td>(.*?)<\/td><\/tr>/g)].map(
    (match) => match[1] ?? "",
  );
}

it("void requires a reason", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 1);

  // Blank, nothing but whitespace, which is trimmed away, or nothing that shows: a zero-width
  // space, a word joiner, a soft hyphen, a lone joiner, a tag character, a Hangul filler, or
  // the blank braille pattern would read as no reason at all (security review of S12).
  const invisible = ["\u200B", " \u2060 ", "\u00AD", "\u200D", "\u{E0041}", "\u3164", "\u2800"];
  for (const reason of ["", "   ", "\n\t ", ...invisible]) {
    const response = await voidGame(league, admin.cookie, 1, reason);
    expect(response.status, JSON.stringify(reason)).toBe(400);
    expect(await response.text(), JSON.stringify(reason)).toMatch(voidReasonError(REASON_REQUIRED));
  }
  // A post with no reason field at all.
  const none = await league.fetch("/games/1/void", formPost({}, admin.cookie));
  expect(none.status).toBe(400);
  expect(await none.text()).toMatch(voidReasonError(REASON_REQUIRED));

  expect(await voidColumns(league)).toEqual([
    { id: 1, status: "confirmed", voided_by: null, voided_at: null, void_reason: null },
  ]);
  expect(await voidAudits(league)).toEqual([]);
});

it("a void reason is at most 200 characters and has no control or bidi characters", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 1);
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 2);

  const long = await voidGame(league, admin.cookie, 1, "x".repeat(201));
  expect(long.status).toBe(400);
  const longHtml = await long.text();
  expect(longHtml).toMatch(voidReasonError(TOO_LONG));
  // What was entered is kept.
  expect(longHtml).toMatch(
    new RegExp(`<input name="reason" id="void-reason" [^>]*value="${"x".repeat(201)}"`),
  );
  const bell = await voidGame(league, admin.cookie, 1, "a\u0007b");
  expect(bell.status).toBe(400);
  expect(await bell.text()).toMatch(voidReasonError(CONTROL));
  // Bidi controls too: a reason's own U+2069 closes the page's <bdi> isolate early, and an
  // override after it (U+202E) would then reorder whatever follows the reason.
  for (const reason of ["x⁩‮abc", "‮abc", "a‏b", "⁦abc⁩"]) {
    const bidi = await voidGame(league, admin.cookie, 1, reason);
    expect(bidi.status, JSON.stringify(reason)).toBe(400);
    expect(await bidi.text(), JSON.stringify(reason)).toMatch(voidReasonError(CONTROL));
  }
  expect(await voidAudits(league)).toEqual([]);

  // Characters, not UTF-16 units: 200 emoji are 400 units.
  const beers = "🍺".repeat(200);
  await expectRedirect(await voidGame(league, admin.cookie, 1, beers), "/games/1");
  // Trimmed, with inner whitespace runs collapsed.
  await expectRedirect(await voidGame(league, admin.cookie, 2, "  Entered\n   twice "), "/games/2");
  expect(
    await league.query(
      "SELECT id, void_reason, length(void_reason) AS length FROM games ORDER BY id",
    ),
  ).toEqual([
    { id: 1, void_reason: beers, length: 200 },
    { id: 2, void_reason: "Entered twice", length: 13 },
  ]);
});

it("voided game leaves standings", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Ada & Bo win game 1 and lose game 2.
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 1);
  league.clock.now = T0 + MINUTE;
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 2, A_LOSES);
  const ratings = (html: string) => tableRows(html, "standings").map((row) => row.slice(0, 3));
  expect(ratings(await page(league, "/standings", Bo.cookie))).toEqual([
    ["1", playerLink(3, "Cy"), "1001"],
    ["1", playerLink(4, "Di"), "1001"],
    ["3", playerLink(1, "Ada"), "999"],
    ["3", playerLink(2, "Bo"), "999"],
  ]);

  league.clock.now = T0 + 2 * MINUTE;
  await expectRedirect(await voidGame(league, admin.cookie, 2, "Entered twice"), "/games/2");

  // Only game 1 counts, in the current season and all time alike.
  for (const season of [1, "all"] as const) {
    const html = await page(league, `/standings?season=${season}`, Bo.cookie);
    expect(tableRows(html, "standings"), String(season)).toEqual([
      [
        "1",
        playerLink(1, "Ada", season),
        "1016",
        "1",
        "1",
        "0",
        "100%",
        "7",
        "5",
        "+2",
        "4.0",
        "0",
      ],
      ["1", playerLink(2, "Bo", season), "1016", "1", "1", "0", "100%", "7", "5", "+2", "3.0", "0"],
      ["3", playerLink(3, "Cy", season), "984", "1", "0", "1", "0%", "5", "7", "−2", "3.0", "0"],
      ["3", playerLink(4, "Di", season), "984", "1", "0", "1", "0%", "5", "7", "−2", "2.0", "0"],
    ]);
  }
  // Ada's Elo history holds game 1 alone; her games list still shows game 2, voided.
  const ada = await page(league, "/players/1", Bo.cookie);
  expect(tableRows(ada, "elo-history")).toEqual([
    ['<a href="/games/1">2026-12-17 20:00 UTC</a>', "W", "+16", "1016"],
  ]);
  expect(section(ada, "games")).toContain(
    '<li><a href="/games/2">Ada &amp; Bo 5–7 Cy &amp; Di · submitted by Ada · 2026-12-17 20:01 UTC · voided</a></li>',
  );
  // It leaves the home page's recent results.
  expect(section(await page(league, "/", Cy.cookie), "recent")).toBe(
    '<h2>Recent results</h2><ul><li><a href="/games/1">Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada · 2026-12-17 20:00 UTC</a></li></ul>',
  );
});

it("voiding a non-confirmed game is 409", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  // Game 1 will expire: nobody confirms it within 7 days.
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + DAY;
  // Game 2 is pending, 3 disputed, 4 withdrawn, and 5 confirmed.
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await reject(league, Di.cookie, 3, 1), "/games/3");
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await withdraw(league, admin.cookie, 4), "/games/4");
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 5);
  league.clock.now = T0 + 7 * DAY;

  // The void itself is the first request to see that game 1 has expired.
  for (const gameId of [1, 2, 3, 4]) {
    const response = await voidGame(league, admin.cookie, gameId, "Entered twice");
    expect(response.status, String(gameId)).toBe(409);
    expect(await response.text(), String(gameId)).toContain(CONFIRMED_ONLY);
  }

  // A game is voided once: the void allows itself no second time.
  await expectRedirect(await voidGame(league, admin.cookie, 5, "Entered twice"), "/games/5");
  league.clock.now = T0 + 7 * DAY + MINUTE;
  const again = await voidGame(league, admin.cookie, 5, "Wrong score");
  expect(again.status).toBe(409);
  expect(await again.text()).toContain(ALREADY_VOIDED);

  const none = { voided_by: null, voided_at: null, void_reason: null };
  expect(await voidColumns(league)).toEqual([
    { id: 1, status: "expired", ...none },
    { id: 2, status: "pending", ...none },
    { id: 3, status: "disputed", ...none },
    { id: 4, status: "withdrawn", ...none },
    {
      id: 5,
      status: "voided",
      voided_by: 1,
      voided_at: T0 + 7 * DAY,
      void_reason: "Entered twice",
    },
  ]);
  expect(await voidAudits(league)).toEqual([{ target: "game:5" }]);
});

it("members cannot void", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Cy, Di, Eve } = players;
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 1);

  // Neither a player in the game nor one outside it.
  for (const member of [Bo, Eve]) {
    const response = await voidGame(league, member.cookie, 1, "Entered twice");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("admins only");
  }

  // The service checks too, not only the route guard.
  const actor = await sessionActor(league, 2);
  const result = await runInDurableObject(league.stub, (instance: League, state) =>
    voidGameService(leagueContext(instance, state), actor, 1, "Entered twice"),
  );
  expect(result).toEqual(ADMINS_ONLY);

  expect(await voidColumns(league)).toEqual([
    { id: 1, status: "confirmed", voided_by: null, voided_at: null, void_reason: null },
  ]);
  expect(await voidAudits(league)).toEqual([]);
});

it("void writes an audit row", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 1);

  league.clock.now = T0 + 5 * MINUTE;
  await expectRedirect(await voidGame(league, admin.cookie, 1, "Entered twice"), "/games/1");

  // Who, what, which game and when; the reason stays on the game's row, not in the log.
  expect(
    await league.query(
      "SELECT at, actor_id, action, target, detail FROM audit_log WHERE action = 'game.void'",
    ),
  ).toEqual([
    { at: T0 + 5 * MINUTE, actor_id: 1, action: "game.void", target: "game:1", detail: "{}" },
  ]);
  expect(auditWhat(await page(league, "/admin/audit", admin.cookie))[0]).toBe("voided game 1");
});

it("a voided game shows as voided, with who voided it, when and why", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  await confirmedGame(league, admin.cookie, [Bo, Cy, Di], 1);

  league.clock.now = T0 + 5 * MINUTE;
  await expectRedirect(await voidGame(league, admin.cookie, 1, "Entered twice"), "/games/1");

  // Any member reads it; the reason is isolated with <bdi>, as a dispute reason is.
  const html = await page(league, "/games/1", Cy.cookie);
  expect(statusLine(html)).toBe("Voided 2026-12-17 20:05 UTC by Ada: <bdi>Entered twice</bdi>");
  expect(html).toContain("<h1>Ada &amp; Bo 7–5 Cy &amp; Di</h1>");
});

it("the game page offers a void only to admins, on a confirmed game", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  const { Bo, Cy, Di, Eve } = players;
  // Eve, an admin who didn't play, may void it as well as Ada, who did.
  await expectRedirect(await promote(league, admin.cookie, 5), "/admin");
  await expectRedirect(await submit(league, admin.cookie), "/");
  const offersVoid = async (cookie: string) =>
    VOID_FORM.test(await page(league, "/games/1", cookie));

  // Not while it is open.
  expect(await offersVoid(admin.cookie)).toBe(false);
  expect(await offersVoid(Eve.cookie)).toBe(false);

  for (const player of [Bo, Cy, Di]) {
    await expectRedirect(await confirm(league, player.cookie, 1, 1), "/games/1");
  }
  expect(await offersVoid(admin.cookie)).toBe(true);
  expect(await offersVoid(Eve.cookie)).toBe(true);
  expect(await offersVoid(Bo.cookie)).toBe(false);
  const form = await page(league, "/games/1", admin.cookie);
  expect(form).toMatch(
    /<label for="void-reason">Reason for voiding<\/label> <input name="reason" id="void-reason" type="text" required=""/,
  );

  // Nor once it is voided.
  await expectRedirect(await voidGame(league, Eve.cookie, 1, "Entered twice"), "/games/1");
  expect(await offersVoid(admin.cookie)).toBe(false);
  expect(await offersVoid(Eve.cookie)).toBe(false);
});

// Confirmed games written straight in, as an import writes them, so a test can void more of
// them than a day allows: the voids themselves go through the form. Returns their ids.
async function seededGames(league: TestLeague, games: number): Promise<number[]> {
  return runInDurableObject(league.stub, (_instance, state) =>
    state.storage.transactionSync(() => seedConfirmedGames(state.storage.sql, games, 4)),
  );
}

// Each void clears the kept pass and histories, and the next view passes over every
// confirmed game again, so voids are bounded per UTC day, league-wide, as season starts
// are. Once per game isn't a daily bound: the whole history can be voided (found by S12's
// security review).
it("voids beyond the day's bound are refused", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  // League-wide, not per admin: Eve's voids and Ada's share the day's count.
  await expectRedirect(await promote(league, admin.cookie, 5), "/admin");
  const ids = await seededGames(league, VOIDS_PER_DAY + 1);
  for (const [index, id] of ids.slice(0, VOIDS_PER_DAY).entries()) {
    const cookie = index % 2 === 0 ? admin.cookie : players.Eve.cookie;
    await expectRedirect(await voidGame(league, cookie, id, "Entered twice"), `/games/${id}`);
  }
  const last = ids.at(-1) ?? 0;

  league.clock.now = T0 + 60 * MINUTE;
  const response = await voidGame(league, admin.cookie, last, "Wrong score");
  expect(response.status).toBe(429);
  const html = await response.text();
  expect(html).toContain(DAILY_VOIDS);
  // The form keeps the reason as entered.
  expect(html).toMatch(/<input name="reason" id="void-reason" [^>]*value="Wrong score"/);
  expect(await league.query("SELECT status FROM games WHERE id = ?", last)).toEqual([
    { status: "confirmed" },
  ]);
  expect(await voidAudits(league)).toHaveLength(VOIDS_PER_DAY);
});

it("a refused void doesn't count toward the day's", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const ids = await seededGames(league, VOIDS_PER_DAY);
  const first = ids[0] ?? 0;
  const refused = async (cookie: string, gameId: number, reason: string, status: number) => {
    const response = await voidGame(league, cookie, gameId, reason);
    expect(response.status, `${gameId} ${JSON.stringify(reason)}`).toBe(status);
    await response.arrayBuffer();
  };
  // A blank reason, a member, a game that isn't there, and an open one.
  await refused(admin.cookie, first, "", 400);
  await refused(players.Bo.cookie, first, "Entered twice", 403);
  await refused(admin.cookie, 999, "Entered twice", 404);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await refused(admin.cookie, VOIDS_PER_DAY + 1, "Entered twice", 409);

  for (const id of ids) {
    await expectRedirect(await voidGame(league, admin.cookie, id, "Entered twice"), `/games/${id}`);
  }
});

it("voiding opens again at midnight UTC", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const ids = await seededGames(league, VOIDS_PER_DAY + 1);
  for (const id of ids.slice(0, VOIDS_PER_DAY)) {
    await expectRedirect(await voidGame(league, admin.cookie, id, "Entered twice"), `/games/${id}`);
  }
  const last = ids.at(-1) ?? 0;
  league.clock.now = MIDNIGHT - 1;
  const early = await voidGame(league, admin.cookie, last, "Entered twice");
  expect(early.status).toBe(429);
  await early.arrayBuffer();
  league.clock.now = MIDNIGHT;
  await expectRedirect(
    await voidGame(league, admin.cookie, last, "Entered twice"),
    `/games/${last}`,
  );
});

// As the daily game cap (§3.5): a day counted before the clock went back is still today's.
it("turning the clock back doesn't restart the day's void count", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const ids = await seededGames(league, VOIDS_PER_DAY + 1);
  league.clock.now = MIDNIGHT;
  for (const id of ids.slice(0, VOIDS_PER_DAY)) {
    await expectRedirect(await voidGame(league, admin.cookie, id, "Entered twice"), `/games/${id}`);
  }
  const last = ids.at(-1) ?? 0;
  league.clock.now = MIDNIGHT - MINUTE;
  const response = await voidGame(league, admin.cookie, last, "Entered twice");
  expect(response.status).toBe(429);
  await response.arrayBuffer();
  expect(await league.query("SELECT status FROM games WHERE id = ?", last)).toEqual([
    { status: "confirmed" },
  ]);
});
