import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { readConfig } from "../src/config";
import {
  blob,
  DAY,
  freshLeague,
  jsonPost,
  MINUTE,
  ORIGIN,
  randomToken,
  setupAdmin,
  setupOptions,
  startSetup,
  T0,
} from "./helpers/league";
import { fromBase64url, SoftAuthenticator, sha256 } from "./helpers/soft-authenticator";

const WINDOW = 15 * MINUTE;

it("setup refuses when the token is unset or weak", async () => {
  // Guessing is stopped by the token's size, not by the failure count (SPEC.md §3.4):
  // at least 32 characters, at least 8 of them different.
  const weak = [
    null,
    "abcdefghijklmnopqrstuvwxyz01234", // 31 characters
    "abcdefg".repeat(5), // 35 characters, 7 different
  ];
  for (const token of weak) {
    const league = await freshLeague({ SETUP_TOKEN: token });
    const page = await league.fetch("/setup");
    expect(page.status, String(token)).toBe(503);
    expect(await page.text(), String(token)).toContain("SETUP_TOKEN");

    const options = await startSetup(league, token ?? "");
    expect(options.status, String(token)).toBe(503);
    const register = await league.fetch("/setup/register", jsonPost({}));
    expect(register.status, String(token)).toBe(503);
    expect(await league.query("SELECT * FROM challenges"), String(token)).toEqual([]);
  }

  for (const token of [
    "abcdefghijklmnopqrstuvwxyz012345", // 32 characters
    "abcdefgh".repeat(4), // 32 characters, 8 different
  ]) {
    const league = await freshLeague({ SETUP_TOKEN: token });
    expect((await league.fetch("/setup")).status, token).toBe(200);
    expect((await startSetup(league, token)).status, token).toBe(200);
  }
});

it("wrong token is 403 and the sixth failure is 429", async () => {
  const token = randomToken();
  const wrong = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });

  for (let failure = 1; failure <= 5; failure++) {
    const response = await startSetup(league, wrong);
    expect(response.status, `failure ${failure}`).toBe(403);
  }
  const sixth = await startSetup(league, wrong);
  expect(sixth.status).toBe(429);
  expect(sixth.headers.get("retry-after")).toBe("900");

  league.clock.now = T0 + WINDOW - 1;
  const last = await startSetup(league, wrong);
  expect(last.status).toBe(429);
  expect(last.headers.get("retry-after")).toBe("1");
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);

  // The window resets 15 minutes after the first failure.
  league.clock.now = T0 + WINDOW;
  expect((await startSetup(league, wrong)).status).toBe(403);
});

it("the correct token works while the failure limit holds", async () => {
  // Anyone can send wrong tokens, so a full count must not lock the owner out.
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  for (let failure = 1; failure <= 6; failure++) await startSetup(league, randomToken());
  expect((await startSetup(league, randomToken())).status).toBe(429);

  const { response } = await setupAdmin(league, { token });
  expect(response.status).toBe(200);
  expect(await league.query("SELECT display_name, is_admin FROM players")).toEqual([
    { display_name: "Ada", is_admin: 1 },
  ]);
});

it("setup creates an admin, season 1, default rules and a session", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });

  const { response, cookie, sessionToken, options, credential } = await setupAdmin(league, {
    token,
    displayName: "  Ada  ",
  });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ redirect: "/" });
  const [pair, ...attributes] = (response.headers.get("set-cookie") ?? "").split("; ");
  expect(pair).toMatch(/^__Host-bd_session=[A-Za-z0-9_-]{43}$/);
  expect(attributes.sort()).toEqual(
    ["HttpOnly", "Max-Age=7776000", "Path=/", "SameSite=Lax", "Secure"].sort(),
  );

  const [player, ...otherPlayers] = await league.query("SELECT * FROM players");
  expect(otherPlayers).toEqual([]);
  expect({ ...player, webauthn_user_id: blob(player?.webauthn_user_id) }).toEqual({
    id: 1,
    display_name: "Ada",
    display_name_key: "ada",
    webauthn_user_id: fromBase64url(options.user.id),
    is_admin: 1,
    status: "active",
    anonymized: 0,
    created_at: T0,
    removed_at: null,
  });
  expect(options.user.id).toMatch(/^[A-Za-z0-9_-]{22}$/);

  const passkeys = await league.query("SELECT * FROM passkeys");
  expect(passkeys).toHaveLength(1);
  expect({ ...passkeys[0], credential_id: blob(passkeys[0]?.credential_id) }).toEqual({
    id: 1,
    player_id: 1,
    credential_id: fromBase64url(credential.rawId),
    public_key_jwk: expect.any(String),
    alg: -7,
    sign_count: 0,
    created_at: T0,
    last_used_at: null,
  });

  expect(await league.query("SELECT * FROM seasons")).toEqual([
    { id: 1, name: "Season 1", started_at: T0, started_by: 1 },
  ]);
  expect(await league.query("SELECT * FROM rules")).toEqual([
    {
      id: 1,
      target: 7,
      win_by: 2,
      sink_rule: "tally",
      sink_points: null,
      created_by: 1,
      created_at: T0,
    },
  ]);

  const sessions = await league.query("SELECT * FROM sessions");
  expect(sessions.map((row) => ({ ...row, token_hash: blob(row.token_hash) }))).toEqual([
    {
      // The SHA-256 of the token's 32 bytes, not of their base64url text.
      token_hash: await sha256(fromBase64url(sessionToken)),
      player_id: 1,
      created_at: T0,
      expires_at: T0 + 90 * DAY,
      last_seen_at: T0,
    },
  ]);

  const meta = await league.query<{ key: string; value: SqlStorageValue }>(
    "SELECT key, value FROM meta WHERE key IN ('origin', 'setup_token_hash') ORDER BY key",
  );
  expect(meta.map(({ key, value }) => [key, key === "origin" ? value : blob(value)])).toEqual([
    ["origin", ORIGIN],
    ["setup_token_hash", await sha256(token)],
  ]);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);

  // Signed in: the members-only home page.
  const home = await league.fetch("/", { headers: { Cookie: cookie } });
  expect(home.status).toBe(200);
  expect(home.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  const html = await home.text();
  expect(html).toMatch(/^<!DOCTYPE html>/);
  expect(html).toContain("Ada");
});

it("setup is 404 once used", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  expect((await setupAdmin(league, { token })).response.status).toBe(200);

  expect((await league.fetch("/setup")).status).toBe(404);
  expect((await startSetup(league, token, "Eve")).status).toBe(404);
  // A registration that would otherwise pass: a second setup run on its own league
  // provides a valid-looking credential.
  const other = await freshLeague({ SETUP_TOKEN: token });
  const { credential } = await setupAdmin(other, { token, authenticator: new SoftAuthenticator() });
  expect((await league.fetch("/setup/register", jsonPost(credential))).status).toBe(404);

  // Failed attempts after setup don't touch the rate limit either.
  expect(await league.query("SELECT * FROM rate_limits")).toEqual([]);
  expect(await league.query("SELECT id FROM players")).toEqual([{ id: 1 }]);
});

it("a request body over 16 KB is refused", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const response = await league.fetch(
    "/setup/options",
    jsonPost({ token, displayName: "Ada", padding: "x".repeat(16 * 1024) }),
  );
  expect(response.status).toBe(413);
});

it("display names are trimmed, 1 to 24 characters, with no control characters", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  for (const displayName of ["", "   ", "x".repeat(25), "Ada\u0000", "A\nda", 7, null]) {
    const response = await league.fetch("/setup/options", jsonPost({ token, displayName }));
    expect(response.status, JSON.stringify(displayName)).toBe(400);
  }
  // 24 code points, some outside the BMP.
  expect((await startSetup(league, token, `${"🍺".repeat(4)}${"x".repeat(20)}`)).status).toBe(200);
});

it("a setup started before the token was rotated cannot finish", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const options = await setupOptions(league, token);
  const credential = await new SoftAuthenticator().register(options, { origin: ORIGIN });

  // The deployer rotates SETUP_TOKEN while the ceremony is in progress.
  await runInDurableObject(league.stub, (instance) => {
    instance.config = readConfig({
      RUNTIME: "cloudflare",
      SETUP_TOKEN: randomToken(),
      PUBLIC_ORIGIN: null,
    });
  });
  const response = await league.fetch("/setup/register", jsonPost(credential));
  expect(await response.json()).toEqual({ error: "setup token changed" });
  expect(response.status).toBe(400);
  expect(await league.query("SELECT id FROM players")).toEqual([]);
});
