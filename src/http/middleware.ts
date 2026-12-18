import type { ErrorHandler, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";

// SPEC.md §4. Applied to every response: the DO's through `securityHeaders`, the Worker
// entry's own responses through `withSecurityHeaders`.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-Robots-Tag": "noindex, nofollow",
};

export function withSecurityHeaders(headers: Headers): Headers {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return headers;
}

export interface RequestLogLine {
  method: string;
  // A route pattern such as `/games/:id`, or `*` when nothing matched. Never the raw
  // path: paths, query strings, headers and bodies can carry tokens and names.
  route: string;
  status: number;
  ms: number;
  runtime: string;
}

export function logRequest(line: RequestLogLine): void {
  console.log(JSON.stringify(line));
}

// A duration for the log line, not a timestamp: stored times come from the DO's clock.
export function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}

// The pattern of the handler that matched, or `*` when only middleware did. The last
// matched route is the most specific because middleware is registered first.
function matchedRoute(c: Parameters<typeof routePath>[0]): string {
  const route = routePath(c, -1);
  return route === "" || route === "/*" ? "*" : route;
}

export function requestLog(runtime: string): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now();
    await next();
    logRequest({
      method: c.req.method,
      route: matchedRoute(c),
      status: c.res.status,
      ms: elapsedMs(start),
      runtime,
    });
  };
}

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  // c.header() copies a finalized response first, so immutable headers are not a problem.
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
};

// Error logs carry the route pattern and the error's name, never its message: V8 copies
// part of the input into parse errors (JSON.parse, new URL), so a message can carry a
// request body or token.
export function logErrorLine(route: string, error: unknown): void {
  const name = error instanceof Error ? error.name : typeof error;
  console.error(JSON.stringify({ route, name }));
}

export const logError: ErrorHandler = (error, c) => {
  // Deliberate HTTP errors (a validator's 400, say) keep their own response.
  if (error instanceof HTTPException) return error.getResponse();
  logErrorLine(matchedRoute(c), error);
  return c.text("Internal Server Error", 500);
};
