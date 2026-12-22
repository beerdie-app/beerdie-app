import type { Handler } from "hono";
import { type AppEnv, signedIn } from "../http/context";
import { PAIR_MIN_GAMES, type PairRow, type StandingsRow, standings } from "../stats/standings";

// A signed difference: +2, 0, −2 (a minus sign, as the scores use an en dash).
export function difference(value: number): string {
  if (value > 0) return `+${value}`;
  return value < 0 ? `−${-value}` : "0";
}

// A whole percent.
function winPercent(won: number, played: number): string {
  return `${Math.round((100 * won) / played)}%`;
}

function Row({ row }: { row: StandingsRow }) {
  return (
    <tr>
      <td>{row.rank}</td>
      <th scope="row">{row.name}</th>
      <td>{row.elo}</td>
      <td>{row.played}</td>
      <td>{row.won}</td>
      <td>{row.lost}</td>
      <td>{winPercent(row.won, row.played)}</td>
      <td>{row.pointsFor}</td>
      <td>{row.pointsAgainst}</td>
      <td>{difference(row.pointsFor - row.pointsAgainst)}</td>
      <td>{(row.points / row.played).toFixed(1)}</td>
      <td>{row.sinks}</td>
    </tr>
  );
}

// The standings table: every row given, or one player's on their page (S10).
export function StandingsTable({ id, rows }: { id: string; rows: readonly StandingsRow[] }) {
  return (
    <table id={id}>
      <thead>
        <tr>
          <th scope="col">
            <abbr title="Rank">#</abbr>
          </th>
          <th scope="col">Player</th>
          <th scope="col">Elo</th>
          <th scope="col">
            <abbr title="Games played">GP</abbr>
          </th>
          <th scope="col">
            <abbr title="Won">W</abbr>
          </th>
          <th scope="col">
            <abbr title="Lost">L</abbr>
          </th>
          <th scope="col">Win %</th>
          <th scope="col">
            <abbr title="Team points for">PF</abbr>
          </th>
          <th scope="col">
            <abbr title="Team points against">PA</abbr>
          </th>
          <th scope="col">
            <abbr title="Points for minus points against">+/-</abbr>
          </th>
          <th scope="col">
            <abbr title="The player's own points per game">Pts/game</abbr>
          </th>
          <th scope="col">Sinks</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <Row row={row} />
        ))}
      </tbody>
    </table>
  );
}

// The pairs table (§3.7): teammates with PAIR_MIN_GAMES or more confirmed games together.
function PairsTable({ pairs }: { pairs: readonly PairRow[] }) {
  if (pairs.length === 0) {
    return <p>{`No pair has played ${PAIR_MIN_GAMES} games together yet.`}</p>;
  }
  return (
    <table id="pairs">
      <thead>
        <tr>
          <th scope="col">Pair</th>
          <th scope="col">
            <abbr title="Games played">GP</abbr>
          </th>
          <th scope="col">
            <abbr title="Won">W</abbr>
          </th>
          <th scope="col">
            <abbr title="Lost">L</abbr>
          </th>
          <th scope="col">Win %</th>
          <th scope="col">
            <abbr title="Points for minus points against">+/-</abbr>
          </th>
        </tr>
      </thead>
      <tbody>
        {pairs.map((pair) => (
          <tr>
            <th scope="row">{pair.names.join(" & ")}</th>
            <td>{pair.played}</td>
            <td>{pair.won}</td>
            <td>{pair.lost}</td>
            <td>{winPercent(pair.won, pair.played)}</td>
            <td>{difference(pair.pointsFor - pair.pointsAgainst)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// All-time standings and the pairs table (SPEC.md §3.7, §3.8), for members: everyone with
// a confirmed game, by Elo. Seasons arrive with S11.
export const standingsPage: Handler<AppEnv> = (c) => {
  const { rows, pairs } = standings(c.var.league);
  return c.render(
    <>
      <h1>Standings</h1>
      <p>All time. Only games all four players confirmed count.</p>
      {rows.length === 0 ? (
        <p>No confirmed games yet.</p>
      ) : (
        <>
          <StandingsTable id="standings" rows={rows} />
          <h2>Pairs</h2>
          <PairsTable pairs={pairs} />
        </>
      )}
    </>,
    { title: "Standings", player: signedIn(c) },
  );
};
