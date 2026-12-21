import type { Handler } from "hono";
import { type AppEnv, signedIn } from "../http/context";
import { type StandingsRow, standings } from "../stats/standings";

// A signed difference: +2, 0, −2 (a minus sign, as the scores use an en dash).
function difference(value: number): string {
  if (value > 0) return `+${value}`;
  return value < 0 ? `−${-value}` : "0";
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
      <td>{`${Math.round((100 * row.won) / row.played)}%`}</td>
      <td>{row.pointsFor}</td>
      <td>{row.pointsAgainst}</td>
      <td>{difference(row.pointsFor - row.pointsAgainst)}</td>
      <td>{(row.points / row.played).toFixed(1)}</td>
      <td>{row.sinks}</td>
    </tr>
  );
}

// All-time standings (SPEC.md §3.7, §3.8), for members: everyone with a confirmed game,
// by Elo. Seasons arrive with S11.
export const standingsPage: Handler<AppEnv> = (c) => {
  const rows = standings(c.var.league);
  return c.render(
    <>
      <h1>Standings</h1>
      <p>All time. Only games all four players confirmed count.</p>
      {rows.length === 0 ? (
        <p>No confirmed games yet.</p>
      ) : (
        <table id="standings">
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
      )}
    </>,
    { title: "Standings", player: signedIn(c) },
  );
};
