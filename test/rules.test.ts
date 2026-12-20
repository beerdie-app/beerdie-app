// SPEC.md §3.6 "Rules settings": admins set the target, win-by and sink rule. Each change
// inserts a new immutable rules row and an audit entry. A game takes the rules in effect
// when it is submitted, and is validated against them.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { changeRules as changeRulesService } from "../src/admin/rules";
import {
  type FetchInit,
  formPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  sessionActor,
  T0,
  type TestLeague,
} from "./helpers/league";

// Ada is player 1; Bo, Cy and Di are 2, 3 and 4 (leagueWithPlayers).
const IDS = { Ada: "1", Bo: "2", Cy: "3", Di: "4" } as const;

// The admin page's rules form as a browser posts it: the defaults unless `fields` says
// otherwise. The points-per-sink box is always sent, empty unless filled in.
function rulesForm(fields: Record<string, string>, cookie: string): FetchInit {
  return formPost(
    { target: "7", winBy: "2", sinkRule: "tally", sinkPoints: "", ...fields },
    cookie,
  );
}

function changeRules(league: TestLeague, cookie: string, fields: Record<string, string>) {
  return league.fetch("/admin/rules", rulesForm(fields, cookie));
}

// The record-a-game form: A(Ada 4, Bo 3) 7–5 B(Cy 3, Di 2), no sinks, unless `fields`
// says otherwise.
function submitGame(league: TestLeague, cookie: string, fields: Record<string, string> = {}) {
  return league.fetch(
    "/games",
    formPost(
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
    ),
  );
}

function get(league: TestLeague, path: string, cookie: string): Promise<Response> {
  return league.fetch(path, { headers: { Cookie: cookie } });
}

async function expectRedirect(response: Response, location: string) {
  await response.arrayBuffer();
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(location);
}

// The audit page's "what" column, newest first.
function auditWhat(html: string): string[] {
  return [...html.matchAll(/<tr><td>.*?<\/td><td>.*?<\/td><td>(.*?)<\/td><\/tr>/g)].map(
    (match) => match[1] ?? "",
  );
}

// The rules form's fields as the admin page fills them in: each input's value and each
// select's selected option.
function rulesFormValues(html: string) {
  const form = /<form method="post" action="\/admin\/rules">(.*?)<\/form>/s.exec(html)?.[1];
  if (form === undefined) throw new Error("no rules form");
  const input = (name: string) => {
    const tag = new RegExp(`<input name="${name}"[^>]*>`).exec(form)?.[0] ?? "";
    return / value="([^"]*)"/.exec(tag)?.[1] ?? "";
  };
  const selected = (name: string) => {
    const select = new RegExp(`<select name="${name}"[^>]*>(.*?)</select>`, "s").exec(form)?.[1];
    return /<option value="([^"]*)" selected="">/.exec(select ?? "")?.[1];
  };
  return {
    target: input("target"),
    winBy: selected("winBy"),
    sinkRule: selected("sinkRule"),
    sinkPoints: input("sinkPoints"),
  };
}

async function counts(league: TestLeague) {
  const [row] = await league.query<{ rules: number; audit: number }>(
    "SELECT (SELECT COUNT(*) FROM rules) AS rules, (SELECT COUNT(*) FROM audit_log) AS audit",
  );
  return row;
}

it("rules change inserts an immutable row and an audit entry", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  const [defaults] = await league.query("SELECT * FROM rules");
  expect(defaults).toEqual({
    id: 1,
    target: 7,
    win_by: 2,
    sink_rule: "tally",
    sink_points: null,
    created_by: 1,
    created_at: T0,
  });

  league.clock.now = T0 + 5 * MINUTE;
  const points = { target: "11", winBy: "1", sinkRule: "points", sinkPoints: "2" };
  await expectRedirect(await changeRules(league, admin.cookie, points), "/admin");
  league.clock.now = T0 + 6 * MINUTE;
  // The points-per-sink box is ignored unless sinks are worth points.
  const endsGame = { target: "7", winBy: "2", sinkRule: "ends_game", sinkPoints: "4" };
  await expectRedirect(await changeRules(league, admin.cookie, endsGame), "/admin");

  // Each change is a new row; the earlier rows stay as they were.
  expect(await league.query("SELECT * FROM rules ORDER BY id")).toEqual([
    defaults,
    {
      id: 2,
      target: 11,
      win_by: 1,
      sink_rule: "points",
      sink_points: 2,
      created_by: 1,
      created_at: T0 + 5 * MINUTE,
    },
    {
      id: 3,
      target: 7,
      win_by: 2,
      sink_rule: "ends_game",
      sink_points: null,
      created_by: 1,
      created_at: T0 + 6 * MINUTE,
    },
  ]);
  expect(await league.query("SELECT * FROM audit_log ORDER BY id")).toEqual([
    {
      id: 1,
      at: T0 + 5 * MINUTE,
      actor_id: 1,
      action: "rules.change",
      target: "rules:2",
      detail: "{}",
    },
    {
      id: 2,
      at: T0 + 6 * MINUTE,
      actor_id: 1,
      action: "rules.change",
      target: "rules:3",
      detail: "{}",
    },
  ]);

  const audit = await get(league, "/admin/audit", admin.cookie);
  expect(audit.status).toBe(200);
  expect(auditWhat(await audit.text())).toEqual([
    "changed the rules to first to 7, win by 2; a sink ends the game",
    "changed the rules to first to 11, win by 1; a sink is worth 2 points",
  ]);

  // The admin page shows the rules in effect, and its form starts from them.
  const page = await (await get(league, "/admin", admin.cookie)).text();
  expect(page).toContain("<p>Current rules: first to 7, win by 2; a sink ends the game.</p>");
  expect(rulesFormValues(page)).toEqual({
    target: "7",
    winBy: "2",
    sinkRule: "ends_game",
    sinkPoints: "",
  });
});

it("the admin page shows the default rules after setup", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  const page = await (await get(league, "/admin", admin.cookie)).text();
  expect(page).toContain("<p>Current rules: first to 7, win by 2; sinks are a tally only.</p>");
  expect(rulesFormValues(page)).toEqual({
    target: "7",
    winBy: "2",
    sinkRule: "tally",
    sinkPoints: "",
  });

  await expectRedirect(
    await changeRules(league, admin.cookie, { sinkRule: "points", sinkPoints: "1" }),
    "/admin",
  );
  const changed = await (await get(league, "/admin", admin.cookie)).text();
  expect(changed).toContain("<p>Current rules: first to 7, win by 2; a sink is worth 1 point.</p>");
  expect(rulesFormValues(changed)).toEqual({
    target: "7",
    winBy: "2",
    sinkRule: "points",
    sinkPoints: "1",
  });
});

it("pending game keeps its rules_id", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  await expectRedirect(await submitGame(league, admin.cookie), "/");

  await expectRedirect(await changeRules(league, admin.cookie, { winBy: "1" }), "/admin");

  expect(await league.query("SELECT id, status, rules_id FROM games")).toEqual([
    { id: 1, status: "pending", rules_id: 1 },
  ]);
  // The next game takes the new rules: 7–6 is a final score under win by 1.
  await expectRedirect(await submitGame(league, admin.cookie, { b2Points: "3", scoreB: "6" }), "/");
  expect(await league.query("SELECT id, status, rules_id FROM games ORDER BY id")).toEqual([
    { id: 1, status: "pending", rules_id: 1 },
    { id: 2, status: "pending", rules_id: 2 },
  ]);
});

it("members cannot change rules", async () => {
  const { league, players } = await leagueWithPlayers(["Bo"]);
  // Bo's invite is in the audit log already.
  const before = await counts(league);
  expect(before).toEqual({ rules: 1, audit: 1 });

  const response = await changeRules(league, players.Bo.cookie, { target: "11" });
  expect(await response.text()).toBe("admins only");
  expect(response.status).toBe(403);

  // The service checks too: for a member, and for an admin whose session ended while the
  // request was under way.
  const refusal = { ok: false, status: 403, error: "admins only" };
  const member = await sessionActor(league, 2);
  const revoked = await sessionActor(league, 1);
  await league.query("DELETE FROM sessions WHERE token_hash = ?", revoked.sessionHash);
  for (const [label, actor] of Object.entries({ member, revoked })) {
    const result = await runInDurableObject(league.stub, (instance, state) =>
      changeRulesService(leagueContext(instance, state), actor, {
        target: 11,
        winBy: 2,
        sinkRule: "tally",
      }),
    );
    expect(result, label).toEqual(refusal);
  }
  expect(await counts(league)).toEqual(before);

  // A live admin session works.
  const live = await sessionActor(league, 1);
  const changed = await runInDurableObject(league.stub, (instance, state) =>
    changeRulesService(leagueContext(instance, state), live, {
      target: 11,
      winBy: 2,
      sinkRule: "tally",
    }),
  );
  expect(changed).toEqual({ ok: true, id: 2 });
});

it("out-of-range settings are rejected", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  const TARGET = "The target must be a whole number from 1 to 21.";
  const WIN_BY = "Win by must be 1 or 2.";
  const SINK_RULE = "Choose a sink rule.";
  const SINK_POINTS = "A sink must be worth a whole number of points from 1 to 5.";
  const cases: [Record<string, string>, string, string][] = [
    [{ target: "0" }, "target", TARGET],
    [{ target: "22" }, "target", TARGET],
    [{ target: "7.5" }, "target", TARGET],
    [{ target: "-7" }, "target", TARGET],
    [{ target: "abc" }, "target", TARGET],
    [{ target: "" }, "target", TARGET],
    [{ winBy: "0" }, "winBy", WIN_BY],
    [{ winBy: "3" }, "winBy", WIN_BY],
    [{ winBy: "" }, "winBy", WIN_BY],
    [{ sinkRule: "bogus" }, "sinkRule", SINK_RULE],
    [{ sinkRule: "" }, "sinkRule", SINK_RULE],
    [{ sinkRule: "points", sinkPoints: "0" }, "sinkPoints", SINK_POINTS],
    [{ sinkRule: "points", sinkPoints: "6" }, "sinkPoints", SINK_POINTS],
    [{ sinkRule: "points", sinkPoints: "2.5" }, "sinkPoints", SINK_POINTS],
    [{ sinkRule: "points", sinkPoints: "" }, "sinkPoints", SINK_POINTS],
  ];
  for (const [fields, field, message] of cases) {
    const label = JSON.stringify(fields);
    const response = await changeRules(league, admin.cookie, fields);
    const html = await response.text();
    expect(response.status, label).toBe(400);
    expect(html, label).toContain(`<strong id="${field}-error">${message}</strong>`);
    expect(html, label).toMatch(
      new RegExp(`name="${field}" [^>]*aria-invalid="true" aria-describedby="${field}-error"`),
    );
  }

  // A field missing from the post is refused like an empty one.
  const missing = await league.fetch(
    "/admin/rules",
    formPost({ winBy: "2", sinkRule: "tally" }, admin.cookie),
  );
  expect(missing.status).toBe(400);
  expect(await missing.text()).toContain(`<strong id="target-error">${TARGET}</strong>`);

  // Every error at once, and what was entered is kept.
  const all = await changeRules(league, admin.cookie, {
    target: "99",
    winBy: "5",
    sinkRule: "nope",
  });
  expect(all.status).toBe(400);
  const html = await all.text();
  for (const [field, message] of [
    ["target", TARGET],
    ["winBy", WIN_BY],
    ["sinkRule", SINK_RULE],
  ]) {
    expect(html, field).toContain(`<strong id="${field}-error">${message}</strong>`);
  }
  expect(rulesFormValues(html).target).toBe("99");

  expect(await counts(league)).toEqual({ rules: 1, audit: 0 });
});

it("unchanged rules are refused", async () => {
  const { league, admin } = await leagueWithPlayers([]);

  const response = await changeRules(league, admin.cookie, {});
  expect(response.status).toBe(409);
  expect(await response.text()).toContain(
    '<p role="alert">Those are the rules already: nothing changed.</p>',
  );
  expect(await counts(league)).toEqual({ rules: 1, audit: 0 });

  // Points per sink is part of the rules only when sinks are worth points.
  await expectRedirect(
    await changeRules(league, admin.cookie, { sinkRule: "points", sinkPoints: "2" }),
    "/admin",
  );
  const same = await changeRules(league, admin.cookie, { sinkRule: "points", sinkPoints: "2" });
  await same.arrayBuffer();
  expect(same.status).toBe(409);
  await expectRedirect(
    await changeRules(league, admin.cookie, { sinkRule: "points", sinkPoints: "3" }),
    "/admin",
  );
  expect(await counts(league)).toEqual({ rules: 3, audit: 2 });
});

interface RuleCase {
  rule: string;
  settings: Record<string, string>;
  game: Record<string, string>;
  winner: "A" | "B";
}

it.each<RuleCase>([
  {
    rule: "win by 1",
    settings: { winBy: "1" },
    // 7–6
    game: { b2Points: "3", scoreB: "6" },
    winner: "A",
  },
  {
    rule: "sinks worth 3 points",
    settings: { sinkRule: "points", sinkPoints: "3" },
    // 9–5, with Ada's sink making the last 3 points.
    game: { a1Points: "6", a1Sinks: "1", scoreA: "9" },
    winner: "A",
  },
  {
    rule: "a sink ends the game",
    settings: { sinkRule: "ends_game" },
    // 3–6, until Bo's sink won it for team A.
    game: {
      a1Points: "2",
      a2Points: "1",
      a2Sinks: "1",
      scoreA: "3",
      b1Points: "4",
      b2Points: "2",
      scoreB: "6",
    },
    winner: "A",
  },
])(
  "a game invalid under the defaults is accepted once $rule is set",
  async ({ settings, game, winner }) => {
    const { league, admin } = await leagueWithPlayers(["Bo", "Cy", "Di"]);

    const refused = await submitGame(league, admin.cookie, game);
    await refused.arrayBuffer();
    expect(refused.status).toBe(400);
    expect(await league.query("SELECT id FROM games")).toEqual([]);

    await expectRedirect(await changeRules(league, admin.cookie, settings), "/admin");
    await expectRedirect(await submitGame(league, admin.cookie, game), "/");
    expect(await league.query("SELECT id, rules_id, winner FROM games")).toEqual([
      { id: 1, rules_id: 2, winner },
    ]);
  },
);

it("the record-a-game form states the current rules", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  const form = async () => (await get(league, "/games/new", admin.cookie)).text();

  // Hono escapes the apostrophes.
  expect(await form()).toContain(
    "<p>First to 7, win by 2. Sinks are a tally only: they don&#39;t change the score.</p>",
  );

  await expectRedirect(
    await changeRules(league, admin.cookie, { target: "11", sinkRule: "points", sinkPoints: "3" }),
    "/admin",
  );
  expect(await form()).toContain(
    "<p>First to 11, win by 2. A sink is worth 3 points: count them in the player&#39;s points.</p>",
  );

  await expectRedirect(
    await changeRules(league, admin.cookie, { winBy: "1", sinkRule: "ends_game" }),
    "/admin",
  );
  expect(await form()).toContain(
    "<p>First to 7, win by 1. A sink ends the game: the team that makes it wins, whatever the score. Enter the score as it stood when the sink was made.</p>",
  );
});
