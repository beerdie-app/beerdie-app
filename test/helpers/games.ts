// The game forms and pages as a browser sees them (SPEC.md §3.5, §3.8): what the tests of
// recording and of the game lifecycle post, and how they read the pages back.
import { expect } from "vitest";
import { type FetchInit, formPost, type TestLeague } from "./league";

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
