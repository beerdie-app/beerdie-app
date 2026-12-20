// SPEC.md §3.5 "Game lifecycle": a game counts as confirmed only once all four players
// have confirmed its current revision. Any player but the submitter can reject it, which
// disputes it; the submitter can edit it, which clears every confirmation, or withdraw
// it. An open game expires 7 days after its last submit or edit, lazily, before anything
// reads games. Each action is a plain form post on the game's page, /games/:id.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { confirmGame, editGame, rejectGame, withdrawGame } from "../src/games/service";
import type { GameInput } from "../src/games/validate";
import {
  expectRedirect,
  gameForm,
  get,
  section,
  selectOptions,
  submit,
  waitingBadge,
} from "./helpers/games";
import {
  DAY,
  formPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  sessionActor,
  T0,
  type TestLeague,
} from "./helpers/league";

const HOUR = 60 * MINUTE;

// What every refusal says, as the route guard and the service both put it.
const PLAYERS_ONLY = "Only the game's players can do that.";
const SUBMITTER_ONLY = "Only the player who recorded the game can do that.";
const STALE = '<p role="alert">This game changed — review it again.</p>';

// Ada's correction of the default 7–5 game: A(Ada 4, Bo 4) 8–6 B(Cy 3, Di 3).
const EIGHT_SIX = {
  a2Points: "4",
  scoreA: "8",
  b2Points: "3",
  scoreB: "6",
};

// The same game as the service takes it.
const EIGHT_SIX_INPUT: GameInput = {
  scoreA: 8,
  scoreB: 6,
  slots: {
    a1: { playerId: 1, points: 4, sinks: 0 },
    a2: { playerId: 2, points: 4, sinks: 0 },
    b1: { playerId: 3, points: 3, sinks: 0 },
    b2: { playerId: 4, points: 3, sinks: 0 },
  },
};

// The game page's forms, as a browser posts them. The confirm, reject and edit forms
// carry the revision the page showed.
function confirm(league: TestLeague, cookie: string, gameId: number, revision: number) {
  return league.fetch(`/games/${gameId}/confirm`, formPost({ revision: String(revision) }, cookie));
}

function reject(league: TestLeague, cookie: string, gameId: number, revision: number, reason = "") {
  return league.fetch(
    `/games/${gameId}/reject`,
    formPost({ revision: String(revision), reason }, cookie),
  );
}

function edit(
  league: TestLeague,
  cookie: string,
  gameId: number,
  revision: number,
  fields: Record<string, string> = {},
) {
  return league.fetch(
    `/games/${gameId}/edit`,
    gameForm({ revision: String(revision), ...fields }, cookie),
  );
}

function withdraw(league: TestLeague, cookie: string, gameId: number) {
  return league.fetch(`/games/${gameId}/withdraw`, formPost({}, cookie));
}

async function gamePage(league: TestLeague, gameId: number, cookie: string): Promise<string> {
  const response = await get(league, `/games/${gameId}`, cookie);
  expect(response.status).toBe(200);
  return response.text();
}

// Where the game stands, as its page says it.
function statusLine(html: string): string | undefined {
  return /<p id="status">(.*?)<\/p>/s.exec(html)?.[1];
}

// What the game page lets the signed-in player do, in the order it offers it.
function actions(html: string): string[] {
  return [
    ...html.matchAll(
      /<form method="post" action="\/games\/\d+\/(confirm|reject|withdraw)">|<a href="\/games\/\d+\/(edit)">/g,
    ),
  ].map(([, form, link]) => form ?? link ?? "");
}

// The players table's body, cell by cell.
function playerRows(html: string): string[][] {
  const body = /<tbody>(.*?)<\/tbody>/s.exec(html)?.[1] ?? "";
  return [...body.matchAll(/<tr>(.*?)<\/tr>/g)].map(([, row]) =>
    [...(row ?? "").matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map(([, cell]) => cell ?? ""),
  );
}

// The revision each of the page's forms carries.
function revisionFields(html: string): string[] {
  return [...html.matchAll(/<input type="hidden" name="revision" value="(\d+)"\/>/g)].map(
    ([, revision]) => revision ?? "",
  );
}

async function confirmations(league: TestLeague, gameId = 1) {
  return league.query<{ player_id: number; revision: number }>(
    "SELECT player_id, revision FROM confirmations WHERE game_id = ? ORDER BY player_id",
    gameId,
  );
}

async function statuses(league: TestLeague) {
  return league.query<{ id: number; status: string }>("SELECT id, status FROM games ORDER BY id");
}

it("fourth confirmation confirms the game", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");
  await expectRedirect(await confirm(league, players.Cy.cookie, 1, 1), "/games/1");

  league.clock.now = T0 + 3 * MINUTE;
  await expectRedirect(await confirm(league, players.Di.cookie, 1, 1), "/games/1");

  expect(await league.query("SELECT status, revision, confirmed_at FROM games")).toEqual([
    { status: "confirmed", revision: 1, confirmed_at: T0 + 3 * MINUTE },
  ]);
  expect(
    await league.query(
      "SELECT player_id, revision, confirmed_at FROM confirmations ORDER BY player_id",
    ),
  ).toEqual([
    { player_id: 1, revision: 1, confirmed_at: T0 },
    { player_id: 2, revision: 1, confirmed_at: T0 },
    { player_id: 3, revision: 1, confirmed_at: T0 },
    { player_id: 4, revision: 1, confirmed_at: T0 + 3 * MINUTE },
  ]);
  const html = await gamePage(league, 1, players.Di.cookie);
  expect(statusLine(html)).toBe("Confirmed 2026-12-17 20:03 UTC");
  expect(actions(html)).toEqual([]);
  // No longer open: nobody is waiting for anyone.
  for (const cookie of [admin.cookie, players.Bo.cookie, players.Di.cookie]) {
    const home = await (await get(league, "/", cookie)).text();
    expect(section(home, "waiting")).toContain("Nothing is waiting for you.");
    expect(section(home, "open")).toContain("No other open games.");
    expect(waitingBadge(home)).toBe("0");
  }
});

it("three confirmations leave it pending", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");
  await expectRedirect(await confirm(league, players.Cy.cookie, 1, 1), "/games/1");

  expect(await league.query("SELECT status, confirmed_at FROM games")).toEqual([
    { status: "pending", confirmed_at: null },
  ]);
  expect(statusLine(await gamePage(league, 1, players.Bo.cookie))).toBe("Waiting for Di");
  const line = "Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada · 2026-12-17 20:00 UTC";
  const di = await (await get(league, "/", players.Di.cookie)).text();
  expect(section(di, "waiting")).toContain(`<li><a href="/games/1">${line}</a></li>`);
  expect(waitingBadge(di)).toBe("1");
  const bo = await (await get(league, "/", players.Bo.cookie)).text();
  expect(section(bo, "open")).toContain(`<li><a href="/games/1">${line} · waiting for Di</a></li>`);
  expect(waitingBadge(bo)).toBe("0");
});

it("confirming twice is idempotent", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");

  league.clock.now = T0 + 2 * MINUTE;
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");
  // The submitter confirmed when they recorded it.
  await expectRedirect(await confirm(league, admin.cookie, 1, 1), "/games/1");
  const rows = "SELECT player_id, revision, confirmed_at FROM confirmations ORDER BY player_id";
  expect(await league.query(rows)).toEqual([
    { player_id: 1, revision: 1, confirmed_at: T0 },
    { player_id: 2, revision: 1, confirmed_at: T0 + MINUTE },
  ]);

  // Once the game is confirmed, a repeat still changes nothing.
  await expectRedirect(await confirm(league, players.Cy.cookie, 1, 1), "/games/1");
  await expectRedirect(await confirm(league, players.Di.cookie, 1, 1), "/games/1");
  league.clock.now = T0 + 3 * MINUTE;
  await expectRedirect(await confirm(league, players.Di.cookie, 1, 1), "/games/1");
  expect(await league.query("SELECT status, confirmed_at FROM games")).toEqual([
    { status: "confirmed", confirmed_at: T0 + 2 * MINUTE },
  ]);
  expect(await league.query(rows)).toEqual([
    { player_id: 1, revision: 1, confirmed_at: T0 },
    { player_id: 2, revision: 1, confirmed_at: T0 + MINUTE },
    { player_id: 3, revision: 1, confirmed_at: T0 + 2 * MINUTE },
    { player_id: 4, revision: 1, confirmed_at: T0 + 2 * MINUTE },
  ]);
});

it("non-participant confirm is 403", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve", "Fay"]);
  // Bo records a game without Ada: being an admin lets her confirm nothing for others.
  const fields = { a1: "2", a2: "3", b1: "4", b2: "5" };
  await expectRedirect(await submit(league, players.Bo.cookie, fields), "/");

  for (const [name, cookie] of [
    ["Ada", admin.cookie],
    ["Fay", players.Fay.cookie],
  ] as const) {
    const confirming = await confirm(league, cookie, 1, 1);
    expect(await confirming.text(), name).toBe(PLAYERS_ONLY);
    expect(confirming.status, name).toBe(403);
    const rejecting = await reject(league, cookie, 1, 1, "not me");
    expect(await rejecting.text(), name).toBe(PLAYERS_ONLY);
    expect(rejecting.status, name).toBe(403);
    expect(actions(await gamePage(league, 1, cookie)), name).toEqual([]);
  }

  // The service checks too, not only the route guard.
  const fay = await sessionActor(league, 6);
  const result = await runInDurableObject(league.stub, (instance, state) =>
    confirmGame(leagueContext(instance, state), fay, 1, 1),
  );
  expect(result).toEqual({ ok: false, status: 403, error: PLAYERS_ONLY });
  expect(await confirmations(league)).toEqual([{ player_id: 2, revision: 1 }]);
  expect(await statuses(league)).toEqual([{ id: 1, status: "pending" }]);
});

it("stale revision is 409", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await edit(league, admin.cookie, 1, 1, EIGHT_SIX), "/games/1");

  // Bo confirms the 7–5 he saw, but the game is 8–6 now.
  const stale = await confirm(league, players.Bo.cookie, 1, 1);
  expect(stale.status).toBe(409);
  const html = await stale.text();
  expect(html).toContain(STALE);
  // The page shows the game as it is now, and its forms carry the current revision.
  expect(html).toContain("<h1>Ada &amp; Bo 8–6 Cy &amp; Di</h1>");
  expect(actions(html)).toEqual(["confirm", "reject"]);
  expect(revisionFields(html)).toEqual(["2", "2"]);
  expect(await confirmations(league)).toEqual([{ player_id: 1, revision: 2 }]);

  // A reject of what Di saw would dispute a score Di never saw.
  const rejecting = await reject(league, players.Di.cookie, 1, 1, "it was 7–5");
  expect(rejecting.status).toBe(409);
  expect(await rejecting.text()).toContain(STALE);
  // An edit from an older tab would undo the newer one.
  const editing = await edit(league, admin.cookie, 1, 1);
  expect(editing.status).toBe(409);
  expect(await editing.text()).toContain(STALE);
  expect(await league.query("SELECT status, revision, score_a, score_b FROM games")).toEqual([
    { status: "pending", revision: 2, score_a: 8, score_b: 6 },
  ]);

  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 2), "/games/1");
  expect(await confirmations(league)).toEqual([
    { player_id: 1, revision: 2 },
    { player_id: 2, revision: 2 },
  ]);
});

it("reject makes it disputed", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");

  league.clock.now = T0 + HOUR;
  // Trimmed, with its inner whitespace collapsed.
  const reason = "  Cy had 4,\n  not 3 ";
  await expectRedirect(await reject(league, players.Di.cookie, 1, 1, reason), "/games/1");

  // The expiry isn't extended, and the confirmations stand until an edit.
  expect(
    await league.query(
      "SELECT status, revision, dispute_by, dispute_reason, updated_at, expires_at FROM games",
    ),
  ).toEqual([
    {
      status: "disputed",
      revision: 1,
      dispute_by: 4,
      dispute_reason: "Cy had 4, not 3",
      updated_at: T0,
      expires_at: T0 + 7 * DAY,
    },
  ]);
  expect(await confirmations(league)).toEqual([
    { player_id: 1, revision: 1 },
    { player_id: 2, revision: 1 },
  ]);
  const page = await gamePage(league, 1, players.Cy.cookie);
  expect(statusLine(page)).toBe("Disputed by Di: <bdi>Cy had 4, not 3</bdi>");

  // Nobody confirms a disputed game: it waits for Ada to edit or withdraw it.
  const confirming = await confirm(league, players.Cy.cookie, 1, 1);
  expect(confirming.status).toBe(409);
  expect(await confirming.text()).toContain(
    '<p role="alert">This game is disputed: the player who recorded it can edit or withdraw it.</p>',
  );
  expect(await confirmations(league)).toHaveLength(2);
  const home = await (await get(league, "/", players.Cy.cookie)).text();
  expect(section(home, "waiting")).toContain("Nothing is waiting for you.");
  expect(section(home, "open")).toContain(
    '<li><a href="/games/1">Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada · 2026-12-17 20:00 UTC · disputed by Di</a></li>',
  );
  expect(waitingBadge(home)).toBe("0");
});

it("the submitter can't reject their own game", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");

  const response = await reject(league, admin.cookie, 1, 1, "oops");
  expect(await response.text()).toBe("You recorded this game: edit it or withdraw it instead.");
  expect(response.status).toBe(403);
  expect(await statuses(league)).toEqual([{ id: 1, status: "pending" }]);
});

it("a reject reason is optional, at most 200 characters, and has no control characters", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await submit(league, admin.cookie), "/");

  const long = await reject(league, players.Di.cookie, 1, 1, "x".repeat(201));
  expect(long.status).toBe(400);
  const longHtml = await long.text();
  expect(longHtml).toMatch(
    /<input name="reason" [^>]*aria-invalid="true" aria-describedby="reason-error"[^>]*\/> <strong id="reason-error">The reason must be 200 characters or fewer.<\/strong>/,
  );
  // What was entered is kept.
  expect(longHtml).toMatch(new RegExp(`<input name="reason" [^>]*value="${"x".repeat(201)}"`));
  const bell = await reject(league, players.Di.cookie, 1, 1, "a\u0007b");
  expect(bell.status).toBe(400);
  expect(await bell.text()).toContain(
    '<strong id="reason-error">The reason must not contain control characters.</strong>',
  );
  // Bidi controls too: a reason's own U+2069 closes the page's <bdi> isolate early, and an
  // override after it (U+202E) would then reorder whatever follows the reason.
  for (const reason of ["x\u2069\u202Eabc", "\u202Eabc", "a\u200Fb", "\u2066abc\u2069"]) {
    const bidi = await reject(league, players.Di.cookie, 1, 1, reason);
    expect(bidi.status, JSON.stringify(reason)).toBe(400);
    expect(await bidi.text()).toContain(
      '<strong id="reason-error">The reason must not contain control characters.</strong>',
    );
  }
  expect(await statuses(league)).toEqual([
    { id: 1, status: "pending" },
    { id: 2, status: "pending" },
  ]);

  // Characters, not UTF-16 units: 200 emoji are 400 units.
  const beers = "🍺".repeat(200);
  await expectRedirect(await reject(league, players.Di.cookie, 1, 1, beers), "/games/1");
  // A blank reason is no reason.
  await expectRedirect(await reject(league, players.Bo.cookie, 2, 1, "   "), "/games/2");
  expect(
    await league.query(
      "SELECT id, dispute_by, dispute_reason, length(dispute_reason) AS length FROM games ORDER BY id",
    ),
  ).toEqual([
    { id: 1, dispute_by: 4, dispute_reason: beers, length: 200 },
    { id: 2, dispute_by: 2, dispute_reason: null, length: null },
  ]);
  expect(statusLine(await gamePage(league, 2, admin.cookie))).toBe("Disputed by Bo");
});

it("edit clears confirmations and bumps revision", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const [season] = await league.query<{ id: number }>("SELECT id FROM seasons");
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");
  await expectRedirect(await confirm(league, players.Cy.cookie, 1, 1), "/games/1");
  await expectRedirect(await reject(league, players.Di.cookie, 1, 1, "8–6"), "/games/1");

  const at = T0 + 2 * HOUR;
  league.clock.now = at;
  await expectRedirect(await edit(league, admin.cookie, 1, 1, EIGHT_SIX), "/games/1");

  expect(await league.query("SELECT * FROM games")).toEqual([
    {
      id: 1,
      status: "pending",
      revision: 2,
      submitted_by: 1,
      season_id: season?.id,
      rules_id: 1,
      played_at: T0,
      updated_at: at,
      expires_at: at + 7 * DAY,
      score_a: 8,
      score_b: 6,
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
    { game_id: 1, player_id: 2, team: "A", points: 4, sinks: 0 },
    { game_id: 1, player_id: 3, team: "B", points: 3, sinks: 0 },
    { game_id: 1, player_id: 4, team: "B", points: 3, sinks: 0 },
  ]);
  // Only the submitter's confirmation, of the new revision.
  expect(await league.query("SELECT * FROM confirmations")).toEqual([
    { game_id: 1, player_id: 1, revision: 2, confirmed_at: at },
  ]);

  // The other three must confirm again.
  const line = "Ada &amp; Bo 8–6 Cy &amp; Di · submitted by Ada · 2026-12-17 20:00 UTC";
  for (const name of ["Bo", "Cy", "Di"] as const) {
    const home = await (await get(league, "/", players[name].cookie)).text();
    expect(section(home, "waiting"), name).toContain(`<li><a href="/games/1">${line}</a></li>`);
    expect(waitingBadge(home), name).toBe("1");
    await expectRedirect(await confirm(league, players[name].cookie, 1, 2), "/games/1");
  }
  expect(await statuses(league)).toEqual([{ id: 1, status: "confirmed" }]);
});

it("an edit can change who played", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await confirm(league, players.Di.cookie, 1, 1), "/games/1");

  // Eve played, not Di.
  await expectRedirect(await edit(league, admin.cookie, 1, 1, { b2: "5" }), "/games/1");

  expect(
    await league.query<{ player_id: number }>(
      "SELECT player_id FROM game_players ORDER BY player_id",
    ),
  ).toEqual([{ player_id: 1 }, { player_id: 2 }, { player_id: 3 }, { player_id: 5 }]);
  expect(await confirmations(league)).toEqual([{ player_id: 1, revision: 2 }]);
  const di = await (await get(league, "/", players.Di.cookie)).text();
  expect(section(di, "waiting")).toContain("Nothing is waiting for you.");
  expect(waitingBadge(di)).toBe("0");
  const refused = await confirm(league, players.Di.cookie, 1, 2);
  expect(await refused.text()).toBe(PLAYERS_ONLY);
  expect(refused.status).toBe(403);
  expect(waitingBadge(await (await get(league, "/", players.Eve.cookie)).text())).toBe("1");
});

it("the edit form starts from the game as recorded", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie, { b1Sinks: "2" }), "/");

  const response = await get(league, "/games/1/edit", admin.cookie);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('<form method="post" action="/games/1/edit">');
  expect(revisionFields(html)).toEqual(["1"]);
  const selected = (slot: string) =>
    selectOptions(html, slot).find(({ selected }) => selected)?.label;
  expect(["a1", "a2", "b1", "b2"].map(selected)).toEqual(["Ada", "Bo", "Cy", "Di"]);
  for (const [name, value] of Object.entries({
    a1Points: "4",
    a2Points: "3",
    b1Points: "3",
    b1Sinks: "2",
    b2Points: "2",
    scoreA: "7",
    scoreB: "5",
  })) {
    expect(html, name).toMatch(new RegExp(`<input name="${name}" [^>]*value="${value}"`));
  }
});

it("only the submitter edits or withdraws", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  // Bo records it, so Ada is one of its players and an admin, but not its submitter.
  const fields = { a1: "2", a2: "1" };
  await expectRedirect(await submit(league, players.Bo.cookie, fields), "/");

  for (const [name, cookie] of [
    ["Ada", admin.cookie],
    ["Cy", players.Cy.cookie],
  ] as const) {
    for (const response of [
      await get(league, "/games/1/edit", cookie),
      await edit(league, cookie, 1, 1, fields),
      await withdraw(league, cookie, 1),
    ]) {
      expect(await response.text(), name).toBe(SUBMITTER_ONLY);
      expect(response.status, name).toBe(403);
    }
    expect(actions(await gamePage(league, 1, cookie)), name).toEqual(["confirm", "reject"]);
  }

  // The service checks too, not only the route guard.
  const ada = await sessionActor(league, 1);
  const results = await runInDurableObject(league.stub, (instance, state) => {
    const context = leagueContext(instance, state);
    return [editGame(context, ada, 1, 1, EIGHT_SIX_INPUT), withdrawGame(context, ada, 1)];
  });
  expect(results).toEqual([
    { ok: false, status: 403, error: SUBMITTER_ONLY },
    { ok: false, status: 403, error: SUBMITTER_ONLY },
  ]);
  expect(await league.query("SELECT status, revision, score_a FROM games")).toEqual([
    { status: "pending", revision: 1, score_a: 7 },
  ]);

  expect(actions(await gamePage(league, 1, players.Bo.cookie))).toEqual(["edit", "withdraw"]);
  await expectRedirect(await withdraw(league, players.Bo.cookie, 1), "/games/1");
  expect(await statuses(league)).toEqual([{ id: 1, status: "withdrawn" }]);
  const page = await gamePage(league, 1, players.Bo.cookie);
  expect(statusLine(page)).toBe("Withdrawn by Bo");
  expect(actions(page)).toEqual([]);
  const late = await edit(league, players.Bo.cookie, 1, 1, fields);
  expect(late.status).toBe(409);
  expect(await late.text()).toContain('<p role="alert">This game was withdrawn.</p>');
});

it("the game page offers each player only what they may do", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  const offered = async (cookie: string) => actions(await gamePage(league, 1, cookie));

  expect(await offered(admin.cookie)).toEqual(["edit", "withdraw"]);
  expect(await offered(players.Bo.cookie)).toEqual(["confirm", "reject"]);
  expect(await offered(players.Eve.cookie)).toEqual([]);

  // Having confirmed, Bo can still reject.
  await expectRedirect(await confirm(league, players.Bo.cookie, 1, 1), "/games/1");
  expect(await offered(players.Bo.cookie)).toEqual(["reject"]);

  await expectRedirect(await reject(league, players.Di.cookie, 1, 1), "/games/1");
  expect(await offered(admin.cookie)).toEqual(["edit", "withdraw"]);
  expect(await offered(players.Bo.cookie)).toEqual([]);
  expect(await offered(players.Cy.cookie)).toEqual([]);
});

it("the game page shows the score, the players and the rules", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie, { b1Sinks: "2" }), "/");
  await expectRedirect(await confirm(league, players.Cy.cookie, 1, 1), "/games/1");

  const html = await gamePage(league, 1, players.Bo.cookie);
  expect(html).toContain("<title>Ada &amp; Bo 7–5 Cy &amp; Di · beerdie</title>");
  expect(html).toContain("<h1>Ada &amp; Bo 7–5 Cy &amp; Di</h1>");
  // Team, player, points, sinks, and whether they confirmed this revision.
  expect(playerRows(html)).toEqual([
    ["A", "Ada", "4", "0", "yes"],
    ["A", "Bo", "3", "0", "no"],
    ["B", "Cy", "3", "2", "yes"],
    ["B", "Di", "2", "0", "no"],
  ]);
  expect(html).toContain("<p>Recorded by Ada · 2026-12-17 20:00 UTC</p>");
  expect(html).toContain("<p>Rules: first to 7, win by 2; sinks are a tally only.</p>");
  expect(html).toContain(
    "<p>It expires 2026-12-24 20:00 UTC unless everyone has confirmed it by then.</p>",
  );
  expect(statusLine(html)).toBe("Waiting for Bo and Di");
});

it("a game that doesn't exist is 404", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");

  for (const path of ["/games/2", "/games/0", "/games/01", "/games/x", "/games/2/edit"]) {
    const response = await get(league, path, admin.cookie);
    expect(response.status, path).toBe(404);
    expect(await response.text(), path).toBe("There is no such game.");
  }
  for (const action of ["confirm", "reject", "edit", "withdraw"]) {
    const response = await league.fetch(`/games/2/${action}`, formPost({}, admin.cookie));
    expect(response.status, action).toBe(404);
    expect(await response.text(), action).toBe("There is no such game.");
  }
});

it("expires exactly at expires_at", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  // A disputed game expires the same way.
  await expectRedirect(await reject(league, players.Di.cookie, 2, 1), "/games/2");

  league.clock.now = T0 + 7 * DAY - 1;
  expect(statusLine(await gamePage(league, 1, players.Bo.cookie))).toBe(
    "Waiting for Bo, Cy and Di",
  );
  expect(await statuses(league)).toEqual([
    { id: 1, status: "pending" },
    { id: 2, status: "disputed" },
  ]);

  league.clock.now = T0 + 7 * DAY;
  const expired = await gamePage(league, 1, players.Bo.cookie);
  expect(statusLine(expired)).toBe("Expired 2026-12-24 20:00 UTC");
  expect(actions(expired)).toEqual([]);
  expect(await statuses(league)).toEqual([
    { id: 1, status: "expired" },
    { id: 2, status: "disputed" },
  ]);

  league.clock.now = T0 + 8 * DAY - 1;
  expect(statusLine(await gamePage(league, 2, admin.cookie))).toBe("Disputed by Di");
  league.clock.now = T0 + 8 * DAY;
  expect(statusLine(await gamePage(league, 2, admin.cookie))).toBe("Expired 2026-12-25 20:00 UTC");
  expect(await statuses(league)).toEqual([
    { id: 1, status: "expired" },
    { id: 2, status: "expired" },
  ]);
});

it("confirming an expired or withdrawn game is 409", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await withdraw(league, admin.cookie, 2), "/games/2");

  const withdrawn = await confirm(league, players.Bo.cookie, 2, 1);
  expect(withdrawn.status).toBe(409);
  expect(await withdrawn.text()).toContain('<p role="alert">This game was withdrawn.</p>');

  // The confirmation itself is the first request to see that game 1 has expired.
  league.clock.now = T0 + 7 * DAY;
  const expired = await confirm(league, players.Bo.cookie, 1, 1);
  expect(expired.status).toBe(409);
  expect(await expired.text()).toContain('<p role="alert">This game has expired.</p>');

  expect(await statuses(league)).toEqual([
    { id: 1, status: "expired" },
    { id: 2, status: "withdrawn" },
  ]);
  expect(
    await league.query("SELECT game_id, player_id FROM confirmations ORDER BY game_id"),
  ).toEqual([
    { game_id: 1, player_id: 1 },
    { game_id: 2, player_id: 1 },
  ]);
});

it("edit revalidates against current rules", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  const rules = formPost(
    { target: "11", winBy: "2", sinkRule: "tally", sinkPoints: "" },
    admin.cookie,
  );
  await expectRedirect(await league.fetch("/admin/rules", rules), "/admin");

  // 7–5 was final under the rules it was recorded under, but isn't under the new ones.
  const unchanged = await edit(league, admin.cookie, 1, 1);
  expect(unchanged.status).toBe(400);
  expect(await unchanged.text()).toContain(
    '<p role="alert">7–5 can&#39;t be a final score: first to 11, win by 2.</p>',
  );
  const game = "SELECT revision, rules_id, score_a, score_b FROM games";
  expect(await league.query(game)).toEqual([{ revision: 1, rules_id: 1, score_a: 7, score_b: 5 }]);

  const elevenNine = {
    a1Points: "6",
    a2Points: "5",
    scoreA: "11",
    b1Points: "5",
    b2Points: "4",
    scoreB: "9",
  };
  await expectRedirect(await edit(league, admin.cookie, 1, 1, elevenNine), "/games/1");
  expect(await league.query(game)).toEqual([{ revision: 2, rules_id: 2, score_a: 11, score_b: 9 }]);
});

it("an expired game leaves the waiting list and the nav count", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");

  league.clock.now = T0 + 7 * DAY - 1;
  expect(waitingBadge(await (await get(league, "/players", players.Bo.cookie)).text())).toBe("1");

  // The nav bar's count is the first thing to read games here, on a page that lists none.
  league.clock.now = T0 + 7 * DAY;
  expect(waitingBadge(await (await get(league, "/players", players.Bo.cookie)).text())).toBe("0");
  const bo = await (await get(league, "/", players.Bo.cookie)).text();
  expect(section(bo, "waiting")).toContain("Nothing is waiting for you.");
  expect(section(bo, "open")).toContain("No other open games.");
  const ada = await (await get(league, "/", admin.cookie)).text();
  expect(section(ada, "open")).toContain("No other open games.");
  expect(await statuses(league)).toEqual([{ id: 1, status: "expired" }]);
});

it("withdrawing or expiry frees a place under the open-game cap", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  for (let game = 1; game <= 10; game++) {
    await expectRedirect(await submit(league, admin.cookie), "/");
  }
  const full = await submit(league, admin.cookie);
  expect(full.status).toBe(429);
  expect(await full.text()).toContain(
    "You have 10 games waiting for confirmation. Record another once one is confirmed, withdrawn or expired.",
  );

  await expectRedirect(await withdraw(league, admin.cookie, 1), "/games/1");
  league.clock.now = T0 + DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  const fullAgain = await submit(league, admin.cookie);
  expect(fullAgain.status).toBe(429);
  await fullAgain.arrayBuffer();

  // Games 2 to 10 expire; game 11, a day younger, doesn't.
  league.clock.now = T0 + 7 * DAY;
  await expectRedirect(await submit(league, admin.cookie), "/");
  expect(
    await league.query(
      "SELECT status, COUNT(*) AS games FROM games GROUP BY status ORDER BY status",
    ),
  ).toEqual([
    { status: "expired", games: 9 },
    { status: "pending", games: 2 },
    { status: "withdrawn", games: 1 },
  ]);
});

it("a confirmed game appears under recent results", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di", "Eve"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await submit(league, admin.cookie, EIGHT_SIX), "/");
  const recent = async () =>
    section(await (await get(league, "/", players.Eve.cookie)).text(), "recent");
  expect(await recent()).toContain("No confirmed games yet.");

  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 1, 1), "/games/1");
  }
  // Every member sees the league's results, not only the players in them.
  const first =
    '<li><a href="/games/1">Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada · 2026-12-17 20:00 UTC</a></li>';
  expect(await recent()).toBe(`<h2>Recent results</h2><ul>${first}</ul>`);

  for (const name of ["Bo", "Cy", "Di"] as const) {
    await expectRedirect(await confirm(league, players[name].cookie, 2, 1), "/games/2");
  }
  const second =
    '<li><a href="/games/2">Ada &amp; Bo 8–6 Cy &amp; Di · submitted by Ada · 2026-12-17 20:01 UTC</a></li>';
  expect(await recent()).toBe(`<h2>Recent results</h2><ul>${second}${first}</ul>`);
});

it("an action whose session ended while it waited changes nothing", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submit(league, admin.cookie), "/");
  const ada = await sessionActor(league, 1);
  const bo = await sessionActor(league, 2);
  // Signed out (or recovered, or re-enrolled) while the form's body was arriving.
  for (const actor of [ada, bo]) {
    await league.query("DELETE FROM sessions WHERE token_hash = ?", actor.sessionHash);
  }

  const results = await runInDurableObject(league.stub, (instance, state) => {
    const context = leagueContext(instance, state);
    return [
      confirmGame(context, bo, 1, 1),
      rejectGame(context, bo, 1, 1, "no"),
      editGame(context, ada, 1, 1, EIGHT_SIX_INPUT),
      withdrawGame(context, ada, 1),
    ];
  });
  const signInFirst = { ok: false, status: 401, error: "sign in first" };
  expect(results).toEqual([signInFirst, signInFirst, signInFirst, signInFirst]);
  expect(await league.query("SELECT status, revision, score_a, dispute_by FROM games")).toEqual([
    { status: "pending", revision: 1, score_a: 7, dispute_by: null },
  ]);
  expect(await confirmations(league)).toEqual([{ player_id: 1, revision: 1 }]);
});
