// League rules and score validation (SPEC.md §3.6). Pure: the caller looks up the rules
// and which players are active, so every case here is a table-driven test
// (test/validate.test.ts). Errors name the form field they belong beside. The rules an
// admin sets are checked here too, and so is every rules row read back (readRules).

export type Team = "A" | "B";

// The form's four places: team A's two players, then team B's.
export const SLOTS = ["a1", "a2", "b1", "b2"] as const;
export type Slot = (typeof SLOTS)[number];

export function teamOf(slot: Slot): Team {
  return slot.startsWith("a") ? "A" : "B";
}

// How sinks count (SPEC.md §3.6): a tally only, worth N points each, or ending the game.
export const SINK_RULES = ["tally", "points", "ends_game"] as const;
export type SinkRule = (typeof SINK_RULES)[number];

// A league's rules, as a rules row holds them. Points per sink belong to the "points"
// rule only, so no other rule can carry one.
export type Rules = { target: number; winBy: 1 | 2 } & (
  | { sinkRule: "tally" | "ends_game" }
  | { sinkRule: "points"; sinkPoints: number }
);

// The ranges an admin can set (SPEC.md §3.6).
export const MAX_TARGET = 21;
export const MAX_SINK_POINTS = 5;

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
  throw new Error(`no score rule for ${JSON.stringify(value)}`);
}

function other(team: Team): Team {
  return team === "A" ? "B" : "A";
}

// "1 point", "3 points".
function pointCount(points: number): string {
  return points === 1 ? "1 point" : `${points} points`;
}

// The rules in words, as the admin page and the audit log show them: "first to 7, win by
// 2; a sink is worth 3 points".
export function describeRules(rules: Rules): string {
  return `first to ${rules.target}, win by ${rules.winBy}; ${describeSinks(rules)}`;
}

function describeSinks(rules: Rules): string {
  switch (rules.sinkRule) {
    case "tally":
      return "sinks are a tally only";
    case "points":
      return `a sink is worth ${pointCount(rules.sinkPoints)}`;
    case "ends_game":
      return "a sink ends the game";
    default:
      return unreachable(rules);
  }
}

// What decided the game, or why the score can't be final. null when a sinks field is out
// of range: it has its own error, and no sink rule can count it.
type Judgement = { winner: Team } | { error: FieldError } | null;

function notFinal(scores: Record<Team, number>, rules: Rules): { error: FieldError } {
  const sinks =
    rules.sinkRule === "points" ? `, and a sink is worth ${pointCount(rules.sinkPoints)}` : "";
  return {
    error: {
      field: "score",
      message: `${scores.A}–${scores.B} can't be a final score: first to ${rules.target}, win by ${rules.winBy}${sinks}.`,
    },
  };
}

// The higher score wins, if the game is over there and `ended` says the winner's last
// score could have ended it, so it wasn't over before.
function byScore(
  scores: Record<Team, number>,
  rules: Rules,
  ended: (winner: Team, high: number, low: number) => boolean,
): Judgement {
  if (scores.A === scores.B)
    return { error: { field: "score", message: "A game can't end in a tie." } };
  const winner: Team = scores.A > scores.B ? "A" : "B";
  const high = scores[winner];
  const low = scores[other(winner)];
  return finished(high, low, rules) && ended(winner, high, low)
    ? { winner }
    : notFinal(scores, rules);
}

// Each team's sinks, or null if a sinks field is out of range.
function sinksByTeam(input: GameInput): Record<Team, number> | null {
  const sinks: Record<Team, number> = { A: 0, B: 0 };
  for (const slot of SLOTS) {
    const { sinks: value } = input.slots[slot];
    if (!inRange(value, MAX_SINKS)) return null;
    sinks[teamOf(slot)] += value;
  }
  return sinks;
}

// Bounds for a state's key in `reachable`: a team has at most 99 points and 18 sinks.
const PLAIN_KEYS = MAX_SCORE + 1;
const SINK_KEYS = 2 * MAX_SINKS + 1;

// Whether a points-mode game can end with each team's plain points (1 each) and sinks (N
// each), given that the winner's final score `high`–`low` is finished: some order of them
// keeps every score before the last in play. SPEC.md §3.6's formula looks only at the
// score before the last, and accepts scores no game can reach (changed after S7's review,
// 2026-12-19).
function reachable(
  plain: Record<Team, number>,
  sinks: Record<Team, number>,
  winner: Team,
  high: number,
  low: number,
  rules: Extract<Rules, { sinkRule: "points" }>,
): boolean {
  const n = rules.sinkPoints;
  // The formula first: the winner's last score was a plain point or a sink they had to
  // make, from a score in play. Most invalid scores stop here, before any search.
  const lastPoint = plain[winner] > 0 && inPlay(high - 1, low, rules);
  const lastSink = sinks[winner] > 0 && inPlay(high - n, low, rules);
  if (!lastPoint && !lastSink) return false;

  // Then every score before that: a search over states in play, where a state is how
  // many plain points and sinks each team has made. It stops at the first order that
  // works, so it runs to the end only for a score no order reaches. Measured over every
  // score, sink count and setting: 0.04 ms on average. The worst is about 19,000 states
  // (sinks worth 3, target 21, a refused 97–99 with 7 and 8 sinks): 2.7 ms median, 10 ms
  // p99 (garbage collection), under 20 ms on a cold first call.
  type State = readonly [number, number, number, number];
  const seen = new Set<number>([0]);
  const stack: State[] = [[0, 0, 0, 0]];
  for (let state = stack.pop(); state !== undefined; state = stack.pop()) {
    const [pa, ka, pb, kb] = state;
    const next: State[] = [
      [pa + 1, ka, pb, kb],
      [pa, ka + 1, pb, kb],
      [pa, ka, pb + 1, kb],
      [pa, ka, pb, kb + 1],
    ];
    for (const [npa, nka, npb, nkb] of next) {
      if (npa > plain.A || nka > sinks.A || npb > plain.B || nkb > sinks.B) continue;
      // The last score may leave play: it's the one that finished the game.
      if (npa === plain.A && nka === sinks.A && npb === plain.B && nkb === sinks.B) return true;
      if (!inPlay(npa + n * nka, npb + n * nkb, rules)) continue;
      const key = ((npa * SINK_KEYS + nka) * PLAIN_KEYS + npb) * SINK_KEYS + nkb;
      if (seen.has(key)) continue;
      seen.add(key);
      stack.push([npa, nka, npb, nkb]);
    }
  }
  return false;
}

// Who won under the rule for sinks (SPEC.md §3.6), given scores in range.
function judge(input: GameInput, rules: Rules): Judgement {
  const scores: Record<Team, number> = { A: input.scoreA, B: input.scoreB };
  // The winner's last point ended the game.
  const lastPoint = (_winner: Team, high: number, low: number) => inPlay(high - 1, low, rules);
  switch (rules.sinkRule) {
    // Sinks are a tally only: they never change the score.
    case "tally":
      return byScore(scores, rules, lastPoint);
    // A sink scores N, so the game may have been won by a sink, and a sink by either team
    // may have jumped out of play before the end.
    case "points": {
      const made = sinksByTeam(input);
      if (made === null) return null;
      // A 1-point sink is a plain point, as far as the order of scores goes.
      const sinks = rules.sinkPoints === 1 ? { A: 0, B: 0 } : made;
      const plain: Record<Team, number> = {
        A: scores.A - rules.sinkPoints * sinks.A,
        B: scores.B - rules.sinkPoints * sinks.B,
      };
      // Sinks worth more than the score: the per-player check has already said so.
      if (plain.A < 0 || plain.B < 0) return null;
      return byScore(scores, rules, (winner, high, low) =>
        reachable(plain, sinks, winner, high, low, rules),
      );
    }
    // A sink wins the game for the team that made it, whatever the score, as long as the
    // game was still going. Without one, the last point ended it.
    case "ends_game": {
      const sinks = sinksByTeam(input);
      if (sinks === null) return null;
      const total = sinks.A + sinks.B;
      if (total === 0) return byScore(scores, rules, lastPoint);
      if (total > 1) {
        return {
          error: { field: "sinks", message: "A sink ends the game, so a game has at most one." },
        };
      }
      const winner: Team = sinks.A === 1 ? "A" : "B";
      if (inPlay(scores[winner], scores[other(winner)], rules)) return { winner };
      return {
        error: {
          field: "score",
          message: `The game was already over at ${scores.A}–${scores.B}, so a sink can't have ended it.`,
        },
      };
    }
    default:
      return unreachable(rules);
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
    // A player's points include what their sinks were worth.
    if (
      rules.sinkRule === "points" &&
      inRange(points, MAX_SCORE) &&
      inRange(sinks, MAX_SINKS) &&
      points < rules.sinkPoints * sinks
    ) {
      const worth = rules.sinkPoints * sinks;
      const sinkCount = sinks === 1 ? "1 sink is" : `${sinks} sinks are`;
      errors.push({
        field: `${slot}Points`,
        message: `${sinkCount} worth ${pointCount(worth)}, so points must be at least ${worth}.`,
      });
    }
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
  if (inRange(input.scoreA, MAX_SCORE) && inRange(input.scoreB, MAX_SCORE)) {
    const judgement = judge(input, rules);
    if (judgement !== null && "error" in judgement) errors.push(judgement.error);
    if (judgement !== null && "winner" in judgement) winner = judgement.winner;
  }

  if (errors.length > 0 || winner === undefined) return { ok: false, errors };
  return { ok: true, winner };
}

// The rules form's settings, as the handler read them: NaN for a number that isn't one.
export interface RulesInput {
  target: number;
  winBy: number;
  sinkRule: string;
  sinkPoints: number;
}

export type RulesValidation = { ok: true; rules: Rules } | { ok: false; errors: FieldError[] };

function isSinkRule(value: string): value is SinkRule {
  return (SINK_RULES as readonly string[]).includes(value);
}

// The ranges in SPEC.md §3.6. Points per sink are read only when sinks are worth points;
// otherwise the rules carry none, whatever the box held.
export function validateRules(input: RulesInput): RulesValidation {
  const errors: FieldError[] = [];
  const { target, sinkPoints } = input;
  if (!(inRange(target, MAX_TARGET) && target >= 1)) {
    errors.push({
      field: "target",
      message: `The target must be a whole number from 1 to ${MAX_TARGET}.`,
    });
  }
  const winBy = input.winBy === 1 || input.winBy === 2 ? input.winBy : null;
  if (winBy === null) errors.push({ field: "winBy", message: "Win by must be 1 or 2." });
  const sinkRule = isSinkRule(input.sinkRule) ? input.sinkRule : null;
  if (sinkRule === null) {
    errors.push({ field: "sinkRule", message: "Choose a sink rule." });
  } else if (sinkRule === "points" && !(inRange(sinkPoints, MAX_SINK_POINTS) && sinkPoints >= 1)) {
    errors.push({
      field: "sinkPoints",
      message: `A sink must be worth a whole number of points from 1 to ${MAX_SINK_POINTS}.`,
    });
  }
  if (errors.length > 0 || winBy === null || sinkRule === null) return { ok: false, errors };
  const rules: Rules =
    sinkRule === "points" ? { target, winBy, sinkRule, sinkPoints } : { target, winBy, sinkRule };
  return { ok: true, rules };
}

// A dispute's or a void's reason (SPEC.md §3.5). At most 200 characters, counted in code
// points as SQLite's length() counts them in the column's CHECK. A dispute's is optional; a
// void's is required, since migration 8's CHECK refuses a void without one.
export const MAX_REASON_LENGTH = 200;

export type ReasonParse = { ok: true; reason: string | null } | { ok: false; error: FieldError };
export type RequiredReasonParse = { ok: true; reason: string } | { ok: false; error: FieldError };

// Control characters (and lone surrogates) have no business in a line of text, and nor
// do bidi controls. The game page shows the reason inside <bdi>, but a reason carrying its
// own U+2069 would close that isolate early, and an override after it (U+202E) would
// reorder whatever follows. Plain right-to-left text needs none: <bdi> sets its direction.
const CONTROL = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u;

// What shows nothing on its own: format characters (a zero-width space, a soft hyphen, a tag
// character), the other default-ignorable ones (a Hangul filler), and the blank braille
// pattern. A required reason of only these would read as none (security review of S12).
// They aren't refused within a reason: emoji sequences join with U+200D, which is one.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u{2800}]/gu;

// The reason as entered: trimmed, with runs of whitespace (a pasted newline too) collapsed
// to one space, since it shows on one line. A blank reason is none: refused when
// `required` (a void, S12), so the form says so rather than the CHECK answering 500, as is
// one that shows nothing.
export function parseReason(value: string, options: { required: true }): RequiredReasonParse;
export function parseReason(value: string, options?: { required: boolean }): ReasonParse;
export function parseReason(value: string, { required = false } = {}): ReasonParse {
  const reason = value.trim().replace(/\s+/gu, " ");
  if (CONTROL.test(reason)) {
    return {
      ok: false,
      error: { field: "reason", message: "The reason must not contain control characters." },
    };
  }
  if (required && reason.replace(INVISIBLE, "").trim() === "") {
    return { ok: false, error: { field: "reason", message: "Enter a reason." } };
  }
  if ([...reason].length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      error: {
        field: "reason",
        message: `The reason must be ${MAX_REASON_LENGTH} characters or fewer.`,
      },
    };
  }
  return { ok: true, reason: reason === "" ? null : reason };
}
