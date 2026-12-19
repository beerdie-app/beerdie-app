// SPEC.md §3.5 "Submitting" and §3.8: a member records a game through the form; it is
// validated against the current rules and stored pending, with the submitter's own
// confirmation. The other three see it under "Waiting for you", and the nav bar counts it.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { submitGame } from "../src/games/service";
import {
  DAY,
  type FetchInit,
  formPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  removePlayer,
  sessionActor,
  T0,
  type TestLeague,
} from "./helpers/league";

// Ada is player 1; Bo, Cy and Di are 2, 3 and 4 (leagueWithPlayers).
const IDS = { Ada: "1", Bo: "2", Cy: "3", Di: "4" } as const;

// The record-a-game form as a browser posts it: A(Ada 4, Bo 3) 7–5 B(Cy 3, Di 2), no
// sinks, unless `fields` says otherwise.
function gameForm(fields: Record<string, string> = {}, cookie?: string): FetchInit {
  return formPost(
    {
      a1: IDS.Ada,
      a1Points: "4",
      a1Sinks: "0",
      a2: IDS.Bo,
      a2Points: "3",
      a2Sinks: "0",
      scoreA: "7",
      b1: IDS.Cy,
      b1Points: "3",
      b1Sinks: "0",
      b2: IDS.Di,
      b2Points: "2",
      b2Sinks: "0",
      scoreB: "5",
      ...fields,
    },
    cookie,
  );
}

function submit(league: TestLeague, cookie: string, fields: Record<string, string> = {}) {
  return league.fetch("/games", gameForm(fields, cookie));
}

function get(league: TestLeague, path: string, cookie: string): Promise<Response> {
  return league.fetch(path, { headers: { Cookie: cookie } });
}

async function expectRedirect(response: Response, location: string) {
  await response.arrayBuffer();
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(location);
}

// The inner HTML of the element with this id, up to its closing tag.
function section(html: string, id: string): string {
  const match = new RegExp(`<section id="${id}">(.*?)</section>`, "s").exec(html);
  if (!match?.[1]) throw new Error(`no section #${id}`);
  return match[1];
}

// The nav bar's count of games waiting for the signed-in player.
function waitingBadge(html: string): string | undefined {
  return /<a href="\/#waiting" data-waiting="(\d+)">\1 waiting<\/a>/.exec(html)?.[1];
}

// The option values in a select, and which one is selected.
function selectOptions(html: string, name: string) {
  const select = new RegExp(`<select name="${name}"[^>]*>(.*?)</select>`, "s").exec(html)?.[1];
  if (select === undefined) throw new Error(`no select ${name}`);
  return [...select.matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)<\/option>/g)].map(
    ([, value, selected, label]) => ({ value, label, selected: selected !== undefined }),
  );
}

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
    "You have 10 games waiting for confirmation. Record another once some are confirmed.",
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

it("pending game appears in the other three's waiting list and badge", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  league.clock.now = Date.UTC(2026, 11, 18, 21, 30);
  await expectRedirect(await submit(league, admin.cookie), "/");
  const line = "Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada · 2026-12-18 21:30 UTC";

  for (const name of ["Bo", "Cy", "Di"] as const) {
    const { cookie } = players[name];
    const home = await (await get(league, "/", cookie)).text();
    expect(section(home, "waiting"), name).toContain(`<li>${line}</li>`);
    expect(section(home, "open"), name).toContain("No other open games.");
    expect(waitingBadge(home), name).toBe("1");
    // On every member page, not only home.
    expect(waitingBadge(await (await get(league, "/players", cookie)).text()), name).toBe("1");
  }

  const home = await (await get(league, "/", admin.cookie)).text();
  expect(section(home, "waiting")).toContain("Nothing is waiting for you.");
  expect(section(home, "open")).toContain(`<li>${line} · waiting for Bo, Cy and Di</li>`);
  expect(home).toContain('<a href="/games/new">Record a game</a>');
  expect(waitingBadge(home)).toBe("0");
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
