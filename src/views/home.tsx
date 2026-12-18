import type { Handler } from "hono";
import { type AppEnv, signedIn } from "../http/context";

// The members-only home page. The waiting list, open games and recent results arrive
// with games (S6).
export const home: Handler<AppEnv> = (c) => {
  const player = signedIn(c);
  return c.render(
    <>
      <h1>Home</h1>
      <p>
        Signed in as {player.displayName}
        {player.isAdmin && " (admin)"}.
      </p>
    </>,
    { title: "Home", player },
  );
};
