// SPEC.md §3.6 and §5 "Validation": the pure score validator, table-driven. The common
// checks (players, ranges, sums), and the rule for each sink setting: tally, points and
// ends-game.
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

describe("points mode, N = 3, win by 2, target 7", () => {
  const rules: Rules = { target: 7, winBy: 2, sinkRule: "points", sinkPoints: 3 };

  it("a player with 2 points and 1 sink is invalid", () => {
    expect(
      validateGame(
        game(7, 5, { b1: { points: 3 }, b2: { points: 2, sinks: 1 } }),
        rules,
        PARTICIPANTS,
      ),
    ).toEqual({
      ok: false,
      errors: [
        { field: "b2Points", message: "1 sink is worth 3 points, so points must be at least 3." },
      ],
    });
    expect(
      validateGame(
        game(7, 5, { a1: { points: 5, sinks: 2 }, a2: { points: 2 } }),
        rules,
        PARTICIPANTS,
      ),
    ).toEqual({
      ok: false,
      errors: [
        { field: "a1Points", message: "2 sinks are worth 6 points, so points must be at least 6." },
      ],
    });
  });

  it("9–5 with a sink on the winning team is valid", () => {
    expect(validateGame(game(9, 5, { a1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: true,
      winner: "A",
    });
    expect(
      validateGame(
        game(5, 9, { b1: { points: 6 }, b2: { points: 3, sinks: 1 } }),
        rules,
        PARTICIPANTS,
      ),
    ).toEqual({ ok: true, winner: "B" });
  });

  it("9–5 without a sink is invalid", () => {
    const message =
      "9–5 can't be a final score: first to 7, win by 2, and a sink is worth 3 points.";
    expect(validateGame(game(9, 5), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "score", message }],
    });
    // A sink by the losing team didn't end it either.
    expect(validateGame(game(9, 5, { b1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "score", message }],
    });
  });

  it("10–5 with a sink is invalid", () => {
    expect(validateGame(game(10, 5, { a1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [
        {
          field: "score",
          message:
            "10–5 can't be a final score: first to 7, win by 2, and a sink is worth 3 points.",
        },
      ],
    });
  });

  it("a game ended by a point is valid with or without sinks", () => {
    expect(validateGame(game(7, 5), rules, PARTICIPANTS)).toEqual({ ok: true, winner: "A" });
    expect(validateGame(game(7, 5, { a1: { sinks: 2 } }), rules, PARTICIPANTS)).toEqual({
      ok: true,
      winner: "A",
    });
  });

  it("7–7 is invalid: a game can't end in a tie", () => {
    expect(validateGame(game(7, 7, { a1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "score", message: "A game can't end in a tie." }],
    });
  });
});

// The formula in SPEC.md §3.6 looks only at the score before the last one. Changed after
// S7's review (2026-12-19): how each team made its score matters too, since a sink jumps
// by N and can jump out of play (the security review's two cases).
describe("points mode: every score before the last must be in play", () => {
  it("16–14 is invalid when team A's points are all sinks: the game was over at 12–14", () => {
    const rules: Rules = { target: 7, winBy: 2, sinkRule: "points", sinkPoints: 4 };
    const allSinks = { a1: { points: 8, sinks: 2 }, a2: { points: 8, sinks: 2 } };
    expect(validateGame(game(16, 14, allSinks), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [
        {
          field: "score",
          message:
            "16–14 can't be a final score: first to 7, win by 2, and a sink is worth 4 points.",
        },
      ],
    });
    // With one sink made early (4–0) and plain points after it, 16–14 is an ordinary deuce
    // win from 15–14.
    const oneSink = { a1: { points: 12, sinks: 1 }, a2: { points: 4 } };
    expect(validateGame(game(16, 14, oneSink), rules, PARTICIPANTS)).toEqual({
      ok: true,
      winner: "A",
    });
  });

  it("12–10 is invalid when team B's 10 is two 5-point sinks", () => {
    // B's second sink took it from 5 to 10. Before it, B at 5 was still in play only with
    // A at 6 or less; after it, B at 10 was in play only with A at 9 to 11.
    const rules: Rules = { target: 7, winBy: 2, sinkRule: "points", sinkPoints: 5 };
    expect(
      validateGame(game(12, 10, { b1: { points: 10, sinks: 2 } }), rules, PARTICIPANTS),
    ).toEqual({
      ok: false,
      errors: [
        {
          field: "score",
          message:
            "12–10 can't be a final score: first to 7, win by 2, and a sink is worth 5 points.",
        },
      ],
    });
    // With B's 10 all plain points, 12–10 is an ordinary deuce game.
    expect(validateGame(game(12, 10), rules, PARTICIPANTS)).toEqual({ ok: true, winner: "A" });
  });

  it("a 2-point sink can win from deuce", () => {
    // 7–7, then A's sink: 9–7.
    const rules: Rules = { target: 7, winBy: 2, sinkRule: "points", sinkPoints: 2 };
    expect(validateGame(game(9, 7, { a1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: true,
      winner: "A",
    });
    // Without the sink, 9–7 needs 8–7 first, which is still in play: valid too.
    expect(validateGame(game(9, 7), rules, PARTICIPANTS)).toEqual({ ok: true, winner: "A" });
  });
});

describe("ends-game mode, win by 2, target 7", () => {
  const rules: Rules = { target: 7, winBy: 2, sinkRule: "ends_game" };
  const ONE_SINK = "A sink ends the game, so a game has at most one.";

  it("3–6 with one sink by team A is valid, and A is the winner", () => {
    expect(validateGame(game(3, 6, { a2: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: true,
      winner: "A",
    });
  });

  it("6–6 with one sink is valid", () => {
    expect(validateGame(game(6, 6, { b1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: true,
      winner: "B",
    });
  });

  it("7–5 with a sink by the leader is invalid: the game was already over", () => {
    expect(validateGame(game(7, 5, { a1: { sinks: 1 } }), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [
        {
          field: "score",
          message: "The game was already over at 7–5, so a sink can't have ended it.",
        },
      ],
    });
  });

  it("one sink by each team is invalid", () => {
    expect(
      validateGame(game(3, 4, { a1: { sinks: 1 }, b1: { sinks: 1 } }), rules, PARTICIPANTS),
    ).toEqual({ ok: false, errors: [{ field: "sinks", message: ONE_SINK }] });
  });

  it("two sinks by the same team are invalid", () => {
    expect(
      validateGame(game(3, 4, { a1: { sinks: 1 }, a2: { sinks: 1 } }), rules, PARTICIPANTS),
    ).toEqual({ ok: false, errors: [{ field: "sinks", message: ONE_SINK }] });
    expect(validateGame(game(3, 4, { b2: { sinks: 2 } }), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "sinks", message: ONE_SINK }],
    });
  });

  it("no sinks falls back to the tally rule", () => {
    const scores: [number, number][] = [
      [7, 5],
      [8, 6],
      [5, 7],
      [7, 6],
      [9, 6],
      [3, 6],
      [7, 7],
    ];
    for (const [a, b] of scores) {
      expect(validateGame(game(a, b), rules, PARTICIPANTS), `${a}–${b}`).toEqual(
        validateGame(game(a, b), WIN_BY_2, PARTICIPANTS),
      );
    }
  });

  it("a sinks field out of range has its own error, and no sink rule is applied", () => {
    expect(validateGame(game(3, 6, { a1: { sinks: 10 } }), rules, PARTICIPANTS)).toEqual({
      ok: false,
      errors: [{ field: "a1Sinks", message: "Sinks must be a whole number from 0 to 9." }],
    });
  });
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
