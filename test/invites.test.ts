// SPEC.md §3.4 "Invites": an admin's single-use link, with the token in its fragment,
// enrolls a new player's passkey and signs them in. Failed redemptions are counted
// globally, but a valid invite always works.
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import {
  createInvite as createInviteService,
  listOpenInvites as listOpenInvitesService,
  revokeInvite as revokeInviteService,
} from "../src/auth/invites";
import {
  acceptInvite,
  adminLeague,
  blob,
  createInvite,
  DAY,
  inviteOptions,
  jsonPost,
  leagueContext,
  MINUTE,
  ORIGIN,
  randomToken,
  revokeInvite,
  sessionActor,
  signinOptions,
  startInvite,
  T0,
  type TestLeague,
} from "./helpers/league";
import { FLAG_UV, fromBase64url, SoftAuthenticator, sha256 } from "./helpers/soft-authenticator";

const WEEK = 7 * DAY;
const WINDOW = 15 * MINUTE;
const INVALID = { error: "invalid invite: ask an admin for a new link" };
const STALE = { error: "invite no longer valid: ask an admin for a new link" };

function home(league: TestLeague, cookie: string): Promise<Response> {
  return league.fetch("/", { headers: { Cookie: cookie } });
}

function playerNames(league: TestLeague) {
  return league.query("SELECT display_name FROM players ORDER BY id");
}

// The names in the admin page's open-invites table, in order.
function openInviteNames(html: string): string[] {
  return [...html.matchAll(/<tr><td>([^<]*)<\/td>/g)].map((match) => match[1] ?? "");
}

it("invite enrolls a new player and signs them in", async () => {
  const { league, admin } = await adminLeague();

  const created = await createInvite(league, admin.cookie, "Bo");
  expect(created.response.status).toBe(200);
  expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(created.html).toContain(`value="${ORIGIN}/invite#${created.token}"`);
  // The link is shown once, so nothing may keep a copy of the page.
  expect(created.response.headers.get("cache-control")).toBe("private, no-store");
  // Only the SHA-256 of the token's 32 bytes is stored.
  const invites = await league.query("SELECT * FROM invites");
  expect(invites.map((row) => ({ ...row, token_hash: blob(row.token_hash) }))).toEqual([
    {
      id: 1,
      token_hash: await sha256(fromBase64url(created.token)),
      kind: "new",
      display_name: "Bo",
      player_id: null,
      created_by: 1,
      created_at: T0,
      expires_at: T0 + WEEK,
      used_at: null,
      revoked_at: null,
    },
  ]);

  // The page the link opens. The fragment never reaches the server, so app.js copies it
  // into the form.
  const page = await league.fetch("/invite");
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('action="/invite/options" data-webauthn="register"');
  expect(html).toContain('data-finish="/invite/register"');
  expect(html).toMatch(/<input type="hidden" name="token" data-from-fragment[^>]*>/);

  league.clock.now = T0 + MINUTE;
  const { response, cookie, options, credential } = await acceptInvite(league, created.token);
  expect(await response.json()).toEqual({ redirect: "/" });
  expect(response.status).toBe(200);
  expect(options.user.displayName).toBe("Bo");
  expect(options.rp.id).toBe("league.test");
  expect(options.authenticatorSelection).toEqual({
    residentKey: "required",
    requireResidentKey: true,
    userVerification: "required",
  });

  const [, bo, ...others] = await league.query("SELECT * FROM players ORDER BY id");
  expect(others).toEqual([]);
  expect({ ...bo, webauthn_user_id: blob(bo?.webauthn_user_id) }).toEqual({
    id: 2,
    display_name: "Bo",
    display_name_key: "bo",
    webauthn_user_id: fromBase64url(options.user.id),
    is_admin: 0,
    status: "active",
    anonymized: 0,
    created_at: T0 + MINUTE,
    removed_at: null,
  });
  const passkeys = await league.query("SELECT player_id, credential_id FROM passkeys ORDER BY id");
  expect(passkeys.map((row) => ({ ...row, credential_id: blob(row.credential_id) }))).toEqual([
    { player_id: 1, credential_id: expect.any(Uint8Array) },
    { player_id: 2, credential_id: fromBase64url(credential.rawId) },
  ]);
  expect(await league.query("SELECT used_at, revoked_at FROM invites")).toEqual([
    { used_at: T0 + MINUTE, revoked_at: null },
  ]);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);

  // Signed in as Bo, who is not an admin.
  const signedIn = await home(league, cookie);
  expect(signedIn.status).toBe(200);
  const greeting = await signedIn.text();
  expect(greeting).toContain("Signed in as Bo.");
  expect(greeting).not.toContain('href="/admin"');
  const sessions = await league.query("SELECT player_id FROM sessions ORDER BY created_at");
  expect(sessions).toEqual([{ player_id: 1 }, { player_id: 2 }]);
});

it("invite works once", async () => {
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");

  // Two ceremonies from the same link, say on two devices. Both get options: nothing is
  // used until a passkey is registered.
  const raced = await inviteOptions(league, token);
  const first = await acceptInvite(league, token);
  expect(first.response.status).toBe(200);

  // The second finishes after the first, so the invite is used by then.
  const credential = await new SoftAuthenticator().register(raced, { origin: ORIGIN });
  const late = await league.fetch("/invite/register", jsonPost(credential));
  expect(await late.json()).toEqual(STALE);
  expect(late.status).toBe(409);
  expect(late.headers.get("set-cookie")).toBeNull();

  // And the link is refused from the start.
  const again = await startInvite(league, token);
  expect(await again.json()).toEqual(INVALID);
  expect(again.status).toBe(403);

  expect(await playerNames(league)).toEqual([{ display_name: "Ada" }, { display_name: "Bo" }]);
  expect(await league.query("SELECT player_id FROM passkeys ORDER BY id")).toEqual([
    { player_id: 1 },
    { player_id: 2 },
  ]);
});

it("expired invite fails", async () => {
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");

  // Its last moment: the options are issued, but the passkey arrives once it has expired.
  league.clock.now = T0 + WEEK - 1;
  const options = await inviteOptions(league, token);
  league.clock.now = T0 + WEEK;
  const credential = await new SoftAuthenticator().register(options, { origin: ORIGIN });
  const late = await league.fetch("/invite/register", jsonPost(credential));
  expect(await late.json()).toEqual(STALE);
  expect(late.status).toBe(409);

  const expired = await startInvite(league, token);
  expect(await expired.json()).toEqual(INVALID);
  expect(expired.status).toBe(403);
  expect(await playerNames(league)).toEqual([{ display_name: "Ada" }]);

  // Its name is free again.
  expect((await createInvite(league, admin.cookie, "Bo")).response.status).toBe(200);
});

it("revoked invite fails", async () => {
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");
  const options = await inviteOptions(league, token);

  league.clock.now = T0 + MINUTE;
  const revoked = await revokeInvite(league, admin.cookie, 1);
  expect(revoked.status).toBe(303);
  expect(revoked.headers.get("location")).toBe("/admin");
  expect(await league.query("SELECT used_at, revoked_at FROM invites")).toEqual([
    { used_at: null, revoked_at: T0 + MINUTE },
  ]);

  // A ceremony already under way can't finish...
  const credential = await new SoftAuthenticator().register(options, { origin: ORIGIN });
  const late = await league.fetch("/invite/register", jsonPost(credential));
  expect(await late.json()).toEqual(STALE);
  expect(late.status).toBe(409);
  // ...and the link is refused from the start.
  const refused = await startInvite(league, token);
  expect(await refused.json()).toEqual(INVALID);
  expect(refused.status).toBe(403);
  expect(await playerNames(league)).toEqual([{ display_name: "Ada" }]);

  // Its name is free again.
  expect((await createInvite(league, admin.cookie, "Bo")).response.status).toBe(200);
});

it("21st failed redemption is 429", async () => {
  const { league, admin } = await adminLeague();
  const { token: used } = await createInvite(league, admin.cookie, "Bo");
  expect((await acceptInvite(league, used)).response.status).toBe(200);

  // Every kind of failure counts: a used invite's token, malformed ones, wrong ones.
  const failures = [used, "", "not-a-token", ...Array.from({ length: 17 }, randomToken)];
  for (const [index, token] of failures.entries()) {
    const response = await startInvite(league, token);
    expect(await response.json(), `failure ${index + 1}`).toEqual(INVALID);
    expect(response.status, `failure ${index + 1}`).toBe(403);
  }
  const limited = await startInvite(league, randomToken());
  expect(await limited.json()).toEqual({ error: "too many invalid invites; try again later" });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("900");

  league.clock.now = T0 + WINDOW - 1;
  const last = await startInvite(league, randomToken());
  expect(last.status).toBe(429);
  expect(last.headers.get("retry-after")).toBe("1");
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);

  // The window resets 15 minutes after the first failure.
  league.clock.now = T0 + WINDOW;
  expect((await startInvite(league, randomToken())).status).toBe(403);
});

it("a valid invite works while the failure limit holds", async () => {
  // Anyone can send wrong tokens, so a full count must not stop new players joining.
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");
  for (let failure = 1; failure <= 20; failure++) await startInvite(league, randomToken());
  expect((await startInvite(league, randomToken())).status).toBe(429);

  const { response } = await acceptInvite(league, token);
  expect(response.status).toBe(200);
  expect(await playerNames(league)).toEqual([{ display_name: "Ada" }, { display_name: "Bo" }]);
});

it("invite token never appears in logs", async () => {
  const { league, admin } = await adminLeague();
  // Records what is logged; the originals still run.
  const log = vi.spyOn(console, "log");
  const error = vi.spyOn(console, "error");
  let token = "";
  let lines: string[];
  try {
    ({ token } = await createInvite(league, admin.cookie, "Bo"));
    await (await league.fetch("/invite")).arrayBuffer();
    // A failed redemption that carries most of the token, then the real one.
    await (await startInvite(league, `${token}x`)).arrayBuffer();
    expect((await acceptInvite(league, token)).response.status).toBe(200);
    // Read before mockRestore(), which clears the recorded calls.
    lines = [...log.mock.calls, ...error.mock.calls].map((args) => args.map(String).join(" "));
  } finally {
    log.mockRestore();
    error.mockRestore();
  }

  expect(token).not.toBe("");
  const logged = lines.join("\n");
  expect(logged).not.toContain(token);
  expect(logged).not.toContain(token.slice(0, 16));
  // The request log did run, one line per request, carrying the route pattern.
  expect(lines.map((line) => JSON.parse(line).route)).toEqual([
    "/admin/invites",
    "/invite",
    "/invite/options",
    "/invite/options",
    "/invite/register",
  ]);
});

it("members cannot create invites", async () => {
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");
  const bo = await acceptInvite(league, token);
  expect(bo.response.status).toBe(200);
  expect((await createInvite(league, admin.cookie, "Di")).response.status).toBe(200);

  const attempt = await createInvite(league, bo.cookie, "Cy");
  expect(attempt.response.status).toBe(403);
  expect(attempt.html).toBe("admins only");
  expect((await league.fetch("/admin", { headers: { Cookie: bo.cookie } })).status).toBe(403);
  expect((await revokeInvite(league, bo.cookie, 2)).status).toBe(403);

  // The service layer checks too, not only the route guard: for a member, and for an admin
  // removed while a request of theirs was under way (S5).
  await league.query(
    `INSERT INTO players (display_name, display_name_key, webauthn_user_id, is_admin, status, created_at)
     VALUES ('Cy', 'cy', randomblob(16), 1, 'removed', ?)`,
    T0,
  );
  const refusal = { ok: false, status: 403, error: "admins only" };
  for (const actor of [await sessionActor(league, 2), await sessionActor(league, 3)]) {
    const service = await runInDurableObject(league.stub, async (instance, state) => {
      const context = leagueContext(instance, state);
      return {
        create: await createInviteService(context, actor, "Eve"),
        revoke: revokeInviteService(context, actor, 2),
        list: listOpenInvitesService(context, actor),
      };
    });
    expect(service, `player ${actor.id}`).toEqual({
      create: refusal,
      revoke: refusal,
      list: refusal,
    });
  }
  expect(await league.query("SELECT display_name, used_at, revoked_at FROM invites")).toEqual([
    { display_name: "Bo", used_at: T0, revoked_at: null },
    { display_name: "Di", used_at: null, revoked_at: null },
  ]);
});

it("members see the player list", async () => {
  const { league, admin } = await adminLeague();
  const bo = await acceptInvite(league, (await createInvite(league, admin.cookie, "bo")).token);
  // A removed player (S5) is not listed.
  await league.query(
    `INSERT INTO players (display_name, display_name_key, webauthn_user_id, status, created_at)
     VALUES ('Cy', 'cy', randomblob(16), 'removed', ?)`,
    T0,
  );

  const page = await league.fetch("/players", { headers: { Cookie: bo.cookie } });
  expect(page.status).toBe(200);
  const html = await page.text();
  // Each name links to the player's page (S10).
  expect(
    [...html.matchAll(/<li><a href="\/players\/(\d+)">([^<]*)<\/a>([^<]*)<\/li>/g)].map(
      ([, id, name, mark]) => `${id} ${name}${mark}`,
    ),
  ).toEqual(["1 Ada (admin)", "2 bo"]);
  // Linked from the nav; the admin page only for admins.
  expect(html).toContain('<a href="/players">Players</a>');
  expect(html).not.toContain('href="/admin"');
  const adminHome = await (await home(league, admin.cookie)).text();
  expect(adminHome).toContain('<a href="/admin">Admin</a>');
});

it("admins list and revoke open invites", async () => {
  const { league, admin } = await adminLeague();
  expect((await createInvite(league, admin.cookie, "Di")).response.status).toBe(200);
  league.clock.now = T0 + DAY;
  const { token: bo } = await createInvite(league, admin.cookie, "Bo");
  await createInvite(league, admin.cookie, "Cy");
  await createInvite(league, admin.cookie, "Eve");
  expect((await acceptInvite(league, bo)).response.status).toBe(200);
  expect((await revokeInvite(league, admin.cookie, 3)).status).toBe(303);
  // Di's, from a week ago, has expired.
  league.clock.now = T0 + WEEK;

  const page = await league.fetch("/admin", { headers: { Cookie: admin.cookie } });
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(openInviteNames(html)).toEqual(["Eve"]);
  expect(html).toContain('<form method="post" action="/admin/invites/4/revoke">');

  // Only an open invite can be revoked: Di's expired, Bo's is used, Cy's is revoked.
  for (const id of [1, 2, 3]) {
    const response = await revokeInvite(league, admin.cookie, id);
    expect(response.status, `invite ${id}`).toBe(409);
    expect(await response.text(), `invite ${id}`).toContain(
      "That invite was already used, revoked or had expired.",
    );
  }
  for (const id of ["99", "abc", "04", "1e1"]) {
    const response = await revokeInvite(league, admin.cookie, id);
    expect(response.status, `invite ${id}`).toBe(404);
  }
  expect(await league.query("SELECT id FROM invites WHERE revoked_at IS NOT NULL")).toEqual([
    { id: 3 },
  ]);

  expect((await revokeInvite(league, admin.cookie, 4)).status).toBe(303);
  const empty = await (await league.fetch("/admin", { headers: { Cookie: admin.cookie } })).text();
  expect(openInviteNames(empty)).toEqual([]);
  expect(empty).toContain("No open invites.");
});

it("a malformed invite request is 400 and not counted", async () => {
  const { league } = await adminLeague();
  const bodies: (RequestInit & { label: string })[] = [
    { label: "no token", ...jsonPost({}) },
    { label: "numeric token", ...jsonPost({ token: 7 }) },
    { label: "array", ...jsonPost([]) },
    // What the form sends without JavaScript.
    {
      label: "form",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "token=abc",
    },
  ];
  for (const { label, ...init } of bodies) {
    const response = await league.fetch("/invite/options", init);
    expect(await response.json(), label).toEqual({ error: "malformed request" });
    expect(response.status, label).toBe(400);
  }
  const register = await league.fetch("/invite/register", jsonPost({}));
  expect(await register.json()).toEqual({ error: "malformed request" });
  expect(register.status).toBe(400);

  expect(await league.query("SELECT * FROM rate_limits")).toEqual([]);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);
});

it("an invite registration needs its own unexpired challenge", async () => {
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");

  // A sign-in challenge is not an invite's.
  const signin = await signinOptions(league);
  const options = await inviteOptions(league, token);
  const wrongPurpose = await new SoftAuthenticator().register(options, {
    origin: ORIGIN,
    challenge: signin.challenge,
  });
  const unknown = await league.fetch("/invite/register", jsonPost(wrongPurpose));
  expect(await unknown.json()).toEqual({ error: "unknown challenge" });
  expect(unknown.status).toBe(400);

  // Challenges last five minutes.
  const stale = await inviteOptions(league, token);
  league.clock.now = T0 + 5 * MINUTE;
  const late = await new SoftAuthenticator().register(stale, { origin: ORIGIN });
  const expired = await league.fetch("/invite/register", jsonPost(late));
  expect(await expired.json()).toEqual({ error: "challenge expired" });
  expect(expired.status).toBe(400);

  expect(await playerNames(league)).toEqual([{ display_name: "Ada" }]);
  expect(await league.query("SELECT used_at FROM invites")).toEqual([{ used_at: null }]);
});

it("a re-enroll invite for a removed player is refused", async () => {
  // Removing a player revokes their open re-enroll links (test/admin-players.test.ts), so
  // only a link that escaped that reaches this check: redemption looks at the player too,
  // and refuses it like any other invalid link, counted.
  const { league } = await adminLeague();
  await league.query(
    `INSERT INTO players (display_name, display_name_key, webauthn_user_id, status, created_at)
     VALUES ('Bo', 'bo', randomblob(16), 'removed', ?)`,
    T0,
  );
  const token = randomToken();
  await league.query(
    `INSERT INTO invites (token_hash, kind, player_id, created_by, created_at, expires_at)
     VALUES (?, 'reenroll', 2, 1, ?, ?)`,
    await sha256(fromBase64url(token)),
    T0,
    T0 + WEEK,
  );

  const response = await startInvite(league, token);
  expect(await response.json()).toEqual(INVALID);
  expect(response.status).toBe(403);
  expect(await league.query("SELECT bucket, count FROM rate_limits")).toEqual([
    { bucket: "invite", count: 1 },
  ]);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);
});

it("a failed passkey check leaves the invite usable", async () => {
  const { league, admin } = await adminLeague();
  const { token } = await createInvite(league, admin.cookie, "Bo");

  const options = await inviteOptions(league, token);
  const unverified = await new SoftAuthenticator().register(options, {
    origin: ORIGIN,
    flags: (flags) => flags & ~FLAG_UV,
  });
  const response = await league.fetch("/invite/register", jsonPost(unverified));
  expect(await response.json()).toEqual({ error: "user verification required" });
  expect(response.status).toBe(400);
  expect(await league.query("SELECT used_at FROM invites")).toEqual([{ used_at: null }]);
  expect(await playerNames(league)).toEqual([{ display_name: "Ada" }]);

  expect((await acceptInvite(league, token)).response.status).toBe(200);
});
