// Elo for 2v2 games (SPEC.md §3.7, §3.13 #7). Pure: the standings feed it every confirmed
// game in (played_at, id) order whenever they pass over the games again
// (src/stats/standings.ts), so the order in which games were confirmed never matters.
import type { Team } from "../games/validate";

export const START_RATING = 1000;
export const K = 32;

export interface EloGame {
  teamA: readonly number[];
  teamB: readonly number[];
  winner: Team;
}

// What team A gains from a game between teams rated `ratingA` and `ratingB`; team B loses
// the same. Between equal teams that is exactly ±16.
export function eloChange(ratingA: number, ratingB: number, winner: Team): number {
  const expectedA = 1 / (1 + 10 ** ((ratingB - ratingA) / 400));
  return K * ((winner === "A" ? 1 : 0) - expectedA);
}

function teamRating(ratings: ReadonlyMap<number, number>, team: readonly number[]): number {
  if (team.length !== 2) throw new Error(`a team of ${team.length}, not 2`);
  return team.reduce((sum, id) => sum + (ratings.get(id) ?? START_RATING), 0) / team.length;
}

// Applies one game to `ratings`, where a player not yet in it starts at START_RATING. A
// team is rated as the mean of its two players, and both players of a team gain or lose
// the same amount. Returns that amount for team A.
export function applyGame(ratings: Map<number, number>, game: EloGame): number {
  const delta = eloChange(
    teamRating(ratings, game.teamA),
    teamRating(ratings, game.teamB),
    game.winner,
  );
  for (const id of game.teamA) ratings.set(id, (ratings.get(id) ?? START_RATING) + delta);
  for (const id of game.teamB) ratings.set(id, (ratings.get(id) ?? START_RATING) - delta);
  return delta;
}
