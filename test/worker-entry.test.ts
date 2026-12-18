import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { SECURITY_HEADERS, securityHeaders } from "./helpers/headers";
import { leagueStub } from "./helpers/schema";

// Alone in this file: it leaves the league's storage broken, and the tests in a file
// share storage. Expected on stderr, from workerd itself, so no console spy can hide it:
// "uncaught exception … no such table: meta" and "broken.inputGateBroken".
it("a failing Durable Object still answers with the security headers", async () => {
  // With meta gone, the constructor's instance-identity insert throws, so every request
  // to the object fails.
  await runInDurableObject(leagueStub(), (_instance, state) => {
    state.storage.sql.exec("DROP TABLE meta");
  });
  await evictDurableObject(leagueStub());

  const error = vi.spyOn(console, "error");
  let lines: string[];
  let response: Response;
  try {
    response = await exports.default.fetch("https://beerdie.test/health?token=MARKER-5e0a");
    lines = error.mock.calls.map((args) => args.map(String).join(" "));
  } finally {
    error.mockRestore();
  }

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("Internal Server Error");
  expect(securityHeaders(response)).toEqual(SECURITY_HEADERS);
  expect(lines.join("\n")).not.toContain("MARKER-5e0a");
  expect(lines.map((line) => JSON.parse(line))).toEqual([{ route: "*", name: "Error" }]);
});
