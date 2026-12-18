import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { LATEST_VERSION } from "../src/db/migrations";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("health reports ok, schema version and instance id", async () => {
  const response = await exports.default.fetch("https://beerdie.test/health");

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
  const body = await response.json<{ ok: boolean; schemaVersion: number; instanceId: string }>();
  expect(body).toEqual({
    ok: true,
    schemaVersion: LATEST_VERSION,
    instanceId: expect.stringMatching(UUID),
  });

  // The id comes from the database, so it is stable across requests.
  const again = await exports.default.fetch("https://beerdie.test/health");
  expect((await again.json<{ instanceId: string }>()).instanceId).toBe(body.instanceId);
  const stored = await runInDurableObject(
    env.LEAGUE.get(env.LEAGUE.idFromName("league")),
    (_instance, state) =>
      state.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'instance_id'")
        .one().value,
  );
  expect(stored).toBe(body.instanceId);
});
