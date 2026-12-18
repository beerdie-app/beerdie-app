// SPEC.md §3.4 "Sessions": 90 days, sliding once more than a day has passed since the
// session was last seen; sign-out deletes the row as well as the cookie.
import { expect, it } from "vitest";
import {
  blob,
  DAY,
  freshLeague,
  randomToken,
  setupAdmin,
  signIn,
  T0,
  type TestLeague,
} from "./helpers/league";
import { fromBase64url, SoftAuthenticator, sha256 } from "./helpers/soft-authenticator";

const TTL = 90 * DAY;

async function signedUp(): Promise<{
  league: TestLeague;
  cookie: string;
  sessionToken: string;
  authenticator: SoftAuthenticator;
}> {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const authenticator = new SoftAuthenticator();
  const { response, cookie, sessionToken } = await setupAdmin(league, { token, authenticator });
  expect(response.status).toBe(200);
  return { league, cookie, sessionToken, authenticator };
}

function home(league: TestLeague, cookie: string): Promise<Response> {
  return league.fetch("/", { headers: { Cookie: cookie } });
}

it("expired session redirects to sign-in", async () => {
  // A league each, so the visit just before expiry doesn't slide the one at expiry.
  const before = await signedUp();
  before.league.clock.now = T0 + TTL - 1;
  const lastMoment = await home(before.league, before.cookie);
  expect(lastMoment.status).toBe(200);

  const at = await signedUp();
  at.league.clock.now = T0 + TTL;
  const expired = await home(at.league, at.cookie);
  expect(expired.status).toBe(303);
  expect(expired.headers.get("location")).toBe("/signin");

  const page = await at.league.fetch("/signin");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('data-webauthn="signin"');
});

it("session expiry slides after a day", async () => {
  const { league, cookie, sessionToken } = await signedUp();
  const session = () =>
    league.query<{ expires_at: number; last_seen_at: number }>(
      "SELECT expires_at, last_seen_at FROM sessions",
    );

  // Exactly a day later: no write, no new cookie.
  league.clock.now = T0 + DAY;
  const sameDay = await home(league, cookie);
  expect(sameDay.status).toBe(200);
  expect(sameDay.headers.get("set-cookie")).toBeNull();
  expect(await session()).toEqual([{ expires_at: T0 + TTL, last_seen_at: T0 }]);

  // More than a day: 90 days from now, and the browser's cookie is extended to match.
  const later = T0 + DAY + 1;
  league.clock.now = later;
  const nextDay = await home(league, cookie);
  expect(nextDay.status).toBe(200);
  const [pair, ...attributes] = (nextDay.headers.get("set-cookie") ?? "").split("; ");
  expect(pair).toBe(`__Host-bd_session=${sessionToken}`);
  expect(attributes.sort()).toEqual(
    ["HttpOnly", "Max-Age=7776000", "Path=/", "SameSite=Lax", "Secure"].sort(),
  );
  expect(await session()).toEqual([{ expires_at: later + TTL, last_seen_at: later }]);

  // Still signed in after the original expiry.
  league.clock.now = T0 + TTL;
  expect((await home(league, cookie)).status).toBe(200);
});

it("a new session deletes expired ones", async () => {
  // Setup's session, from T0, and a sign-in's, 89 days later.
  const { league, authenticator } = await signedUp();
  // Another player's session, expired after a day, so the purge isn't only the signing-in
  // player's. Written directly: there are no invites before S4.
  await league.query(
    "INSERT INTO players (display_name, webauthn_user_id, created_at) VALUES ('Bo', randomblob(16), ?)",
    T0,
  );
  await league.query(
    `INSERT INTO sessions (token_hash, player_id, created_at, expires_at, last_seen_at)
     SELECT randomblob(32), id, ?, ?, ? FROM players WHERE display_name = 'Bo'`,
    T0 + 1,
    T0 + DAY,
    T0 + 1,
  );
  league.clock.now = T0 + 89 * DAY;
  expect((await signIn(league, authenticator)).response.status).toBe(200);

  // Setup's session expires exactly now; the sign-in's has a day left.
  league.clock.now = T0 + TTL;
  expect((await signIn(league, authenticator)).response.status).toBe(200);
  expect(await league.query("SELECT created_at FROM sessions ORDER BY created_at")).toEqual([
    { created_at: T0 + 89 * DAY },
    { created_at: T0 + TTL },
  ]);
});

it("sign-out deletes the session server-side", async () => {
  const { league, cookie, sessionToken, authenticator } = await signedUp();
  // The same player on a second device.
  const other = await signIn(league, authenticator);
  expect(other.response.status).toBe(200);

  const page = await home(league, cookie);
  expect(await page.text()).toMatch(/<form method="post" action="\/signout">/);

  const response = await league.fetch("/signout", {
    method: "POST",
    headers: { Cookie: cookie },
  });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/signin");
  const [pair, ...attributes] = (response.headers.get("set-cookie") ?? "").split("; ");
  expect(pair).toBe("__Host-bd_session=");
  expect(attributes).toContain("Max-Age=0");

  // The row is gone, so the old cookie no longer works even if a browser kept it.
  const hashes = await league.query("SELECT token_hash FROM sessions");
  expect(hashes.map((row) => blob(row.token_hash))).not.toContainEqual(
    await sha256(fromBase64url(sessionToken)),
  );
  expect(hashes).toHaveLength(1);
  const stale = await home(league, cookie);
  expect(stale.status).toBe(303);
  expect(stale.headers.get("location")).toBe("/signin");

  // The other device stays signed in.
  expect((await home(league, other.cookie)).status).toBe(200);
});
