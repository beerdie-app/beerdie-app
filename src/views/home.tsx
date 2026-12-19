import type { Handler } from "hono";
import { openGamesFor } from "../games/service";
import { type AppEnv, signedIn } from "../http/context";
import { GameList } from "./games";

// The members-only home page (SPEC.md §3.8): the games waiting for your confirmation, and
// your other open games. Recent results arrive with confirmed games (S8).
export const home: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  const { waiting, others } = openGamesFor(c.var.league.sql, player.id);
  return c.render(
    <>
      <h1>Home</h1>
      <p>
        Signed in as {player.displayName}
        {player.isAdmin && " (admin)"}.
      </p>
      <p>
        <a href="/games/new">Record a game</a>
      </p>
      <section id="waiting">
        <h2>Waiting for you</h2>
        <GameList games={waiting} empty="Nothing is waiting for you." />
      </section>
      <section id="open">
        <h2>Your open games</h2>
        <GameList games={others} empty="No other open games." showUnconfirmed />
      </section>
    </>,
    { title: "Home", player },
  );
};
