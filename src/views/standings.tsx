import type { Handler } from "hono";
import { type AppEnv, signedIn } from "../http/context";
import {
  ALL_TIME,
  listSeasons,
  NO_SEASON,
  type Period,
  resolvePeriod,
  type Season,
} from "../seasons";
import {
  type NamedPlayer,
  PAIR_MIN_GAMES,
  type PairRow,
  type StandingsRow,
  standings,
} from "../stats/standings";

// A signed difference: +2, 0, −2 (a minus sign, as the scores use an en dash).
export function difference(value: number): string {
  if (value > 0) return `+${value}`;
  return value < 0 ? `−${-value}` : "0";
}

// A whole percent.
function winPercent(won: number, played: number): string {
  return `${Math.round((100 * won) / played)}%`;
}

// A player's name, linked to their page in the period shown (S11): a season's id, so the
// link keeps its season once a newer one starts, or "all".
export function PlayerName({ player, period }: { player: NamedPlayer; period: string }) {
  return <a href={`/players/${player.id}?season=${period}`}>{player.name}</a>;
}

// The season picker (§3.7 "Seasons"): every season, newest first, then All time, with the
// period shown selected. A plain GET form, so it needs no script.
export function SeasonPicker({
  action,
  seasons,
  period,
}: {
  action: string;
  seasons: readonly Season[];
  period: Period;
}) {
  return (
    <form method="get" action={action}>
      <p>
        <label for="season">Season</label>{" "}
        <select name="season" id="season">
          {seasons.map((season) => (
            <option value={String(season.id)} selected={season.id === period.seasonId}>
              {season.name}
            </option>
          ))}
          <option value={ALL_TIME} selected={period.seasonId === null}>
            All time
          </option>
        </select>{" "}
        <button type="submit">Show</button>
      </p>
    </form>
  );
}

function Row({ row, period }: { row: StandingsRow; period: string }) {
  return (
    <tr>
      <td>{row.rank}</td>
      <th scope="row">
        <PlayerName player={{ id: row.playerId, name: row.name }} period={period} />
      </th>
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

// The standings table: every row given, or one player's on their page (S10), in a period.
export function StandingsTable({
  id,
  rows,
  period,
}: {
  id: string;
  rows: readonly StandingsRow[];
  period: string;
}) {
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
          <Row row={row} period={period} />
        ))}
      </tbody>
    </table>
  );
}

// The pairs table (§3.7): teammates with PAIR_MIN_GAMES or more confirmed games together.
function PairsTable({ pairs, period }: { pairs: readonly PairRow[]; period: string }) {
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
            <th scope="row">
              <PlayerName player={pair.players[0]} period={period} />
              {" & "}
              <PlayerName player={pair.players[1]} period={period} />
            </th>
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

// The standings and the pairs table (SPEC.md §3.7, §3.8), for members: everyone with a
// confirmed game in the period, by Elo. The current season unless ?season= picks another
// or all time (S11); an unknown or malformed one is a 404, before any kept pass is read.
export const standingsPage: Handler<AppEnv> = (c) => {
  const { league } = c.var;
  const period = resolvePeriod(league.sql, c.req.query("season"));
  if (!period) return c.text(NO_SEASON, 404);
  const { rows, pairs } = standings(league, period.key);
  return c.render(
    <>
      <h1>Standings</h1>
      <SeasonPicker action="/standings" seasons={listSeasons(league.sql)} period={period} />
      <p>Showing {period.label}. Only games all four players confirmed count.</p>
      {rows.length === 0 ? (
        <p>No confirmed games yet.</p>
      ) : (
        <>
          <StandingsTable id="standings" rows={rows} period={period.key} />
          <h2>Pairs</h2>
          <PairsTable pairs={pairs} period={period.key} />
        </>
      )}
    </>,
    { title: "Standings", player: signedIn(c) },
  );
};
