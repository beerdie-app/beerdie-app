// SPEC.md §2 "Admin" and §3.4: admins promote and demote admins, send re-enroll links,
// and remove players, optionally anonymizing them, then or later. The last admin can't be
// demoted or removed, and every admin action writes an audit row.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { listAudit } from "../src/admin/audit";
import {
  anonymizationTarget as anonymizationTargetService,
  anonymizeRemoved as anonymizeService,
  demote as demoteService,
  promote as promoteService,
  removalTarget as removalTargetService,
  removePlayer as removeService,
} from "../src/admin/players";
import {
  createInvite as createInviteService,
  createReenrollInvite,
  listOpenInvites as listOpenInvitesService,
  revokeInvite as revokeInviteService,
} from "../src/auth/invites";
import { confirm, reject, submit, voidGame, withdraw } from "./helpers/games";
import {
  acceptInvite,
  anonymize,
  blob,
  createInvite,
  createReenroll,
  DAY,
  demote,
  formPost,
  leagueContext,
  leagueWithPlayers,
  MINUTE,
  ORIGIN,
  promote,
  randomToken,
  removePlayer,
  revokeInvite,
  rotateSetupToken,
  sessionActor,
  setupAdmin,
  signIn,
  startInvite,
  T0,
  type TestLeague,
} from "./helpers/league";
import { fromBase64url, SoftAuthenticator } from "./helpers/soft-authenticator";

const WEEK = 7 * DAY;
const NO_PLAYER = "There is no such player.";
const LAST_DEMOTE = "The last admin cannot be demoted.";
const LAST_REMOVE = "The last admin cannot be removed.";
const INVALID_INVITE = { error: "invalid invite: ask an admin for a new link" };
const ONLY_REMOVED = "Only a removed player can be anonymized: remove them first.";

function get(league: TestLeague, path: string, cookie: string): Promise<Response> {
  return league.fetch(path, { headers: { Cookie: cookie } });
}

function playerRows(league: TestLeague) {
  return league.query("SELECT id, display_name, is_admin, status FROM players ORDER BY id");
}

// The audit page's table: [time, who, what] per row, newest first, as the HTML inside
// each cell.
function auditRows(html: string): string[][] {
  return [...html.matchAll(/<tr><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/g)].map(
    (match) => match.slice(1),
  );
}

async function expectRedirect(response: Response, location: string) {
  await response.arrayBuffer();
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(location);
}

async function expectRefused(response: Response, status: number, message: string) {
  expect(await response.text()).toContain(message);
  expect(response.status).toBe(status);
}

it("promote and demote admins", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy"]);
  const bo = players.Bo.cookie;

  // The admin page lists the players with the action each can take.
  const before = await (await get(league, "/admin", admin.cookie)).text();
  expect(before).toContain('<th scope="row">Bo</th>');
  expect(before).toContain('action="/admin/players/2/promote"');
  expect(before).toContain('action="/admin/players/1/demote"');
  expect((await get(league, "/admin", bo)).status).toBe(403);

  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  // Bo's own session sees it at once: the role is read on every request.
  expect((await get(league, "/admin", bo)).status).toBe(200);
  const after = await (await get(league, "/admin", admin.cookie)).text();
  expect(after).toContain('action="/admin/players/2/demote"');
  expect(after).not.toContain('action="/admin/players/2/promote"');
  const list = await (await get(league, "/players", players.Cy.cookie)).text();
  expect(list).toContain('<li><a href="/players/2">Bo</a> (admin)</li>');

  // Now Bo is an admin too, Ada can step down. She lands on the home page, not on an
  // admin page she can no longer open.
  await expectRedirect(await demote(league, admin.cookie, 1), "/");
  expect((await get(league, "/admin", admin.cookie)).status).toBe(403);
  expect(await playerRows(league)).toEqual([
    { id: 1, display_name: "Ada", is_admin: 0, status: "active" },
    { id: 2, display_name: "Bo", is_admin: 1, status: "active" },
    { id: 3, display_name: "Cy", is_admin: 0, status: "active" },
  ]);

  // And Bo can do the same for Cy and back.
  await expectRedirect(await promote(league, bo, 3), "/admin");
  await expectRedirect(await demote(league, bo, 3), "/admin");

  // Refused: twice the same way, an unknown player, a malformed id.
  await expectRefused(await promote(league, bo, 2), 409, "That player is already an admin.");
  await expectRefused(await demote(league, bo, 3), 409, "That player is not an admin.");
  for (const id of ["99", "abc", "02"]) {
    await expectRefused(await promote(league, bo, id), 404, NO_PLAYER);
    await expectRefused(await demote(league, bo, id), 404, NO_PLAYER);
  }
  expect(await playerRows(league)).toEqual([
    { id: 1, display_name: "Ada", is_admin: 0, status: "active" },
    { id: 2, display_name: "Bo", is_admin: 1, status: "active" },
    { id: 3, display_name: "Cy", is_admin: 0, status: "active" },
  ]);
});

it("cannot demote or remove the last admin", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);

  await expectRefused(await demote(league, admin.cookie, 1), 409, LAST_DEMOTE);
  await expectRefused(await removePlayer(league, admin.cookie, 1), 409, LAST_REMOVE);
  await expectRefused(
    await removePlayer(league, admin.cookie, 1, { anonymize: true }),
    409,
    LAST_REMOVE,
  );
  expect(await playerRows(league)).toEqual([
    { id: 1, display_name: "Ada", is_admin: 1, status: "active" },
    { id: 2, display_name: "Bo", is_admin: 0, status: "active" },
  ]);

  // With a second admin, one of the two can go; then the other is the last again.
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  await expectRedirect(await removePlayer(league, players.Bo.cookie, 1), "/admin");
  await expectRefused(await demote(league, players.Bo.cookie, 2), 409, LAST_DEMOTE);
  await expectRefused(await removePlayer(league, players.Bo.cookie, 2), 409, LAST_REMOVE);
  expect(await playerRows(league)).toEqual([
    { id: 1, display_name: "Ada", is_admin: 0, status: "removed" },
    { id: 2, display_name: "Bo", is_admin: 1, status: "active" },
  ]);
  // Refusals are not audited: after Bo's invite, only the promotion and the removal are.
  expect(await league.query("SELECT action, target FROM audit_log WHERE id > 1")).toEqual([
    { action: "player.promote", target: "player:2" },
    { action: "player.remove", target: "player:1" },
  ]);
});

it("re-enroll invite revokes old passkeys and sessions", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy"]);
  const [before] = await league.query("SELECT webauthn_user_id FROM players WHERE id = 2");
  // A second device Bo signed in on, before losing the first.
  const secondDevice = await signIn(league, players.Bo.authenticator);
  expect(secondDevice.response.status).toBe(200);

  league.clock.now = T0 + MINUTE;
  const link = await createReenroll(league, admin.cookie, 2);
  expect(link.response.status).toBe(200);
  expect(link.html).toContain("Re-enroll link for Bo");
  expect(link.html).toContain(`value="${ORIGIN}/invite#${link.token}"`);
  expect(link.response.headers.get("cache-control")).toBe("private, no-store");
  expect(
    await league.query(
      "SELECT kind, display_name, player_id, created_by, expires_at FROM invites WHERE id = 3",
    ),
  ).toEqual([
    {
      kind: "reenroll",
      display_name: null,
      player_id: 2,
      created_by: 1,
      expires_at: T0 + MINUTE + WEEK,
    },
  ]);
  // Listed with the open invites until it is used.
  const adminPage = await (await get(league, "/admin", admin.cookie)).text();
  expect(adminPage).toContain("<tr><td>Bo (re-enroll)</td>");
  // Nothing changes until it is used.
  expect((await get(league, "/", players.Bo.cookie)).status).toBe(200);

  // Bo opens it on a new device.
  league.clock.now = T0 + 2 * MINUTE;
  const fresh = new SoftAuthenticator(-257);
  const enrolled = await acceptInvite(league, link.token, fresh);
  expect(await enrolled.response.json()).toEqual({ redirect: "/" });
  expect(enrolled.response.status).toBe(200);
  // The same user handle, so the device replaces any passkey it already had for Bo.
  expect(fromBase64url(enrolled.options.user.id)).toEqual(blob(before?.webauthn_user_id));
  expect(enrolled.options.user.displayName).toBe("Bo");
  expect(await (await get(league, "/", enrolled.cookie)).text()).toContain("Signed in as Bo.");

  // The old sessions are gone, and so are the old passkeys: only the new one is Bo's.
  for (const cookie of [players.Bo.cookie, secondDevice.cookie]) {
    const old = await get(league, "/", cookie);
    await expectRedirect(old, "/signin");
  }
  const passkeys = await league.query("SELECT player_id, credential_id FROM passkeys ORDER BY id");
  expect(passkeys.map((row) => ({ ...row, credential_id: blob(row.credential_id) }))).toEqual([
    { player_id: 1, credential_id: expect.any(Uint8Array) },
    { player_id: 3, credential_id: expect.any(Uint8Array) },
    { player_id: 2, credential_id: fromBase64url(enrolled.credential.rawId) },
  ]);
  expect(
    await league.query("SELECT player_id, created_at FROM sessions WHERE player_id = 2"),
  ).toEqual([{ player_id: 2, created_at: T0 + 2 * MINUTE }]);
  // Bo is still Bo: no new player, the same name and role.
  expect(await playerRows(league)).toEqual([
    { id: 1, display_name: "Ada", is_admin: 1, status: "active" },
    { id: 2, display_name: "Bo", is_admin: 0, status: "active" },
    { id: 3, display_name: "Cy", is_admin: 0, status: "active" },
  ]);
  expect(await league.query("SELECT used_at FROM invites WHERE id = 3")).toEqual([
    { used_at: T0 + 2 * MINUTE },
  ]);
  // Others are untouched.
  expect((await get(league, "/", players.Cy.cookie)).status).toBe(200);
  expect((await get(league, "/", admin.cookie)).status).toBe(200);

  // The link works once.
  const again = await startInvite(league, link.token);
  expect(await again.json()).toEqual(INVALID_INVITE);
  expect(again.status).toBe(403);
});

it("an old passkey can't sign in after re-enroll", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  const link = await createReenroll(league, admin.cookie, 2);
  const fresh = new SoftAuthenticator();
  expect((await acceptInvite(league, link.token, fresh)).response.status).toBe(200);

  const old = await signIn(league, players.Bo.authenticator);
  expect(await old.response.json()).toEqual({ error: "unknown credential" });
  expect(old.response.status).toBe(400);

  const current = await signIn(league, fresh);
  expect(current.response.status).toBe(200);
  expect(await (await get(league, "/", current.cookie)).text()).toContain("Signed in as Bo.");
});

it("a player has at most one open re-enroll link", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo"]);
  expect((await createReenroll(league, admin.cookie, 2)).response.status).toBe(200);

  const second = await createReenroll(league, admin.cookie, 2);
  expect(second.response.status).toBe(409);
  expect(second.html).toContain("That player already has an open re-enroll link: revoke it first.");
  expect(second.token).toBe("");

  // Revoked, it can be replaced.
  await expectRedirect(await revokeInvite(league, admin.cookie, 2), "/admin");
  expect((await createReenroll(league, admin.cookie, 2)).response.status).toBe(200);

  // Only an active player can get one.
  for (const id of ["99", "abc"]) {
    const unknown = await createReenroll(league, admin.cookie, id);
    expect(unknown.response.status, id).toBe(404);
    expect(unknown.html, id).toContain(NO_PLAYER);
  }
  expect(await league.query("SELECT id, kind, player_id FROM invites WHERE id > 1")).toEqual([
    { id: 2, kind: "reenroll", player_id: 2 },
    { id: 3, kind: "reenroll", player_id: 2 },
  ]);
});

it("removing a player revokes their sessions", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy"]);
  const secondDevice = await signIn(league, players.Bo.authenticator);
  // An open re-enroll link for Bo dies with the removal.
  const link = await createReenroll(league, admin.cookie, 2);

  // The admin confirms on a page of its own: removal can't be undone.
  const confirm = await get(league, "/admin/players/2/remove", admin.cookie);
  expect(confirm.status).toBe(200);
  const form = await confirm.text();
  expect(form).toContain('<form method="post" action="/admin/players/2/remove">');
  expect(form).toMatch(/<input type="checkbox" name="anonymize" value="1"[^>]*>/);
  expect(form).toContain("Remove Bo");

  league.clock.now = T0 + MINUTE;
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");

  for (const cookie of [players.Bo.cookie, secondDevice.cookie]) {
    await expectRedirect(await get(league, "/", cookie), "/signin");
  }
  expect(await league.query("SELECT player_id FROM sessions WHERE player_id = 2")).toEqual([]);
  expect(
    await league.query(
      "SELECT display_name, is_admin, status, anonymized, removed_at FROM players WHERE id = 2",
    ),
  ).toEqual([
    { display_name: "Bo", is_admin: 0, status: "removed", anonymized: 0, removed_at: T0 + MINUTE },
  ]);
  const signin = await signIn(league, players.Bo.authenticator);
  expect(await signin.response.json()).toEqual({ error: "removed player or revoked passkey" });
  expect(await league.query("SELECT revoked_at FROM invites WHERE id = 3")).toEqual([
    { revoked_at: T0 + MINUTE },
  ]);
  expect((await startInvite(league, link.token)).status).toBe(403);

  // Gone from the lists, and can't be removed, promoted or re-enrolled again.
  const list = await (await get(league, "/players", players.Cy.cookie)).text();
  expect(
    [...list.matchAll(/<li><a href="\/players\/(\d+)">([^<]*)<\/a>([^<]*)<\/li>/g)].map(
      ([, id, name, mark]) => `${id} ${name}${mark}`,
    ),
  ).toEqual(["1 Ada (admin)", "3 Cy"]);
  // On the admin page, Bo is only under Removed players, where anonymizing is all that's
  // left: no other control names player 2.
  const adminPage = await (await get(league, "/admin", admin.cookie)).text();
  expect([...adminPage.matchAll(/\/admin\/players\/2\/[a-z]+/g)].map(([path]) => path)).toEqual([
    "/admin/players/2/anonymize",
  ]);
  const [playersPart, removedPart] = adminPage.split("<h2>Removed players</h2>");
  expect(playersPart).not.toContain('<th scope="row">Bo</th>');
  expect(removedPart?.split('<th scope="row">Bo</th>')).toHaveLength(2);
  await expectRefused(await removePlayer(league, admin.cookie, 2), 404, NO_PLAYER);
  await expectRefused(await get(league, "/admin/players/2/remove", admin.cookie), 404, NO_PLAYER);
  await expectRefused(await promote(league, admin.cookie, 2), 404, NO_PLAYER);
  expect((await createReenroll(league, admin.cookie, 2)).response.status).toBe(404);

  // Cy is untouched.
  expect((await get(league, "/", players.Cy.cookie)).status).toBe(200);
});

it("an admin who removes themselves is signed out", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo"]);
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  await expectRedirect(await removePlayer(league, admin.cookie, 1), "/signin");
  await expectRedirect(await get(league, "/", admin.cookie), "/signin");
});

it("anonymized player shows as Former player N", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Cy"]);
  // Two invites that carried Bo's name: one revoked, the one Bo joined with.
  expect((await createInvite(league, admin.cookie, "BO")).response.status).toBe(200);
  await expectRedirect(await revokeInvite(league, admin.cookie, 2), "/admin");
  const bo = await acceptInvite(league, (await createInvite(league, admin.cookie, "Bo")).token);
  expect(bo.response.status).toBe(200);
  expect(await league.query("SELECT id FROM players WHERE display_name = 'Bo'")).toEqual([
    { id: 3 },
  ]);

  await expectRedirect(await removePlayer(league, admin.cookie, 3, { anonymize: true }), "/admin");

  expect(
    await league.query(
      "SELECT display_name, display_name_key, anonymized, status FROM players WHERE id = 3",
    ),
  ).toEqual([
    {
      display_name: "Former player 3",
      display_name_key: "former player 3",
      anonymized: 1,
      status: "removed",
    },
  ]);
  // The name survives nowhere: not in the invites that carried it, not in the audit log.
  expect(await league.query("SELECT display_name FROM invites ORDER BY id")).toEqual([
    { display_name: "Cy" },
    { display_name: "Former player 3" },
    { display_name: "Former player 3" },
  ]);
  const audit = JSON.stringify(await league.query("SELECT * FROM audit_log"));
  expect(audit).not.toMatch(/bo/i);
  const page = await (await get(league, "/admin/audit", admin.cookie)).text();
  expect(page).not.toMatch(/\bBo\b/i);
  expect(auditRows(page).slice(0, 3)).toEqual([
    ["2026-12-17 20:00 UTC", "Ada", "removed and anonymized Former player 3"],
    ["2026-12-17 20:00 UTC", "Ada", "created an invite for Former player 3"],
    ["2026-12-17 20:00 UTC", "Ada", "revoked the invite for Former player 3"],
  ]);
  // Bo's old session is gone with the rest.
  await expectRedirect(await get(league, "/", bo.cookie), "/signin");
  // The name is free again.
  expect((await createInvite(league, admin.cookie, "Bo")).response.status).toBe(200);
  expect((await get(league, "/", players.Cy.cookie)).status).toBe(200);
});

it("anonymizing never collides with an existing or invited name", async () => {
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy"]);
  // Names taken before such names were reserved: a player's, and an open invite's.
  await league.query(
    `INSERT INTO players (display_name, display_name_key, webauthn_user_id, created_at)
     VALUES ('former PLAYER 3', 'former player 3', randomblob(16), ?)`,
    T0,
  );
  await league.query(
    `INSERT INTO invites (token_hash, kind, display_name, created_by, created_at, expires_at)
     VALUES (randomblob(32), 'new', 'Former player 3 (2)', 1, ?, ?)`,
    T0,
    T0 + WEEK,
  );

  await expectRedirect(await removePlayer(league, admin.cookie, 3, { anonymize: true }), "/admin");
  await expectRedirect(await removePlayer(league, admin.cookie, 2, { anonymize: true }), "/admin");

  expect(
    await league.query("SELECT id, display_name, display_name_key FROM players ORDER BY id"),
  ).toEqual([
    { id: 1, display_name: "Ada", display_name_key: "ada" },
    { id: 2, display_name: "Former player 2", display_name_key: "former player 2" },
    { id: 3, display_name: "Former player 3 (3)", display_name_key: "former player 3 (3)" },
    { id: 4, display_name: "former PLAYER 3", display_name_key: "former player 3" },
  ]);
});

it("a removed player can be anonymized later", async () => {
  // The box at removal is easy to miss, and a player who has left may ask later for their
  // name to go (SPEC.md §4 "Privacy").
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy"]);
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");
  const listed = await (await get(league, "/admin", admin.cookie)).text();
  expect(listed).toContain("<h2>Removed players</h2>");
  expect(listed).toContain('<th scope="row">Bo</th>');
  expect(listed).toContain('href="/admin/players/2/anonymize"');
  const removed = await (await get(league, "/admin/audit", admin.cookie)).text();
  expect(auditRows(removed)[0]).toEqual(["2026-12-17 20:00 UTC", "Ada", "removed Bo"]);

  const confirm = await get(league, "/admin/players/2/anonymize", admin.cookie);
  expect(confirm.status).toBe(200);
  expect(await confirm.text()).toContain("Anonymize Bo?");
  league.clock.now = T0 + MINUTE;
  await expectRedirect(await anonymize(league, admin.cookie, 2), "/admin");

  expect(
    await league.query(
      "SELECT display_name, display_name_key, anonymized, status FROM players WHERE id = 2",
    ),
  ).toEqual([
    {
      display_name: "Former player 2",
      display_name_key: "former player 2",
      anonymized: 1,
      status: "removed",
    },
  ]);
  // As at removal, the name goes from the invite that carried it and from the log.
  expect(await league.query("SELECT display_name FROM invites ORDER BY id")).toEqual([
    { display_name: "Former player 2" },
    { display_name: "Cy" },
  ]);
  const page = await (await get(league, "/admin", admin.cookie)).text();
  expect(page).not.toContain("Removed players");
  expect(page).not.toMatch(/\bBo\b/);
  const audit = await (await get(league, "/admin/audit", admin.cookie)).text();
  expect(audit).not.toMatch(/\bBo\b/);
  expect(auditRows(audit).slice(0, 2)).toEqual([
    ["2026-12-17 20:01 UTC", "Ada", "anonymized Former player 2"],
    ["2026-12-17 20:00 UTC", "Ada", "removed Former player 2"],
  ]);
});

it("anonymizing clears the reasons the player wrote, and a void reason becomes a placeholder", async () => {
  // Their own words (S9's note, decided with the user): a dispute reason goes, and a void
  // reason, which a voided game must keep, becomes a placeholder. Anyone else's stay. A name
  // inside someone else's reason can't be found reliably (SPEC.md §4 "Privacy").
  const PLACEHOLDER = "Removed when its author was anonymized.";
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy", "Di"]);
  const { Bo, Cy, Di } = players;
  const games = () =>
    league.query(
      `SELECT id, status, dispute_by, dispute_reason, voided_by, voided_at, void_reason
       FROM games ORDER BY id`,
    );
  // Games 1 and 2: disputed by Bo, and game 2 withdrawn then. Game 3: disputed by Cy. Game 6:
  // disputed by Di.
  for (const [game, player, reason] of [
    [1, Bo, "Bo says it was 7–6"],
    [2, Bo, "Bo again"],
    [3, Cy, "Cy disagrees"],
  ] as const) {
    await expectRedirect(await submit(league, admin.cookie), "/");
    await expectRedirect(await reject(league, player.cookie, game, 1, reason), `/games/${game}`);
  }
  await expectRedirect(await withdraw(league, admin.cookie, 2), "/games/2");
  // Games 4 and 5: confirmed, then voided by Bo as an admin, and by Ada.
  for (const game of [4, 5]) {
    await expectRedirect(await submit(league, admin.cookie), "/");
    for (const player of [Bo, Cy, Di]) {
      await expectRedirect(await confirm(league, player.cookie, game, 1), `/games/${game}`);
    }
  }
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  await expectRedirect(await voidGame(league, Bo.cookie, 4, "Bo voided this"), "/games/4");
  await expectRedirect(await voidGame(league, admin.cookie, 5, "Ada voided this"), "/games/5");
  await expectRedirect(await submit(league, admin.cookie), "/");
  await expectRedirect(await reject(league, Di.cookie, 6, 1, "Di disagrees"), "/games/6");
  const before = await games();

  // Removing Bo without anonymizing keeps their words, as it keeps their name.
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");
  expect(await games()).toEqual(before);

  league.clock.now = T0 + MINUTE;
  await expectRedirect(await anonymize(league, admin.cookie, 2), "/admin");
  const voidedAt = before[3]?.voided_at;
  expect(await games()).toEqual([
    {
      id: 1,
      status: "disputed",
      dispute_by: 2,
      dispute_reason: null,
      voided_by: null,
      voided_at: null,
      void_reason: null,
    },
    {
      id: 2,
      status: "withdrawn",
      dispute_by: 2,
      dispute_reason: null,
      voided_by: null,
      voided_at: null,
      void_reason: null,
    },
    before[2],
    { ...before[3], voided_by: 2, voided_at: voidedAt, void_reason: PLACEHOLDER },
    before[4],
    before[5],
  ]);
  const page = await (await get(league, "/games/4", Cy.cookie)).text();
  expect(page).toContain(`by Former player 2: <bdi>${PLACEHOLDER}</bdi>`);
  expect(page).not.toContain("Bo voided this");
  const disputed = await (await get(league, "/games/1", Cy.cookie)).text();
  expect(disputed).toContain("Disputed by Former player 2");
  expect(disputed).not.toContain("Bo says");

  // Removing with the box ticked does the same at once.
  await expectRedirect(await removePlayer(league, admin.cookie, 4, { anonymize: true }), "/admin");
  expect((await games())[5]).toEqual({ ...before[5], dispute_reason: null });
  expect((await games())[2]).toEqual(before[2]);
});

it("only a removed player who keeps their name can be anonymized", async () => {
  // An active player is anonymized by removing them; an anonymized one has no name left.
  const { league, admin } = await leagueWithPlayers(["Bo", "Cy"]);
  await expectRedirect(await removePlayer(league, admin.cookie, 3, { anonymize: true }), "/admin");
  const players = () =>
    league.query("SELECT id, display_name, display_name_key, status, anonymized FROM players");
  const before = await players();
  const audit = await league.query("SELECT id, action FROM audit_log ORDER BY id");

  const page = (id: number) => get(league, `/admin/players/${id}/anonymize`, admin.cookie);
  const post = (id: number) => anonymize(league, admin.cookie, id);
  for (const send of [page, post]) {
    await expectRefused(await send(2), 409, ONLY_REMOVED);
    await expectRefused(await send(3), 409, "That player is already anonymized.");
    await expectRefused(await send(9), 404, NO_PLAYER);
  }
  expect(await players()).toEqual(before);
  expect(await league.query("SELECT id, action FROM audit_log ORDER BY id")).toEqual(audit);
});

it("members cannot manage players", async () => {
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy"]);
  const bo = players.Bo.cookie;
  const attempts = {
    promote: await promote(league, bo, 3),
    demote: await demote(league, bo, 1),
    remove: await removePlayer(league, bo, 3, { anonymize: true }),
    "remove page": await get(league, "/admin/players/3/remove", bo),
    "anonymize page": await get(league, "/admin/players/3/anonymize", bo),
    anonymize: await anonymize(league, bo, 3),
    reenroll: await league.fetch("/admin/players/3/reenroll", formPost({}, bo)),
    audit: await get(league, "/admin/audit", bo),
  };
  for (const [label, response] of Object.entries(attempts)) {
    expect(await response.text(), label).toBe("admins only");
    expect(response.status, label).toBe(403);
  }

  // The service layer checks too: for a member, and for an admin removed while a request
  // of theirs was under way.
  await expectRedirect(await promote(league, admin.cookie, 3), "/admin");
  await league.query("UPDATE players SET status = 'removed' WHERE id = 3");
  const refusal = { ok: false, status: 403, error: "admins only" };
  for (const actor of [await sessionActor(league, 2), await sessionActor(league, 3)]) {
    const service = await runInDurableObject(league.stub, async (instance, state) => {
      const context = leagueContext(instance, state);
      return {
        promote: promoteService(context, actor, 2),
        demote: demoteService(context, actor, 1),
        remove: removeService(context, actor, 1, true),
        anonymizationTarget: anonymizationTargetService(context, actor, 3),
        anonymize: anonymizeService(context, actor, 3),
        reenroll: await createReenrollInvite(context, actor, 1),
        audit: listAudit(context, actor, null),
      };
    });
    expect(service, `player ${actor.id}`).toEqual({
      promote: refusal,
      demote: refusal,
      remove: refusal,
      anonymizationTarget: refusal,
      anonymize: refusal,
      reenroll: refusal,
      audit: refusal,
    });
  }
  expect(await playerRows(league)).toEqual([
    { id: 1, display_name: "Ada", is_admin: 1, status: "active" },
    { id: 2, display_name: "Bo", is_admin: 0, status: "active" },
    { id: 3, display_name: "Cy", is_admin: 1, status: "removed" },
  ]);
  expect(await league.query("SELECT * FROM invites WHERE kind = 'reenroll'")).toEqual([]);
});

it("an admin action is refused once the session behind it is gone", async () => {
  // The guard checked the session when the request arrived, but a recovery or re-enroll
  // can revoke it while a slow request body is still arriving. The admin is still an
  // admin then, so the service checks the session itself, with the write.
  const { league } = await leagueWithPlayers(["Bo"]);
  const refusal = { ok: false, status: 403, error: "admins only" };
  const revoked = await sessionActor(league, 1);
  await league.query("DELETE FROM sessions WHERE token_hash = ?", revoked.sessionHash);
  const expired = await sessionActor(league, 1);

  league.clock.now = T0 + 90 * DAY;
  for (const [label, actor] of Object.entries({ revoked, expired })) {
    const service = await runInDurableObject(league.stub, async (instance, state) => {
      const context = leagueContext(instance, state);
      return {
        createInvite: await createInviteService(context, actor, "Eve"),
        listInvites: listOpenInvitesService(context, actor),
        revokeInvite: revokeInviteService(context, actor, 1),
        reenroll: await createReenrollInvite(context, actor, 2),
        promote: promoteService(context, actor, 2),
        demote: demoteService(context, actor, 1),
        removalTarget: removalTargetService(context, actor, 2),
        remove: removeService(context, actor, 2, true),
        anonymizationTarget: anonymizationTargetService(context, actor, 2),
        anonymize: anonymizeService(context, actor, 2),
        audit: listAudit(context, actor, null),
      };
    });
    expect(service, label).toEqual({
      createInvite: refusal,
      listInvites: refusal,
      revokeInvite: refusal,
      reenroll: refusal,
      promote: refusal,
      demote: refusal,
      removalTarget: refusal,
      remove: refusal,
      anonymizationTarget: refusal,
      anonymize: refusal,
      audit: refusal,
    });
  }
  expect(await league.query("SELECT id, kind FROM invites ORDER BY id")).toEqual([
    { id: 1, kind: "new" },
  ]);

  // A live session works.
  const live = await sessionActor(league, 1);
  const promoted = await runInDurableObject(league.stub, (instance, state) =>
    promoteService(leagueContext(instance, state), live, 2),
  );
  expect(promoted).toEqual({ ok: true });
});

it("demoting or removing an admin revokes the links they created", async () => {
  // Otherwise an admin who sees it coming could keep a link that outlives their role: a
  // re-enroll link takes over another admin's account, a new-player one makes a new one.
  const { league, admin, players } = await leagueWithPlayers(["Bo", "Cy"]);
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  await expectRedirect(await promote(league, admin.cookie, 3), "/admin");
  const takeover = await createReenroll(league, players.Bo.cookie, 1);
  const spare = await createInvite(league, players.Bo.cookie, "Eve");
  const byCy = await createInvite(league, players.Cy.cookie, "Fay");
  const byAda = await createInvite(league, admin.cookie, "Gus");
  for (const link of [takeover, spare, byCy, byAda]) expect(link.response.status).toBe(200);

  league.clock.now = T0 + MINUTE;
  await expectRedirect(await demote(league, admin.cookie, 2), "/admin");
  league.clock.now = T0 + 2 * MINUTE;
  await expectRedirect(await removePlayer(league, admin.cookie, 3), "/admin");

  for (const link of [takeover, spare, byCy]) {
    const response = await startInvite(league, link.token);
    expect(await response.json()).toEqual(INVALID_INVITE);
    expect(response.status).toBe(403);
  }
  expect((await startInvite(league, byAda.token)).status).toBe(200);
  expect(
    await league.query(
      "SELECT id, created_by, revoked_at FROM invites WHERE used_at IS NULL ORDER BY id",
    ),
  ).toEqual([
    { id: 3, created_by: 2, revoked_at: T0 + MINUTE },
    { id: 4, created_by: 2, revoked_at: T0 + MINUTE },
    { id: 5, created_by: 3, revoked_at: T0 + 2 * MINUTE },
    { id: 6, created_by: 1, revoked_at: null },
  ]);
});

it("re-enrolling revokes the links the player created", async () => {
  // Whoever has the lost device may have made links with it, and they would outlive the
  // re-enrollment that shut that device out.
  const { league, admin, players } = await leagueWithPlayers(["Bo"]);
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  const byBo = await createInvite(league, players.Bo.cookie, "Eve");
  const byAda = await createInvite(league, admin.cookie, "Fay");
  const reenroll = await createReenroll(league, admin.cookie, 2);
  for (const link of [byBo, byAda, reenroll]) expect(link.response.status).toBe(200);

  league.clock.now = T0 + MINUTE;
  expect((await acceptInvite(league, reenroll.token)).response.status).toBe(200);

  const response = await startInvite(league, byBo.token);
  expect(await response.json()).toEqual(INVALID_INVITE);
  expect(response.status).toBe(403);
  expect((await startInvite(league, byAda.token)).status).toBe(200);
  expect(
    await league.query(
      "SELECT display_name, created_by, revoked_at FROM invites WHERE kind = 'new' AND used_at IS NULL",
    ),
  ).toEqual([
    { display_name: "Eve", created_by: 2, revoked_at: T0 + MINUTE },
    { display_name: "Fay", created_by: 1, revoked_at: null },
  ]);
});

it("promoting a player revokes their open re-enroll link", async () => {
  // The link was issued for a member's account. Kept, it would hand whoever holds it an
  // admin account it was never meant to reach.
  const { league, admin } = await leagueWithPlayers(["Bo"]);
  const link = await createReenroll(league, admin.cookie, 2);
  expect(link.response.status).toBe(200);

  league.clock.now = T0 + MINUTE;
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");

  const response = await startInvite(league, link.token);
  expect(await response.json()).toEqual(INVALID_INVITE);
  expect(response.status).toBe(403);
  expect(
    await league.query("SELECT kind, player_id, revoked_at FROM invites WHERE used_at IS NULL"),
  ).toEqual([{ kind: "reenroll", player_id: 2, revoked_at: T0 + MINUTE }]);
});

it("the audit log tells a recovery from a player named Setup token", async () => {
  // A recovery has no player behind it. It is shown in markup no display name can make,
  // since names are always escaped.
  const { league, admin, players } = await leagueWithPlayers(["Setup token"]);
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  await createInvite(league, players["Setup token"].cookie, "Eve");
  const newToken = randomToken();
  await rotateSetupToken(league, newToken);
  const recovered = await setupAdmin(league, { token: newToken });
  expect(recovered.response.status).toBe(200);

  const page = await (await get(league, "/admin/audit", recovered.cookie)).text();
  expect(auditRows(page).slice(0, 2)).toEqual([
    ["2026-12-17 20:00 UTC", "<em>setup token</em>", "recovered admin access for Ada"],
    ["2026-12-17 20:00 UTC", "Setup token", "created an invite for Eve"],
  ]);
});

it("every admin action writes an audit row", async () => {
  const { league, admin, token } = await leagueWithPlayers([]);
  const at = (minutes: number) => {
    league.clock.now = T0 + minutes * MINUTE;
  };

  at(1);
  const bo = await acceptInvite(league, (await createInvite(league, admin.cookie, "Bo")).token);
  at(2);
  await createInvite(league, admin.cookie, "Cy");
  at(3);
  await expectRedirect(await revokeInvite(league, admin.cookie, 2), "/admin");
  at(4);
  await acceptInvite(league, (await createInvite(league, admin.cookie, "Cy")).token);
  at(5);
  await expectRedirect(await promote(league, admin.cookie, 2), "/admin");
  at(6);
  await expectRedirect(await demote(league, admin.cookie, 2), "/admin");
  at(7);
  const reenroll = await createReenroll(league, admin.cookie, 3);
  at(8);
  // Used by the player: their old passkeys are revoked, so it leaves a trace too.
  expect((await acceptInvite(league, reenroll.token)).response.status).toBe(200);
  at(9);
  await createReenroll(league, admin.cookie, 2);
  at(10);
  await expectRedirect(await revokeInvite(league, admin.cookie, 5), "/admin");
  at(11);
  await expectRedirect(await removePlayer(league, admin.cookie, 3, { anonymize: true }), "/admin");
  at(12);
  await expectRedirect(await removePlayer(league, admin.cookie, 2), "/admin");
  at(13);
  await expectRedirect(await anonymize(league, admin.cookie, 2), "/admin");
  // Recovery is done by whoever holds the hosting account, not by a player.
  at(14);
  const newToken = randomToken();
  expect(newToken).not.toBe(token);
  await rotateSetupToken(league, newToken);
  const recovered = await setupAdmin(league, { token: newToken });
  expect(recovered.response.status).toBe(200);

  expect(await league.query("SELECT * FROM audit_log ORDER BY id")).toEqual([
    {
      id: 1,
      at: T0 + MINUTE,
      actor_id: 1,
      action: "invite.create",
      target: "invite:1",
      detail: "{}",
    },
    {
      id: 2,
      at: T0 + 2 * MINUTE,
      actor_id: 1,
      action: "invite.create",
      target: "invite:2",
      detail: "{}",
    },
    {
      id: 3,
      at: T0 + 3 * MINUTE,
      actor_id: 1,
      action: "invite.revoke",
      target: "invite:2",
      detail: "{}",
    },
    {
      id: 4,
      at: T0 + 4 * MINUTE,
      actor_id: 1,
      action: "invite.create",
      target: "invite:3",
      detail: "{}",
    },
    {
      id: 5,
      at: T0 + 5 * MINUTE,
      actor_id: 1,
      action: "player.promote",
      target: "player:2",
      detail: "{}",
    },
    {
      id: 6,
      at: T0 + 6 * MINUTE,
      actor_id: 1,
      action: "player.demote",
      target: "player:2",
      detail: "{}",
    },
    {
      id: 7,
      at: T0 + 7 * MINUTE,
      actor_id: 1,
      action: "invite.create",
      target: "invite:4",
      detail: "{}",
    },
    {
      id: 8,
      at: T0 + 8 * MINUTE,
      actor_id: 3,
      action: "player.reenrolled",
      target: "player:3",
      detail: "{}",
    },
    {
      id: 9,
      at: T0 + 9 * MINUTE,
      actor_id: 1,
      action: "invite.create",
      target: "invite:5",
      detail: "{}",
    },
    {
      id: 10,
      at: T0 + 10 * MINUTE,
      actor_id: 1,
      action: "invite.revoke",
      target: "invite:5",
      detail: "{}",
    },
    {
      id: 11,
      at: T0 + 11 * MINUTE,
      actor_id: 1,
      action: "player.remove",
      target: "player:3",
      detail: '{"anonymized":true}',
    },
    {
      id: 12,
      at: T0 + 12 * MINUTE,
      actor_id: 1,
      action: "player.remove",
      target: "player:2",
      detail: '{"anonymized":false}',
    },
    {
      id: 13,
      at: T0 + 13 * MINUTE,
      actor_id: 1,
      action: "player.anonymize",
      target: "player:2",
      detail: "{}",
    },
    {
      id: 14,
      at: T0 + 14 * MINUTE,
      actor_id: null,
      action: "admin.recover",
      target: "player:1",
      detail: "{}",
    },
  ]);

  // The audit page, newest first, with names as they are now: Cy was anonymized at
  // removal, Bo later.
  const page = await get(league, "/admin/audit", recovered.cookie);
  expect(page.status).toBe(200);
  expect(auditRows(await page.text())).toEqual([
    ["2026-12-17 20:14 UTC", "<em>setup token</em>", "recovered admin access for Ada"],
    ["2026-12-17 20:13 UTC", "Ada", "anonymized Former player 2"],
    ["2026-12-17 20:12 UTC", "Ada", "removed Former player 2"],
    ["2026-12-17 20:11 UTC", "Ada", "removed and anonymized Former player 3"],
    ["2026-12-17 20:10 UTC", "Ada", "revoked the re-enroll link for Former player 2"],
    ["2026-12-17 20:09 UTC", "Ada", "created a re-enroll link for Former player 2"],
    ["2026-12-17 20:08 UTC", "Former player 3", "re-enrolled with a new passkey"],
    ["2026-12-17 20:07 UTC", "Ada", "created a re-enroll link for Former player 3"],
    ["2026-12-17 20:06 UTC", "Ada", "demoted Former player 2 from admin"],
    ["2026-12-17 20:05 UTC", "Ada", "promoted Former player 2 to admin"],
    ["2026-12-17 20:04 UTC", "Ada", "created an invite for Former player 3"],
    ["2026-12-17 20:03 UTC", "Ada", "revoked the invite for Former player 3"],
    ["2026-12-17 20:02 UTC", "Ada", "created an invite for Former player 3"],
    ["2026-12-17 20:01 UTC", "Ada", "created an invite for Former player 2"],
  ]);
  // Bo's sessions went with the removal.
  await expectRedirect(await get(league, "/", bo.cookie), "/signin");
});

it("the audit page shows 50 entries at a time, newest first", async () => {
  const { league, admin } = await leagueWithPlayers([]);
  for (let minute = 1; minute <= 51; minute++) {
    await league.query(
      `INSERT INTO audit_log (at, actor_id, action, target, detail)
       VALUES (?, 1, 'player.promote', 'player:1', '{}')`,
      T0 + minute * MINUTE,
    );
  }

  const first = await (await get(league, "/admin/audit", admin.cookie)).text();
  const rows = auditRows(first);
  expect(rows).toHaveLength(50);
  expect(rows[0]).toEqual(["2026-12-17 20:51 UTC", "Ada", "promoted Ada to admin"]);
  expect(rows[49]).toEqual(["2026-12-17 20:02 UTC", "Ada", "promoted Ada to admin"]);
  expect(first).toContain('<a href="/admin/audit?before=2">Older entries</a>');

  const second = await (await get(league, "/admin/audit?before=2", admin.cookie)).text();
  expect(auditRows(second)).toEqual([["2026-12-17 20:01 UTC", "Ada", "promoted Ada to admin"]]);
  expect(second).not.toContain("Older entries");

  // A malformed cursor shows the newest page.
  for (const before of ["abc", "0", "-1", "1e3"]) {
    const page = await (await get(league, `/admin/audit?before=${before}`, admin.cookie)).text();
    expect(auditRows(page)[0], before).toEqual([
      "2026-12-17 20:51 UTC",
      "Ada",
      "promoted Ada to admin",
    ]);
  }
  // Linked from the admin page.
  const adminPage = await (await get(league, "/admin", admin.cookie)).text();
  expect(adminPage).toContain('<a href="/admin/audit">Audit log</a>');
});
