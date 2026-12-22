import type { Handler } from "hono";
import { type AppEnv, signedIn } from "../http/context";
import { parseId } from "../http/form";
import { listPlayers } from "../players";
import { listSeasons, NO_SEASON, resolvePeriod } from "../seasons";
import { type HistoryRow, playerPage } from "../stats/player";
import { GameList } from "./games";
import { difference, PlayerName, SeasonPicker, StandingsTable } from "./standings";
import { formatTime } from "./time";

export const NO_PLAYER = "There is no such player.";

// Every active player, for members, each linked to their page.
export const players: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  return c.render(
    <>
      <h1>Players</h1>
      <ul>
        {listPlayers(c.var.league.sql).map(({ id, displayName, isAdmin }) => (
          <li>
            <a href={`/players/${id}`}>{displayName}</a>
            {isAdmin && " (admin)"}
          </li>
        ))}
      </ul>
    </>,
    { title: "Players", player },
  );
};

function HistoryTable({ history }: { history: readonly HistoryRow[] }) {
  return (
    <table id="elo-history">
      <thead>
        <tr>
          <th scope="col">Game</th>
          <th scope="col">Result</th>
          <th scope="col">Change</th>
          <th scope="col">Elo</th>
        </tr>
      </thead>
      <tbody>
        {history.map((entry) => (
          <tr>
            <th scope="row">
              <a href={`/games/${entry.gameId}`}>{formatTime(entry.playedAt)}</a>
            </th>
            <td>{entry.won ? "W" : "L"}</td>
            <td>{difference(entry.change)}</td>
            <td>{entry.elo}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// A table of other players, one per row: the name, linked to their page in the period
// shown, then the given counts.
function PeopleTable<Row extends { playerId: number; name: string }>({
  id,
  heading,
  columns,
  rows,
  period,
}: {
  id: string;
  heading: string;
  columns: readonly { key: keyof Row & string; label: string; title: string }[];
  rows: readonly Row[];
  period: string;
}) {
  return (
    <table id={id}>
      <thead>
        <tr>
          <th scope="col">{heading}</th>
          {columns.map(({ label, title }) => (
            <th scope="col">
              <abbr title={title}>{label}</abbr>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr>
            <th scope="row">
              <PlayerName player={{ id: row.playerId, name: row.name }} period={period} />
            </th>
            {columns.map(({ key }) => (
              <td>{String(row[key])}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// A player's page (SPEC.md §3.7 "Player page", §3.8), for members: any player, removed
// ones too, named as history shows them, in the current season unless ?season= picks
// another or all time (S11). An unknown or malformed season is a 404, before any kept pass
// is read.
export const playerPageHandler: Handler<AppEnv> = (c) => {
  const { league } = c.var;
  const period = resolvePeriod(league.sql, c.req.query("season"));
  if (!period) return c.text(NO_SEASON, 404);
  const id = parseId(c.req.param("id"));
  const page = id === null ? null : playerPage(league, id, period.key);
  if (id === null || !page) return c.text(NO_PLAYER, 404);
  return c.render(
    <>
      <h1>{page.name}</h1>
      <SeasonPicker action={`/players/${id}`} seasons={listSeasons(league.sql)} period={period} />
      {page.row === null ? (
        <p>No confirmed games yet.</p>
      ) : (
        <>
          <StandingsTable id="player-stats" rows={[page.row]} period={period.key} />
          <h2>Elo history</h2>
          <HistoryTable history={page.history} />
          <h2>Partners</h2>
          <PeopleTable
            id="partners"
            heading="Partner"
            columns={[
              { key: "played", label: "GP", title: "Games played together" },
              { key: "won", label: "W", title: "Won" },
              { key: "lost", label: "L", title: "Lost" },
            ]}
            rows={page.partners}
            period={period.key}
          />
          <h2>Opponents</h2>
          <PeopleTable
            id="opponents"
            heading="Opponent"
            columns={[
              { key: "won", label: "W", title: "Won against them" },
              { key: "lost", label: "L", title: "Lost against them" },
            ]}
            rows={page.opponents}
            period={period.key}
          />
        </>
      )}
      <section id="games">
        <h2>Recent games</h2>
        <GameList games={page.games} empty="No games yet." showStatus />
      </section>
    </>,
    { title: page.name, player: signedIn(c) },
  );
};
