// League rules and score validation (SPEC.md §3.6). Pure: the caller looks up the rules
// and which players are active, so every case here is a table-driven test
// (test/validate.test.ts). Errors name the form field they belong beside.

export type Team = "A" | "B";

// The form's four places: team A's two players, then team B's.
export const SLOTS = ["a1", "a2", "b1", "b2"] as const;
export type Slot = (typeof SLOTS)[number];

export function teamOf(slot: Slot): Team {
  return slot.startsWith("a") ? "A" : "B";
}

// The sink rules S6 validates under: the default only. S7 adds "points" and "ends_game",
// and the exhaustive switch in `decided` then refuses to compile until each has its rule.
export type SinkRule = "tally";

export interface Rules {
  target: number;
  winBy: 1 | 2;
  sinkRule: SinkRule;
}

export const MAX_SCORE = 99;
export const MAX_SINKS = 9;

export interface SlotInput {
  // null when no player was chosen.
  playerId: number | null;
  // As entered: NaN, fractions and out-of-range numbers are refused here.
  points: number;
  sinks: number;
}

export interface GameInput {
  scoreA: number;
  scoreB: number;
  slots: Record<Slot, SlotInput>;
}

export interface Participants {
  submitterId: number;
  // The ids of every active player among those chosen (or all of them).
  activeIds: ReadonlySet<number>;
}

export interface FieldError {
  // A form field (`a1`, `a1Points`, `scoreA` …), or `players` and `score` for errors
  // about the game as a whole.
  field: string;
  message: string;
}

export type Validation = { ok: true; winner: Team } | { ok: false; errors: FieldError[] };

const POINTS_ERROR = `Points must be a whole number from 0 to ${MAX_SCORE}.`;
const SINKS_ERROR = `Sinks must be a whole number from 0 to ${MAX_SINKS}.`;
const SCORE_ERROR = `The score must be a whole number from 0 to ${MAX_SCORE}.`;

function inRange(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

// The winner has reached the target and leads by the margin.
function finished(winner: number, loser: number, { target, winBy }: Rules): boolean {
  return winner >= target && winner - loser >= winBy;
}

// A score the game can reach and still be going. Not merely "not finished": under win by
// 1, 7–7 isn't finished but can never happen, because 7–6 already ended the game.
function inPlay(x: number, y: number, { target, winBy }: Rules): boolean {
  return Math.max(x, y) < target || (winBy === 2 && Math.abs(x - y) <= 1);
}

function unreachable(value: never): never {
  throw new Error(`no score rule for sink rule ${String(value)}`);
}

// Whether `winner`–`loser` is a final score under the rules: the game ended there, and
// not earlier.
function decided(winner: number, loser: number, rules: Rules): boolean {
  switch (rules.sinkRule) {
    // Sinks are a tally only: the last point scored ended the game.
    case "tally":
      return finished(winner, loser, rules) && inPlay(winner - 1, loser, rules);
    default:
      return unreachable(rules.sinkRule);
  }
}

export function validateGame(
  input: GameInput,
  rules: Rules,
  { submitterId, activeIds }: Participants,
): Validation {
  const errors: FieldError[] = [];

  const chosen = new Set<number>();
  for (const slot of SLOTS) {
    const { playerId, points, sinks } = input.slots[slot];
    if (playerId === null) {
      errors.push({ field: slot, message: "Choose a player." });
    } else if (chosen.has(playerId)) {
      errors.push({ field: slot, message: "This player is already in the game." });
    } else if (!activeIds.has(playerId)) {
      errors.push({ field: slot, message: "Choose an active player." });
    }
    if (playerId !== null) chosen.add(playerId);
    if (!inRange(points, MAX_SCORE)) errors.push({ field: `${slot}Points`, message: POINTS_ERROR });
    if (!inRange(sinks, MAX_SINKS)) errors.push({ field: `${slot}Sinks`, message: SINKS_ERROR });
  }
  if (!chosen.has(submitterId)) {
    errors.push({ field: "players", message: "You must be one of the four players." });
  }

  const scores: Record<Team, number> = { A: input.scoreA, B: input.scoreB };
  for (const team of ["A", "B"] as const) {
    const field = team === "A" ? "scoreA" : "scoreB";
    const score = scores[team];
    if (!inRange(score, MAX_SCORE)) {
      errors.push({ field, message: SCORE_ERROR });
      continue;
    }
    const points = SLOTS.filter((slot) => teamOf(slot) === team).map(
      (slot) => input.slots[slot].points,
    );
    // A points field out of range has its own error; its sum would mean nothing.
    if (!points.every((value) => inRange(value, MAX_SCORE))) continue;
    const sum = points.reduce((total, value) => total + value, 0);
    if (sum !== score) {
      errors.push({ field, message: `Team ${team}'s points add up to ${sum}, not ${score}.` });
    }
  }

  let winner: Team | undefined;
  const { scoreA, scoreB } = input;
  if (inRange(scoreA, MAX_SCORE) && inRange(scoreB, MAX_SCORE)) {
    if (scoreA === scoreB) {
      errors.push({ field: "score", message: "A game can't end in a tie." });
    } else if (scoreA > scoreB ? decided(scoreA, scoreB, rules) : decided(scoreB, scoreA, rules)) {
      winner = scoreA > scoreB ? "A" : "B";
    } else {
      errors.push({
        field: "score",
        message: `${scoreA}–${scoreB} can't be a final score: first to ${rules.target}, win by ${rules.winBy}.`,
      });
    }
  }

  if (errors.length > 0 || winner === undefined) return { ok: false, errors };
  return { ok: true, winner };
}
