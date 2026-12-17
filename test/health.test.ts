import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("health reports ok through the worker entry", async () => {
  const response = await exports.default.fetch("https://beerdie.test/health");

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  expect(await response.json()).toEqual({ ok: true });
});
