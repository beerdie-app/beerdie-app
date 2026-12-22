// The game forms and pages as a browser sees them (SPEC.md §3.5, §3.8): what the tests of
// recording and of the game lifecycle post, and how they read the pages back.
import { expect } from "vitest";
import { DAY, type FetchInit, formPost, MINUTE, T0, type TestLeague } from "./league";

// Ada is player 1; Bo, Cy and Di are 2, 3 and 4 (leagueWithPlayers).
export const IDS = { Ada: "1", Bo: "2", Cy: "3", Di: "4" } as const;

// The record-a-game form as a browser posts it: A(Ada 4, Bo 3) 7–5 B(Cy 3, Di 2), no
// sinks, unless `fields` says otherwise.
export function gameForm(fields: Record<string, string> = {}, cookie?: string): FetchInit {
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

export function submit(league: TestLeague, cookie: string, fields: Record<string, string> = {}) {
  return league.fetch("/games", gameForm(fields, cookie));
}

// The game page's forms, as a browser posts them. The confirm and reject forms carry the
// revision the page showed.
export function confirm(league: TestLeague, cookie: string, gameId: number, revision: number) {
  return league.fetch(`/games/${gameId}/confirm`, formPost({ revision: String(revision) }, cookie));
}

export function reject(
  league: TestLeague,
  cookie: string,
  gameId: number,
  revision: number,
  reason = "",
) {
  return league.fetch(
    `/games/${gameId}/reject`,
    formPost({ revision: String(revision), reason }, cookie),
  );
}

export function withdraw(league: TestLeague, cookie: string, gameId: number) {
  return league.fetch(`/games/${gameId}/withdraw`, formPost({}, cookie));
}

// The void form an admin sees on a confirmed game's page (S12), with its required reason.
export function voidGame(league: TestLeague, cookie: string, gameId: number, reason: string) {
  return league.fetch(`/games/${gameId}/void`, formPost({ reason }, cookie));
}

// The edit form, as a browser posts it, with the revision it showed.
export function edit(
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

export function get(league: TestLeague, path: string, cookie: string): Promise<Response> {
  return league.fetch(path, { headers: { Cookie: cookie } });
}

export async function expectRedirect(response: Response, location: string) {
  await response.arrayBuffer();
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(location);
}

// The inner HTML of the section with this id.
export function section(html: string, id: string): string {
  const match = new RegExp(`<section id="${id}">(.*?)</section>`, "s").exec(html);
  if (!match?.[1]) throw new Error(`no section #${id}`);
  return match[1];
}

// The nav bar's count of games waiting for the signed-in player.
export function waitingBadge(html: string): string | undefined {
  return /<a href="\/#waiting" data-waiting="(\d+)">\1 waiting<\/a>/.exec(html)?.[1];
}

// The option values in a select, and which one is selected.
export function selectOptions(html: string, name: string) {
  const select = new RegExp(`<select name="${name}"[^>]*>(.*?)</select>`, "s").exec(html)?.[1];
  if (select === undefined) throw new Error(`no select ${name}`);
  return [...select.matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)<\/option>/g)].map(
    ([, value, selected, label]) => ({ value, label, selected: selected !== undefined }),
  );
}

// The body of the table with this id, cell by cell. Cells come back as their inner HTML,
// unstripped, so markup turning up where plain text belongs fails a comparison.
export function tableRows(html: string, id: string): string[][] {
  const table = new RegExp(`<table id="${id}">(.*?)</table>`, "s").exec(html)?.[1];
  if (table === undefined) throw new Error(`no table #${id}`);
  const body = /<tbody>(.*?)<\/tbody>/s.exec(table)?.[1] ?? "";
  return [...body.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, row]) =>
    [...(row ?? "").matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/gs)].map(([, cell]) => cell ?? ""),
  );
}

// The column headings of the table with this id: each one's text, or its abbreviation's.
export function tableHeadings(html: string, id: string): string[] {
  const head = new RegExp(`<table id="${id}">.*?<thead>(.*?)</thead>`, "s").exec(html)?.[1] ?? "";
  return [...head.matchAll(/<th[^>]*>(.*?)<\/th>/gs)].map(
    ([, cell = ""]) => /^<abbr title="[^"]*">([^<]*)<\/abbr>$/.exec(cell)?.[1] ?? cell,
  );
}

// A player's name as the standings and pairs tables, and a player page's partners and
// opponents, show it (S11): a link to their page in the period shown, a season id or "all".
export function playerLink(id: number, name: string, season: number | "all" = 1): string {
  return `<a href="/players/${id}?season=${season}">${name}</a>`;
}

// Confirmed games written straight into the database, as an import (S15) writes them:
// each among four of players 1..`players`, played (and confirmed) a minute apart, all
// before T0, in the current season, unless `options` says otherwise for the game at each
// index. Returns their ids.
export function seedConfirmedGames(
  sql: SqlStorage,
  games: number,
  players: number,
  options: {
    playedAt?: (index: number) => number;
    confirmedAt?: (index: number) => number;
    season?: (index: number) => number;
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
    const at = options.playedAt?.(index) ?? T0 - (games - index) * MINUTE;
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO games (status, revision, submitted_by, season_id, rules_id, played_at,
           updated_at, expires_at, score_a, score_b, winner, confirmed_at)
         VALUES ('confirmed', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        lineup[0] ?? 0,
        options.season?.(index) ?? season,
        rules,
        at,
        at,
        at + 7 * DAY,
        scoreA,
        scoreB,
        winner,
        options.confirmedAt?.(index) ?? at,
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
