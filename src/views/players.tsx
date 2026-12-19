import type { Handler } from "hono";
import { type AppEnv, signedIn } from "../http/context";
import { listPlayers } from "../players";

// Every active player, for members. Each player's own page (stats, Elo history) arrives
// with S10.
export const players: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  return c.render(
    <>
      <h1>Players</h1>
      <ul>
        {listPlayers(c.var.league.sql).map(({ displayName, isAdmin }) => (
          <li>
            {displayName}
            {isAdmin && " (admin)"}
          </li>
        ))}
      </ul>
    </>,
    { title: "Players", player },
  );
};
