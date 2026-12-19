// SPEC.md §3.6 and §5 "Validation": the pure score validator, table-driven. The common
// checks (players, ranges, sums) and the tally rule; points and ends-game arrive in S7.
import { describe, expect, it } from "vitest";
import {
  type GameInput,
  type Rules,
  type Slot,
  type SlotInput,
  validateGame,
} from "../src/games/validate";

const WIN_BY_2: Rules = { target: 7, winBy: 2, sinkRule: "tally" };
const WIN_BY_1: Rules = { target: 7, winBy: 1, sinkRule: "tally" };

// Ada (1) and Bo (2) against Cy (3) and Di (4), all active; Ada submits.
const PARTICIPANTS = { submitterId: 1, activeIds: new Set([1, 2, 3, 4]) };

// A game with each team's points all on its first player, unless `slots` says otherwise.
function game(
  scoreA: number,
  scoreB: number,
  slots: Partial<Record<Slot, Partial<SlotInput>>> = {},
) {
  const input: GameInput = {
    scoreA,
    scoreB,
    slots: {
      a1: { playerId: 1, points: scoreA, sinks: 0, ...slots.a1 },
      a2: { playerId: 2, points: 0, sinks: 0, ...slots.a2 },
      b1: { playerId: 3, points: scoreB, sinks: 0, ...slots.b1 },
      b2: { playerId: 4, points: 0, sinks: 0, ...slots.b2 },
    },
  };
  return input;
}

function notFinal(scoreA: number, scoreB: number, rules: Rules) {
  return {
    ok: false,
    errors: [
      {
        field: "score",
        message: `${scoreA}–${scoreB} can't be a final score: first to ${rules.target}, win by ${rules.winBy}.`,
      },
    ],
  };
}

describe("win by 2, target 7", () => {
  it.each([
    [7, 5, "A"],
    [7, 0, "A"],
    [8, 6, "A"],
    [12, 10, "A"],
    [5, 7, "B"],
    [10, 12, "B"],
  ] as const)("%i–%i is valid and team %s wins", (a, b, winner) => {
    expect(validateGame(game(a, b), WIN_BY_2, PARTICIPANTS)).toEqual({ ok: true, winner });
  });

  it.each([
    [7, 6],
    [9, 6],
    [6, 4],
    [6, 9],
  ])("%i–%i is invalid", (a, b) => {
    expect(validateGame(game(a, b), WIN_BY_2, PARTICIPANTS)).toEqual(notFinal(a, b, WIN_BY_2));
  });

  it("7–7 is invalid: a game can't end in a tie", () => {
    expect(validateGame(game(7, 7), WIN_BY_2, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "score", message: "A game can't end in a tie." }],
    });
  });

  it("100–5 is invalid: scores go up to 99", () => {
    // The points are 100 as well, so they are out of range too.
    expect(validateGame(game(100, 5), WIN_BY_2, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [
        { field: "a1Points", message: "Points must be a whole number from 0 to 99." },
        { field: "scoreA", message: "The score must be a whole number from 0 to 99." },
      ],
    });
  });
});

describe("win by 1, target 7", () => {
  it("7–6 is valid", () => {
    expect(validateGame(game(7, 6), WIN_BY_1, PARTICIPANTS)).toEqual({ ok: true, winner: "A" });
  });

  it.each([
    [8, 6],
    // 7–7 can never happen: 7–6 already ended the game.
    [8, 7],
  ])("%i–%i is invalid", (a, b) => {
    expect(validateGame(game(a, b), WIN_BY_1, PARTICIPANTS)).toEqual(notFinal(a, b, WIN_BY_1));
  });
});

describe("win by 2, target 1", () => {
  const rules: Rules = { target: 1, winBy: 2, sinkRule: "tally" };

  it("2–0 is valid", () => {
    expect(validateGame(game(2, 0), rules, PARTICIPANTS)).toEqual({ ok: true, winner: "A" });
  });

  it("1–0 is invalid: still win by 2", () => {
    expect(validateGame(game(1, 0), rules, PARTICIPANTS)).toEqual(notFinal(1, 0, rules));
  });
});

it("tally mode ignores sinks", () => {
  const sinks = { a1: { sinks: 9 }, a2: { sinks: 3 }, b1: { sinks: 0 }, b2: { sinks: 9 } };
  const scores: [number, number][] = [
    [7, 5],
    [8, 6],
    [5, 7],
    [7, 6],
    [9, 6],
    [3, 6],
  ];
  for (const [a, b] of scores) {
    const label = `${a}–${b}`;
    expect(validateGame(game(a, b, sinks), WIN_BY_2, PARTICIPANTS), label).toEqual(
      validateGame(game(a, b), WIN_BY_2, PARTICIPANTS),
    );
  }
});

it("points must sum to team score", () => {
  expect(
    validateGame(
      game(7, 5, { a1: { points: 4 }, a2: { points: 2 }, b1: { points: 3 }, b2: { points: 2 } }),
      WIN_BY_2,
      PARTICIPANTS,
    ),
  ).toEqual({
    ok: false,
    errors: [{ field: "scoreA", message: "Team A's points add up to 6, not 7." }],
  });
  expect(validateGame(game(7, 5, { b2: { points: 1 } }), WIN_BY_2, PARTICIPANTS)).toEqual({
    ok: false,
    errors: [{ field: "scoreB", message: "Team B's points add up to 6, not 5." }],
  });
  expect(
    validateGame(
      game(7, 5, { a1: { points: 4 }, a2: { points: 3 }, b1: { points: 3 }, b2: { points: 2 } }),
      WIN_BY_2,
      PARTICIPANTS,
    ),
  ).toEqual({ ok: true, winner: "A" });
});

describe("rejects duplicate players, non-participant submitter and removed players", () => {
  it("a duplicate player", () => {
    expect(validateGame(game(7, 5, { b2: { playerId: 1 } }), WIN_BY_2, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "b2", message: "This player is already in the game." }],
    });
  });

  it("fewer than 4 players", () => {
    expect(validateGame(game(7, 5, { a2: { playerId: null } }), WIN_BY_2, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "a2", message: "Choose a player." }],
    });
  });

  it("a submitter who isn't a participant", () => {
    const participants = { submitterId: 5, activeIds: new Set([1, 2, 3, 4, 5]) };
    expect(validateGame(game(7, 5), WIN_BY_2, participants)).toEqual({
      ok: false,
      errors: [{ field: "players", message: "You must be one of the four players." }],
    });
  });

  it("a removed player, or an id that is no player's", () => {
    const participants = { submitterId: 1, activeIds: new Set([1, 2, 3]) };
    expect(validateGame(game(7, 5), WIN_BY_2, participants)).toEqual({
      ok: false,
      errors: [{ field: "b2", message: "Choose an active player." }],
    });
    expect(validateGame(game(7, 5, { b2: { playerId: 99 } }), WIN_BY_2, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "b2", message: "Choose an active player." }],
    });
  });
});

it("scores, points and sinks must be whole numbers in range", () => {
  const points = "Points must be a whole number from 0 to 99.";
  const sinks = "Sinks must be a whole number from 0 to 9.";
  const score = "The score must be a whole number from 0 to 99.";
  expect(
    validateGame(
      {
        scoreA: Number.NaN,
        scoreB: -1,
        slots: {
          a1: { playerId: 1, points: 1.5, sinks: 10 },
          a2: { playerId: 2, points: -1, sinks: -1 },
          b1: { playerId: 3, points: Number.NaN, sinks: 0.5 },
          b2: { playerId: 4, points: 99, sinks: Number.NaN },
        },
      },
      WIN_BY_2,
      PARTICIPANTS,
    ),
  ).toEqual({
    ok: false,
    errors: [
      { field: "a1Points", message: points },
      { field: "a1Sinks", message: sinks },
      { field: "a2Points", message: points },
      { field: "a2Sinks", message: sinks },
      { field: "b1Points", message: points },
      { field: "b1Sinks", message: sinks },
      { field: "b2Sinks", message: sinks },
      { field: "scoreA", message: score },
      { field: "scoreB", message: score },
    ],
  });
  // The ends of each range are allowed: 99–97 is a long deuce game, won by 2.
  expect(
    validateGame(
      game(99, 97, { a1: { points: 99, sinks: 9 }, b1: { points: 97, sinks: 0 } }),
      WIN_BY_2,
      PARTICIPANTS,
    ),
  ).toEqual({ ok: true, winner: "A" });
  expect(validateGame(game(7, 0, { a1: { sinks: 9 } }), WIN_BY_2, PARTICIPANTS)).toEqual({
    ok: true,
    winner: "A",
  });
});
