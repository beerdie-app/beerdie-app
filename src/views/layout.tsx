import type { PropsWithChildren } from "hono/jsx";
import { jsxRenderer } from "hono/jsx-renderer";
import type { SessionPlayer } from "../auth/session";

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

// Hono JSX escapes every value. The one script is /app.js: the CSP allows no inline
// script (SPEC.md §3.8).
export function Layout({ title, player, children }: PropsWithChildren<PageProps>) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · beerdie`}</title>
        <script src="/app.js" defer />
      </head>
      <body>
        <header>
          <nav>
            <a href="/">beerdie</a>
            {player && (
              <>
                {" · "}
                <a href="/players">Players</a>
                {player.isAdmin && (
                  <>
                    {" · "}
                    <a href="/admin">Admin</a>
                  </>
                )}
                <span> · {player.displayName}</span>
                <form method="post" action="/signout">
                  <button type="submit">Sign out</button>
                </form>
              </>
            )}
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}

// Gives handlers c.render(content, { title }): the page inside Layout, with a doctype.
export const renderer = jsxRenderer(
  ({ children, title, player }) => (
    <Layout title={title} player={player}>
      {children}
    </Layout>
  ),
  { docType: true },
);
