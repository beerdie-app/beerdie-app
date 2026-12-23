import type { Context } from "hono";
import type { PropsWithChildren } from "hono/jsx";
import { jsxRenderer } from "hono/jsx-renderer";
import type { SessionPlayer } from "../auth/session";
import { waitingCount } from "../games/service";
import type { AppEnv } from "../http/context";
import { formatTime } from "./time";

export interface PageProps {
  title: string;
  // Shown in the nav bar on member pages.
  player?: SessionPlayer;
}

// Types c.render()'s props. Merges into Hono's own interface, so it must stay one.
declare module "hono" {
  interface ContextRenderer {
    // biome-ignore lint/style/useShorthandFunctionType: a type alias would not merge.
    (content: string | Promise<string>, props: PageProps): Response | Promise<Response>;
  }
}

// public/manifest.webmanifest's theme_color.
const THEME_COLOR = "#b45309";

// Hono JSX escapes every value. The one script is /app.js: the CSP allows no inline
// script (SPEC.md §3.8).
export function Layout({
  title,
  player,
  waiting,
  renderedAt,
  children,
}: PropsWithChildren<PageProps & { waiting: number; renderedAt: number }>) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · beerdie`}</title>
        <link rel="manifest" href="/manifest.webmanifest" />
        <meta name="theme-color" content={THEME_COLOR} />
        <link rel="icon" href="/icons/icon-192.png" type="image/png" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
        <script src="/app.js" defer />
      </head>
      <body>
        <header>
          <nav>
            <a href="/">beerdie</a>
            {player && (
              <>
                {" · "}
                <a href="/standings">Standings</a>
                {" · "}
                <a href="/players">Players</a>
                {player.isAdmin && (
                  <>
                    {" · "}
                    <a href="/admin">Admin</a>
                  </>
                )}
                {" · "}
                {/* The count of games waiting for the player's confirmation (SPEC.md §3.8). */}
                <a href="/#waiting" data-waiting={String(waiting)}>
                  {waiting} waiting
                </a>
                <span> · {player.displayName}</span>
                <form method="post" action="/signout">
                  <button type="submit">Sign out</button>
                </form>
              </>
            )}
          </nav>
        </header>
        {/* The service worker keeps member pages for offline reading; app.js shows this
            while the device is offline, so a kept copy says how old it is (SPEC.md §3.8). */}
        {player && (
          <p id="offline" role="status" hidden>
            Offline — showing data as of{" "}
            <time datetime={new Date(renderedAt).toISOString()}>{formatTime(renderedAt)}</time>
          </p>
        )}
        <main>{children}</main>
      </body>
    </html>
  );
}

// Gives handlers c.render(content, { title }): the page inside Layout, with a doctype.
// A member page's nav bar counts the games waiting for the player, so no handler has to.
// The count expires games first (src/games/service.ts), so it never counts a dead one.
export const renderer = jsxRenderer(
  ({ children, title, player }, c) => {
    const { league } = (c as Context<AppEnv>).var;
    return (
      <Layout
        title={title}
        player={player}
        waiting={player ? waitingCount(league, player.id) : 0}
        renderedAt={league.now()}
      >
        {children}
      </Layout>
    );
  },
  { docType: true },
);
