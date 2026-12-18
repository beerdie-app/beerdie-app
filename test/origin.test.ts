import { expect, it } from "vitest";
import { SECURITY_HEADERS, securityHeaders } from "./helpers/headers";
import {
  freshLeague,
  jsonPost,
  ORIGIN,
  randomToken,
  setupAdmin,
  setupOptions,
  startSetup,
} from "./helpers/league";
import { SoftAuthenticator } from "./helpers/soft-authenticator";

const PINNED = "https://league.example";

it("origin is pinned from the setup request", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });

  // Nothing is pinned before setup, so any host reaches the league.
  expect((await league.fetch("https://other.test/setup")).status).toBe(200);
  expect(await league.query("SELECT value FROM meta WHERE key = 'origin'")).toEqual([]);

  expect((await setupAdmin(league, { token })).response.status).toBe(200);
  expect(await league.query("SELECT value FROM meta WHERE key = 'origin'")).toEqual([
    { value: ORIGIN },
  ]);

  const get = await league.fetch("https://other.test/setup?step=1");
  expect(get.status).toBe(308);
  expect(get.headers.get("location")).toBe(`${ORIGIN}/setup?step=1`);
  const post = await league.fetch(
    "https://other.test/setup/options",
    jsonPost({ token, displayName: "Eve" }, { origin: "https://other.test" }),
  );
  expect(post.status).toBe(403);
});

it("a setup started on one host cannot finish on another", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const options = await setupOptions(league, token);
  const credential = await new SoftAuthenticator().register(options, {
    origin: "https://other.test",
  });

  const response = await league.fetch(
    "https://other.test/setup/register",
    jsonPost(credential, { origin: "https://other.test" }),
  );
  expect(await response.json()).toEqual({ error: "unexpected origin" });
  expect(response.status).toBe(400);
  expect(await league.query("SELECT id FROM players")).toEqual([]);
});

it("foreign host is redirected or refused", async () => {
  const token = randomToken();
  // PUBLIC_ORIGIN pins the origin before setup.
  const league = await freshLeague({ SETUP_TOKEN: token, PUBLIC_ORIGIN: PINNED });

  for (const method of ["GET", "HEAD"]) {
    const response = await league.fetch("https://other.test/players/1?season=2", { method });
    expect(response.status, method).toBe(308);
    expect(response.headers.get("location"), method).toBe(`${PINNED}/players/1?season=2`);
    expect(securityHeaders(response), method).toEqual(SECURITY_HEADERS);
  }

  // A path that looks protocol-relative still lands on the pinned host.
  const sneaky = await league.fetch("https://other.test//evil.test/x");
  expect(sneaky.status).toBe(308);
  const location = sneaky.headers.get("location") ?? "";
  expect(location).toBe(`${PINNED}//evil.test/x`);
  expect(new URL(location).host).toBe("league.example");

  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await league.fetch("https://other.test/setup/options", {
      method,
      origin: PINNED,
      body: JSON.stringify({ token, displayName: "Ada" }),
    });
    expect(response.status, method).toBe(403);
  }
  expect(await league.query("SELECT id FROM challenges")).toEqual([]);

  // TLS ends at the reverse proxy, so the pinned host over plain HTTP is not foreign.
  expect((await league.fetch("http://league.example/setup")).status).toBe(200);

  // Setup on the pinned origin doesn't store one: PUBLIC_ORIGIN stays the source.
  const options = await (
    await league.fetch(
      `${PINNED}/setup/options`,
      jsonPost({ token, displayName: "Ada" }, { origin: PINNED }),
    )
  ).json<{ rp: { id: string } }>();
  expect(options.rp.id).toBe("league.example");
  expect(await league.query("SELECT value FROM meta WHERE key = 'origin'")).toEqual([]);
});

it("POST without matching Origin is 403", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const body = { token, displayName: "Ada" };

  for (const origin of [
    null,
    "https://evil.test",
    "null",
    "http://league.test",
    `${ORIGIN}:8443`,
  ]) {
    const response = await league.fetch("/setup/options", jsonPost(body, { origin }));
    expect(response.status, String(origin)).toBe(403);
    expect(await response.text(), String(origin)).toBe("cross-origin request refused");
  }
  expect(await league.query("SELECT id FROM challenges")).toEqual([]);
  // Refused before the token check, so these don't count as failed attempts.
  expect(await league.query("SELECT * FROM rate_limits")).toEqual([]);

  expect((await startSetup(league, token)).status).toBe(200);
});

it("docker mode with an unset or empty PUBLIC_ORIGIN serves the configuration-error page", async () => {
  for (const value of [null, ""]) {
    const token = randomToken();
    const league = await freshLeague({
      RUNTIME: "docker",
      SETUP_TOKEN: token,
      PUBLIC_ORIGIN: value,
    });
    for (const path of ["/", "/setup", "/health"]) {
      const response = await league.fetch(path);
      const label = `${JSON.stringify(value)} ${path}`;
      expect(response.status, label).toBe(503);
      expect(response.headers.get("content-type"), label).toBe("text/html; charset=UTF-8");
      expect(securityHeaders(response), label).toEqual(SECURITY_HEADERS);
      const html = await response.text();
      expect(html, label).toMatch(/^<!DOCTYPE html>/);
      expect(html, label).toContain("PUBLIC_ORIGIN is not set");
    }
    expect((await startSetup(league, token)).status).toBe(503);
    expect(await league.query("SELECT id FROM challenges")).toEqual([]);
  }

  // With PUBLIC_ORIGIN set, a docker league serves normally.
  const token = randomToken();
  const league = await freshLeague({
    RUNTIME: "docker",
    SETUP_TOKEN: token,
    PUBLIC_ORIGIN: ORIGIN,
  });
  expect((await league.fetch("/setup")).status).toBe(200);
});
