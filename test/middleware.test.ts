import { exports } from "cloudflare:workers";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { expect, it, vi } from "vitest";
import { logError } from "../src/http/middleware";
import { SECURITY_HEADERS, securityHeaders } from "./helpers/headers";
import { withNewerSchema } from "./helpers/schema";

const BASE = "https://beerdie.test";

// Reads the body, so no request is in flight when withNewerSchema evicts the DO.
async function fetchDrained(path: string, init?: RequestInit): Promise<Response> {
  const response = await exports.default.fetch(`${BASE}${path}`, init);
  await response.arrayBuffer();
  return response;
}

it("every response carries the security headers", async () => {
  const asset = await fetchDrained("/app.js");
  const responses: Record<string, Response> = {
    "asset 200": asset,
    "asset 304": await fetchDrained("/app.js", {
      headers: { "If-None-Match": asset.headers.get("etag") ?? "" },
    }),
    "GET /health": await fetchDrained("/health"),
    "404": await fetchDrained("/no-such-page"),
    POST: await fetchDrained("/health", { method: "POST", body: "x" }),
  };

  // A database newer than the code: the 503 carries them too.
  responses["503"] = await withNewerSchema(() => fetchDrained("/health"));
  expect(responses["503"].status).toBe(503);

  for (const [label, response] of Object.entries(responses)) {
    expect(securityHeaders(response), label).toEqual(SECURITY_HEADERS);
  }
});

it("request log contains the route pattern only", async () => {
  const marker = "MARKER-not-for-logs-4d1c";
  // Records what is logged; the original console.log still runs.
  const log = vi.spyOn(console, "log");
  let lines: string[];
  try {
    await exports.default.fetch(`${BASE}/health?token=${marker}`);
    // A route's parameter (S10's /players/:id): the pattern is logged, not the value. The
    // fetch follows the guard's redirect, so /signin is logged too.
    await exports.default.fetch(`${BASE}/players/${marker}`);
    // A path no route matches.
    await exports.default.fetch(`${BASE}/nowhere/${marker}`);
    await exports.default.fetch(`${BASE}/health`, {
      method: "POST",
      // A matching Origin, so the request passes the CSRF check and reaches routing.
      headers: { Origin: BASE, "X-Note": marker, Cookie: `bd=${marker}` },
      body: marker,
    });
    await exports.default.fetch(`${BASE}/app.js?q=${marker}`);
    // Read before mockRestore(), which clears the recorded calls.
    lines = log.mock.calls.map((args) => args.map(String).join(" "));
  } finally {
    log.mockRestore();
  }

  expect(lines.join("\n")).not.toContain(marker);
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    { method: "GET", route: "/health", status: 200, ms: expect.any(Number), runtime: "cloudflare" },
    {
      method: "GET",
      route: "/players/:id",
      status: 303,
      ms: expect.any(Number),
      runtime: "cloudflare",
    },
    { method: "GET", route: "/signin", status: 200, ms: expect.any(Number), runtime: "cloudflare" },
    { method: "GET", route: "*", status: 404, ms: expect.any(Number), runtime: "cloudflare" },
    { method: "POST", route: "*", status: 404, ms: expect.any(Number), runtime: "cloudflare" },
    { method: "GET", route: "/app.js", status: 200, ms: expect.any(Number), runtime: "cloudflare" },
  ]);
});

it("error log carries the route and error name only", async () => {
  const marker = "MARKER-not-for-logs-9b7e";
  // V8 copies part of the input into JSON parse errors, so a message can carry a body.
  const app = new Hono();
  app.post("/games/:id", async (c) => c.json(JSON.parse(await c.req.text())));
  app.onError(logError);

  const error = vi.spyOn(console, "error");
  let lines: string[];
  try {
    const response = await app.request(`/games/${marker}`, { method: "POST", body: marker });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");
    // Read before mockRestore(), which clears the recorded calls.
    lines = error.mock.calls.map((args) => args.map(String).join(" "));
  } finally {
    error.mockRestore();
  }

  expect(lines.join("\n")).not.toContain(marker);
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    { route: "/games/:id", name: "SyntaxError" },
  ]);
});

it("HTTP exceptions keep their own response", async () => {
  const app = new Hono();
  app.get("/games/:id", () => {
    throw new HTTPException(400, { message: "score out of range" });
  });
  app.onError(logError);

  const response = await app.request("/games/1");

  expect(response.status).toBe(400);
  expect(await response.text()).toBe("score out of range");
});
