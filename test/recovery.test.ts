// SPEC.md §3.4 "Recovery": whoever holds the hosting account rotates SETUP_TOKEN, and
// /setup opens once more. They enter the new token and an active player's name, and
// register a passkey for that player, who becomes admin. Their old passkeys and sessions
// are revoked.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { finishSetup } from "../src/auth/setup";
import { parseRegistrationJSON } from "../src/auth/webauthn";
import {
  adminLeague,
  blob,
  createInvite,
  createReenroll,
  DAY,
  jsonPost,
  leagueContext,
  leagueWithPlayers,
  ORIGIN,
  promote,
  randomToken,
  removePlayer,
  rotateSetupToken,
  setupAdmin,
  setupOptions,
  signIn,
  startInvite,
  startSetup,
  T0,
  type TestLeague,
} from "./helpers/league";
import { fromBase64url, SoftAuthenticator, sha256 } from "./helpers/soft-authenticator";

const NO_SUCH_PLAYER = { error: "no active player has that display name" };
const INVALID_INVITE = { error: "invalid invite: ask an admin for a new link" };
const INVALID_NAME = {
  error: "display name must be 1 to 24 characters, with no control, zero-width or bidi characters",
};

function get(league: TestLeague, path: string, cookie: string): Promise<Response> {
  return league.fetch(path, { headers: { Cookie: cookie } });
}

async function expectSignInRedirect(response: Response) {
  await response.arrayBuffer();
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/signin");
}

it("rotated token reopens setup once and revokes the chosen player's old passkeys", async () => {
  const { league, token, admin, players } = await leagueWithPlayers(["Bo"]);
  const [ada] = await league.query("SELECT webauthn_user_id FROM players WHERE id = 1");
  const secondDevice = await signIn(league, admin.authenticator);
  expect(secondDevice.response.status).toBe(200);
  // Closed while the token is the one setup used.
  expect((await league.fetch("/setup")).status).toBe(404);

  league.clock.now = T0 + DAY;
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);

  const page = await league.fetch("/setup");
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Recover admin access");
  expect(html).toContain('action="/setup/options" data-webauthn="register"');
  expect(html).toContain('data-finish="/setup/register"');
  // The page is public, so it never lists the players.
  expect(html).not.toContain("Ada");
  expect(html).not.toMatch(/\bBo\b/);
  // The old token is just a wrong one now.
  expect((await startSetup(league, token, "Ada")).status).toBe(403);

  // The name is matched like any display name: case doesn't matter.
  const fresh = new SoftAuthenticator(-257);
  const recovered = await setupAdmin(league, {
    token: newToken,
    displayName: "ADA",
    authenticator: fresh,
  });
  expect(await recovered.response.json()).toEqual({ redirect: "/" });
  expect(recovered.response.status).toBe(200);
  // Ada's own user handle, so her device replaces the passkey it may still hold.
  expect(fromBase64url(recovered.options.user.id)).toEqual(blob(ada?.webauthn_user_id));
  expect(recovered.options.user.displayName).toBe("Ada");
  expect(recovered.options.rp.id).toBe("league.test");
  expect((await get(league, "/admin", recovered.cookie)).status).toBe(200);

  // Ada's old sessions and passkey are revoked.
  for (const cookie of [admin.cookie, secondDevice.cookie]) {
    await expectSignInRedirect(await get(league, "/", cookie));
  }
  const old = await signIn(league, admin.authenticator);
  expect(await old.response.json()).toEqual({ error: "unknown credential" });
  expect((await signIn(league, fresh)).response.status).toBe(200);
  const passkeys = await league.query("SELECT player_id, credential_id FROM passkeys ORDER BY id");
  expect(passkeys.map((row) => ({ ...row, credential_id: blob(row.credential_id) }))).toEqual([
    { player_id: 2, credential_id: expect.any(Uint8Array) },
    { player_id: 1, credential_id: fromBase64url(recovered.credential.rawId) },
  ]);
  // Nobody else is touched, and no player is added.
  expect((await get(league, "/", players.Bo.cookie)).status).toBe(200);
  expect(await league.query("SELECT id, display_name, is_admin FROM players ORDER BY id")).toEqual([
    { id: 1, display_name: "Ada", is_admin: 1 },
    { id: 2, display_name: "Bo", is_admin: 0 },
  ]);
  const [stored] = await league.query("SELECT value FROM meta WHERE key = 'setup_token_hash'");
  expect(blob(stored?.value)).toEqual(await sha256(newToken));
  expect(await league.query("SELECT actor_id, action, target FROM audit_log WHERE id > 1")).toEqual(
    [{ actor_id: null, action: "admin.recover", target: "player:1" }],
  );

  // Once: setup is closed again for this token.
  expect((await league.fetch("/setup")).status).toBe(404);
  expect((await startSetup(league, newToken, "Ada")).status).toBe(404);
  // Rotating it again opens it once more.
  await rotateSetupToken(league, randomToken());
  expect((await league.fetch("/setup")).status).toBe(200);
});

it("recovery can make any active player an admin", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);

  const bo = await setupAdmin(league, { token: newToken, displayName: "Bo" });
  expect(bo.response.status).toBe(200);
  expect(await (await get(league, "/", bo.cookie)).text()).toContain("Signed in as Bo (admin).");
  await expectSignInRedirect(await get(league, "/", players.Bo.cookie));
  // Ada stays an admin, and signed in.
  expect((await get(league, "/admin", admin.cookie)).status).toBe(200);
  expect(await league.query("SELECT id, is_admin FROM players ORDER BY id")).toEqual([
    { id: 1, is_admin: 1 },
    { id: 2, is_admin: 1 },
  ]);
});

it("recovery needs an active player's name", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy"]);
  expect((await removePlayer(league, admin.cookie, 3)).status).toBe(303);
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);

  // Answered only after the token check, so nobody without it learns who plays.
  for (const name of ["Eve", "Cy"]) {
    const response = await startSetup(league, newToken, name);
    expect(await response.json(), name).toEqual(NO_SUCH_PLAYER);
    expect(response.status, name).toBe(404);
  }
  for (const name of ["", "x".repeat(25), "Bo\u200B"]) {
    const response = await startSetup(league, newToken, name);
    expect(await response.json(), JSON.stringify(name)).toEqual(INVALID_NAME);
    expect(response.status, JSON.stringify(name)).toBe(400);
  }
  const unknown = await startSetup(league, randomToken(), "Eve");
  expect(unknown.status).toBe(403);

  // Only the wrong token counted, and no challenge was issued.
  expect(await league.query("SELECT bucket, count FROM rate_limits")).toEqual([
    { bucket: "setup", count: 1 },
  ]);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);
  expect((await league.fetch("/setup")).status).toBe(200);
});

it("a wrong token during recovery is 403 and counted, and the right one still works", async () => {
  const { league } = await adminLeague();
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);

  for (let failure = 1; failure <= 5; failure++) {
    expect((await startSetup(league, randomToken(), "Ada")).status, `failure ${failure}`).toBe(403);
  }
  const sixth = await startSetup(league, randomToken(), "Ada");
  expect(sixth.status).toBe(429);
  expect(sixth.headers.get("retry-after")).toBe("900");

  expect((await setupAdmin(league, { token: newToken })).response.status).toBe(200);
});

it("setup stays closed after setup unless the token is rotated to a strong one", async () => {
  const { league, token } = await adminLeague();

  // Unset: nothing to recover with.
  await rotateSetupToken(league, null);
  expect((await league.fetch("/setup")).status).toBe(404);
  expect((await startSetup(league, token)).status).toBe(404);
  expect((await league.fetch("/setup/register", jsonPost({}))).status).toBe(404);

  // Rotated to a weak token: the page says why it refuses.
  const weak = "abcdefg".repeat(5);
  await rotateSetupToken(league, weak);
  const page = await league.fetch("/setup");
  expect(page.status).toBe(503);
  expect(await page.text()).toContain("SETUP_TOKEN");
  expect((await startSetup(league, weak)).status).toBe(503);

  // Back to the token setup used: closed.
  await rotateSetupToken(league, token);
  expect((await league.fetch("/setup")).status).toBe(404);
  expect(await league.query("SELECT * FROM rate_limits")).toEqual([]);
});

it("a recovery can't finish once another has, or for a player removed since", async () => {
  const { league } = await leagueWithPlayers(["Bo"]);
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);

  // Two ceremonies, say on two devices: the first to finish wins.
  const first = await setupOptions(league, newToken, "Ada");
  const second = await setupOptions(league, newToken, "Ada");
  const forBo = await setupOptions(league, newToken, "Bo");
  const winner = await new SoftAuthenticator().register(first, { origin: ORIGIN });
  const won = await league.fetch("/setup/register", jsonPost(winner));
  expect(won.status).toBe(200);
  const late = await new SoftAuthenticator().register(second, { origin: ORIGIN });
  expect((await league.fetch("/setup/register", jsonPost(late))).status).toBe(404);

  // Reopened, a recovery for Bo is started, and Bo is removed while its passkey is being
  // checked, after its challenge was used. Removal drops a challenge still waiting ("removing
  // a player drops a recovery started for them"), so this is staged by marking Bo removed
  // directly: the transaction must refuse on its own.
  const again = randomToken();
  await rotateSetupToken(league, again);
  const forRemoved = await setupOptions(league, again, "Bo");
  await league.query("UPDATE players SET status = 'removed', removed_at = ? WHERE id = 2", T0);
  const removed = await new SoftAuthenticator().register(forRemoved, { origin: ORIGIN });
  expect((await league.fetch("/setup/register", jsonPost(removed))).status).toBe(404);
  // And one started under the previous token can't finish under this one.
  const stale = await new SoftAuthenticator().register(forBo, { origin: ORIGIN });
  const staleResponse = await league.fetch("/setup/register", jsonPost(stale));
  expect(await staleResponse.json()).toEqual({ error: "setup token changed" });

  expect(await league.query("SELECT player_id, credential_id FROM passkeys ORDER BY id")).toEqual([
    { player_id: 2, credential_id: expect.anything() },
    { player_id: 1, credential_id: expect.anything() },
  ]);
  expect(await league.query("SELECT id, is_admin, status FROM players ORDER BY id")).toEqual([
    { id: 1, is_admin: 1, status: "active" },
    { id: 2, is_admin: 0, status: "removed" },
  ]);
});

it("recovery revokes the links that could undo it", async () => {
  // Whoever had Ada's lost device or session could have made a re-enroll link for her,
  // to take her account back once she recovers it, or any other link with her admin role.
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  await promote(league, admin.cookie, 2);
  const forAda = await createReenroll(league, admin.cookie, 1);
  const forBo = await createReenroll(league, admin.cookie, 2);
  const byAda = await createInvite(league, admin.cookie, "Eve");
  const byBo = await createInvite(league, players.Bo.cookie, "Fay");
  for (const link of [forAda, forBo, byAda, byBo]) expect(link.response.status).toBe(200);

  league.clock.now = T0 + DAY;
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);
  expect((await setupAdmin(league, { token: newToken })).response.status).toBe(200);

  for (const link of [forAda, forBo, byAda]) {
    const response = await startInvite(league, link.token);
    expect(await response.json()).toEqual(INVALID_INVITE);
    expect(response.status).toBe(403);
  }
  // Bo's own link has nothing to do with Ada's account.
  expect((await startInvite(league, byBo.token)).status).toBe(200);
  expect(
    await league.query("SELECT id, created_by, revoked_at FROM invites WHERE id > 1 ORDER BY id"),
  ).toEqual([
    { id: 2, created_by: 1, revoked_at: T0 + DAY },
    { id: 3, created_by: 1, revoked_at: T0 + DAY },
    { id: 4, created_by: 1, revoked_at: T0 + DAY },
    { id: 5, created_by: 2, revoked_at: null },
  ]);
});

it("a token that setup or a recovery used never reopens setup", async () => {
  // As when a one-off override recovers admin, and a later restart picks the old token up
  // from .env again: whoever still has that one must not get in with it.
  const { league, token: first } = await adminLeague();
  const second = randomToken();
  await rotateSetupToken(league, second);
  expect((await setupAdmin(league, { token: second })).response.status).toBe(200);

  for (const token of [first, second]) {
    await rotateSetupToken(league, token);
    expect((await league.fetch("/setup")).status).toBe(404);
    expect((await startSetup(league, token, "Ada")).status).toBe(404);
  }
  await rotateSetupToken(league, randomToken());
  expect((await league.fetch("/setup")).status).toBe(200);
  const used = await league.query("SELECT token_hash FROM setup_tokens ORDER BY rowid");
  expect(used.map(({ token_hash }) => blob(token_hash))).toEqual([
    await sha256(first),
    await sha256(second),
  ]);
});

it("whitespace around a used token doesn't reopen setup", async () => {
  // `echo "$TOKEN" | wrangler secret put` stores a trailing newline, and a CRLF .env a
  // trailing CR. Redeploying the same token that way changes no one's access, so it must
  // not count as a new token: whoever knew the old one would get back in with it.
  const { league, token } = await adminLeague();
  for (const variant of [`${token}\n`, `${token}\r\n`, ` ${token} `]) {
    await rotateSetupToken(league, variant);
    expect((await league.fetch("/setup")).status).toBe(404);
    expect((await startSetup(league, variant, "Ada")).status).toBe(404);
  }
});

it("the recovery transaction checks again that recovery is open", async () => {
  // The route turns a late ceremony away before verifying it, but another recovery can
  // finish during the passkey check's awaits, so the transaction must refuse it too.
  const { league } = await leagueWithPlayers(["Bo"]);
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);
  const forAda = await setupOptions(league, newToken, "Ada");
  const forBo = await setupOptions(league, newToken, "Bo");
  const won = await new SoftAuthenticator().register(forAda, { origin: ORIGIN });
  expect((await league.fetch("/setup/register", jsonPost(won))).status).toBe(200);

  const late = parseRegistrationJSON(
    await new SoftAuthenticator().register(forBo, { origin: ORIGIN }),
  );
  expect(late).not.toBeNull();
  const result = await runInDurableObject(league.stub, (instance, state) =>
    late ? finishSetup(leagueContext(instance, state), ORIGIN, late) : undefined,
  );
  expect(result).toBeNull();
  expect(await league.query("SELECT id, is_admin FROM players ORDER BY id")).toEqual([
    { id: 1, is_admin: 1 },
    { id: 2, is_admin: 0 },
  ]);
  expect(await league.query("SELECT player_id FROM passkeys ORDER BY id")).toEqual([
    { player_id: 2 },
    { player_id: 1 },
  ]);
});

it("removing a player drops a recovery started for them", async () => {
  // Its challenge holds the player's name; it could never finish, and an anonymized name
  // must not wait in it for the next purge.
  const { league, admin } = await leagueWithPlayers(["Bo"]);
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);
  const options = await setupOptions(league, newToken, "Bo");
  expect(await league.query("SELECT purpose FROM challenges")).toEqual([{ purpose: "setup" }]);

  expect((await removePlayer(league, admin.cookie, 2, { anonymize: true })).status).toBe(303);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);
  const late = await new SoftAuthenticator().register(options, { origin: ORIGIN });
  const response = await league.fetch("/setup/register", jsonPost(late));
  expect(await response.json()).toEqual({ error: "unknown challenge" });
});
