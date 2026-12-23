// Import during setup (SPEC.md §3.9, S15): an export written out by hand, every row as the
// app writes it, and the import as public/app.js runs it. Written here rather than built
// from src/export, so the tests don't check the importer against the exporter's own idea
// of a file.
import { expect } from "vitest";
import {
  DAY,
  type FetchInit,
  jsonPost,
  MINUTE,
  ORIGIN,
  sessionTokenOf,
  T0,
  type TestLeague,
} from "./league";
import {
  type CreationOptionsJSON,
  type RegistrationResponseJSON,
  SoftAuthenticator,
} from "./soft-authenticator";

const HOUR = 60 * MINUTE;
const TTL = 7 * DAY;

export type Row = Record<string, string | number | null>;

export interface ExportFile {
  format?: unknown;
  version?: unknown;
  exported_at?: unknown;
  players: Row[];
  rules: Row[];
  seasons: Row[];
  games: Row[];
  game_players: Row[];
  confirmations: Row[];
  audit_log: Row[];
  [key: string]: unknown;
}

function game(fields: Row & { id: number; updated_at: number }): Row {
  return {
    status: "confirmed",
    revision: 1,
    submitted_by: 1,
    season_id: 1,
    rules_id: 1,
    played_at: fields.updated_at,
    expires_at: fields.updated_at + TTL,
    score_a: 7,
    score_b: 5,
    winner: "A",
    dispute_by: null,
    dispute_reason: null,
    confirmed_at: null,
    voided_by: null,
    voided_at: null,
    void_reason: null,
    ...fields,
  };
}

// Four players for a game: A(first two) against B(last two), with points that add up.
function lineup(gameId: number, ids: readonly number[], scores: readonly [number, number]): Row[] {
  return ids.map((playerId, slot) => {
    const score = slot < 2 ? scores[0] : scores[1];
    return {
      game_id: gameId,
      player_id: playerId,
      team: slot < 2 ? "A" : "B",
      points: slot % 2 === 0 ? Math.ceil(score / 2) : Math.floor(score / 2),
      sinks: 0,
    };
  });
}

function confirmations(gameId: number, entries: readonly (readonly [number, number, number])[]) {
  return entries.map(([playerId, revision, at]) => ({
    game_id: gameId,
    player_id: playerId,
    revision,
    confirmed_at: at,
  }));
}

// A league as an export holds it, every timestamp before T0: Ada (admin), Bo, Cy and Di
// active, and player 5 removed and anonymized. Two rules (the second with points per
// sink) and two seasons. A game of every status: 1 confirmed, 2 voided after an edit,
// 3 withdrawn after a dispute, 4 expired, 5 disputed and 6 pending at its second
// revision, both still open at T0. An audit row of every action the app writes.
export function validExport(): ExportFile {
  const start = T0 - 30 * DAY;
  return {
    format: "beerdie-export",
    version: 1,
    exported_at: T0 - MINUTE,
    players: [
      ...(
        [
          [1, "Ada", "ada", 1],
          [2, "Bo", "bo", 0],
          [3, "Cy", "cy", 0],
          [4, "Di", "di", 0],
        ] as const
      ).map(
        ([id, name, key, admin]): Row => ({
          id,
          display_name: name,
          display_name_key: key,
          is_admin: admin,
          status: "active",
          anonymized: 0,
          created_at: start + id * MINUTE,
          removed_at: null,
        }),
      ),
      {
        id: 5,
        display_name: "Former player 5",
        display_name_key: "former player 5",
        is_admin: 0,
        status: "removed",
        anonymized: 1,
        created_at: start + 5 * MINUTE,
        removed_at: T0 - 2 * DAY,
      },
    ],
    rules: [
      {
        id: 1,
        target: 7,
        win_by: 2,
        sink_rule: "tally",
        sink_points: null,
        created_by: 1,
        created_at: start,
      },
      {
        id: 2,
        target: 7,
        win_by: 1,
        sink_rule: "points",
        sink_points: 2,
        created_by: 1,
        created_at: T0 - 3 * DAY,
      },
    ],
    seasons: [
      { id: 1, name: "Season 1", started_at: start, started_by: 1 },
      { id: 2, name: "Spring 2027", started_at: T0 - 3 * DAY, started_by: 1 },
    ],
    games: [
      game({ id: 1, updated_at: T0 - 20 * DAY, confirmed_at: T0 - 20 * DAY + HOUR }),
      game({
        id: 2,
        status: "voided",
        revision: 2,
        played_at: T0 - 19 * DAY,
        updated_at: T0 - 18 * DAY,
        score_a: 8,
        score_b: 6,
        confirmed_at: T0 - 18 * DAY + HOUR,
        voided_by: 1,
        voided_at: T0 - 10 * DAY,
        void_reason: "Entered twice",
      }),
      game({
        id: 3,
        status: "withdrawn",
        submitted_by: 2,
        updated_at: T0 - 15 * DAY,
        dispute_by: 3,
        dispute_reason: "Wrong score",
      }),
      game({ id: 4, status: "expired", season_id: 2, rules_id: 2, updated_at: T0 - 9 * DAY }),
      game({
        id: 5,
        status: "disputed",
        season_id: 2,
        rules_id: 2,
        updated_at: T0 - DAY,
        dispute_by: 3,
        dispute_reason: "It was 7–6",
      }),
      game({
        id: 6,
        status: "pending",
        revision: 2,
        season_id: 2,
        rules_id: 2,
        played_at: T0 - 2 * HOUR,
        updated_at: T0 - HOUR,
      }),
    ],
    game_players: [
      ...lineup(1, [1, 2, 3, 5], [7, 5]),
      ...lineup(2, [1, 2, 3, 4], [8, 6]),
      ...lineup(3, [2, 1, 3, 4], [7, 5]),
      ...lineup(4, [1, 2, 3, 4], [7, 5]),
      ...lineup(5, [1, 2, 3, 4], [7, 5]),
      ...lineup(6, [1, 2, 3, 4], [7, 5]),
    ].sort(
      (a, b) => Number(a.game_id) - Number(b.game_id) || Number(a.player_id) - Number(b.player_id),
    ),
    confirmations: [
      ...confirmations(
        1,
        [1, 2, 3, 5].map((id) => [id, 1, T0 - 20 * DAY + id * MINUTE] as const),
      ),
      ...confirmations(
        2,
        [1, 2, 3, 4].map((id) => [id, 2, T0 - 18 * DAY + id * MINUTE] as const),
      ),
      ...confirmations(3, [[2, 1, T0 - 15 * DAY]]),
      ...confirmations(4, [[1, 1, T0 - 9 * DAY]]),
      ...confirmations(5, [
        [1, 1, T0 - DAY],
        [2, 1, T0 - DAY + MINUTE],
      ]),
      ...confirmations(6, [
        [1, 2, T0 - HOUR],
        [3, 2, T0 - HOUR + MINUTE],
      ]),
    ],
    audit_log: [
      [1, "invite.create", 1, "invite:1", "{}"],
      [2, "invite.create", 1, "invite:2", "{}"],
      [3, "invite.revoke", 1, "invite:2", "{}"],
      [4, "player.promote", 1, "player:2", "{}"],
      [5, "player.demote", 1, "player:2", "{}"],
      [6, "invite.create", 1, "invite:3", "{}"],
      [7, "player.reenrolled", 3, "player:3", "{}"],
      [8, "player.remove", 1, "player:5", '{"anonymized":false}'],
      [9, "player.anonymize", 1, "player:5", "{}"],
      [10, "admin.recover", null, "player:1", "{}"],
      [11, "rules.change", 1, "rules:2", "{}"],
      [12, "season.start", 1, "season:2", "{}"],
      [13, "game.void", 1, "game:2", "{}"],
    ].map(([id, action, actor, target, detail]) => ({
      id,
      at: start + Number(id) * DAY,
      actor_id: actor,
      action,
      target,
      detail,
    })) as Row[],
  };
}

// The tables an import writes, and those setup writes besides: all empty until one
// finishes. meta holds only what the instance's first start wrote.
const LEAGUE_TABLES = [
  "players",
  "passkeys",
  "sessions",
  "challenges",
  "invites",
  "rate_limits",
  "rules",
  "seasons",
  "games",
  "game_players",
  "confirmations",
  "audit_log",
  "setup_tokens",
  "stats_cache",
  "history_cache",
];

export async function expectEmpty(league: TestLeague, label = ""): Promise<void> {
  for (const table of LEAGUE_TABLES) {
    const [{ rows } = { rows: -1 }] = await league.query<{ rows: number }>(
      `SELECT COUNT(*) AS rows FROM ${table}`,
    );
    expect(rows, `${label} ${table}`).toBe(0);
  }
  const meta = await league.query<{ key: string }>("SELECT key FROM meta ORDER BY key");
  expect(
    meta.map(({ key }) => key),
    label,
  ).toEqual(["created_at", "instance_id"]);
  expect((await league.fetch("/setup")).status, label).toBe(200);
}

// What public/app.js posts from the import form: the fields, with the file parsed.
export function startImport(
  league: TestLeague,
  token: string,
  file: unknown,
  displayName = "Ada",
  init: FetchInit = {},
): Promise<Response> {
  return league.fetch("/setup/import/options", jsonPost({ token, displayName, file }, init));
}

export interface Imported {
  response: Response;
  // The Cookie request header that carries the session, or "__Host-bd_session=" if none.
  cookie: string;
  options: CreationOptionsJSON;
  credential: RegistrationResponseJSON;
  authenticator: SoftAuthenticator;
}

// The whole import, as public/app.js runs it: the options, the passkey, then the credential
// with the file again. `finishWith` is the file the second step sends, if not the same.
export async function importLeague(
  league: TestLeague,
  {
    token,
    file,
    displayName = "Ada",
    authenticator = new SoftAuthenticator(),
    finishWith = file,
  }: {
    token: string;
    file: unknown;
    displayName?: string;
    authenticator?: SoftAuthenticator;
    finishWith?: unknown;
  },
): Promise<Imported> {
  const started = await startImport(league, token, file, displayName);
  if (started.status !== 200) {
    throw new Error(`import options: ${started.status} ${await started.text()}`);
  }
  const options = await started.json<CreationOptionsJSON>();
  const credential = await authenticator.register(options, { origin: ORIGIN });
  const response = await league.fetch(
    "/setup/import/register",
    jsonPost({ credential, file: finishWith }),
  );
  return {
    response,
    cookie: `__Host-bd_session=${sessionTokenOf(response)}`,
    options,
    credential,
    authenticator,
  };
}
