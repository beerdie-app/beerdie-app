// End-to-end checks against a running instance: `wrangler dev`, the container, or a
// deployed Worker. Uses only Node's standard library.
//
//   node scripts/e2e.mjs --base http://localhost:8080 --phase health [--state <file>]
//
// Phases are added slice by slice (SPEC.md §6). --state carries facts between runs: the
// health phase records instanceId on its first run, and later runs (after a container
// restart, say) assert it is unchanged. Setup records instanceId for its new league, and
// Ada's credential ID and user handle (never a key). The file is written only when a phase
// passes.
//
// The setup and full phases need a fresh instance and its setup token: from SETUP_TOKEN
// in the environment, or typed at a prompt (not echoed) when run in a terminal. After
// setup, both sign the new admin out and back in with the same passkey; full then goes on
// through the slices built so far (invites: Bo, Cy and Di enroll; admin management: Bo is
// promoted and demoted, Cy re-enrolls, Eve joins and is removed and anonymized; games: Ada
// records 7–5, Di rejects it, Ada edits it to 8–6, and the other three confirm it;
// standings: empty until then, and Ada and Bo on 1016, Cy and Di on 984 after; the pairs
// table empty, and each player's page with their Elo and the game; seasons: Ada starts
// Season 2, whose table is empty, while All time is unchanged; export: a member is refused,
// and Ada's export carries both seasons and no credential, and is saved to a new temp
// directory, readable only by you, its path printed and kept in the state file as
// `exportFile` for the import phase). Against a loopback --base only, full also keeps the
// four players' session cookies in the state file, for after-restart: a working session
// on disk is acceptable for a throwaway local instance, never for a real deployment.
//
// The after-restart phase needs an instance that full has run against on loopback with
// --state, restarted, and the same --state file and --base (it sends the sessions to no
// other origin): instanceId is unchanged, every saved session still works, and the
// standings are the ones full left.
//
// The state file is written readable only by you, and replaced rather than written into:
// it can hold sessions. Keep it in a directory only you can write, not straight in /tmp.
//
// The recover phase needs an instance that full has run against with --state, restarted
// with a new SETUP_TOKEN (given the same way), and the same --state file: Ada recovers
// admin access with a new passkey, and her old one stops working.
//
// The import phase needs a fresh instance (a new volume) and its setup token, given the same
// way, and the --state file a full run wrote, whose `exportFile` it imports: Ada picks
// herself, lands signed in as admin with the only passkey, and the standings are the ones
// full left (All time and Season 1; the default, Season 2, empty).
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
// TypeScript, run directly: Node strips the types. The tests use the same authenticator.
import {
  fromBase64url,
  SoftAuthenticator,
  toBase64url,
} from "../test/helpers/soft-authenticator.ts";

// SPEC.md §4: on every response.
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "x-robots-tag": "noindex, nofollow",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function checkSecurityHeaders(response, label) {
  for (const [name, expected] of Object.entries(SECURITY_HEADERS)) {
    const actual = response.headers.get(name);
    check(actual === expected, `${label}: ${name} is ${JSON.stringify(actual)}`);
  }
}

async function health({ request, state }) {
  const response = await request("/health");
  check(response.status === 200, `/health: status ${response.status}, expected 200`);
  checkSecurityHeaders(response, "/health");
  const body = await response.json();
  check(body.ok === true, `/health: ok is ${JSON.stringify(body.ok)}`);
  check(
    Number.isInteger(body.schemaVersion) && body.schemaVersion >= 1,
    `/health: schemaVersion is ${JSON.stringify(body.schemaVersion)}`,
  );
  check(UUID.test(String(body.instanceId)), `/health: instanceId is ${body.instanceId}`);
  console.log(`ok   /health: schemaVersion ${body.schemaVersion}, instanceId ${body.instanceId}`);

  const asset = await request("/app.js");
  check(asset.status === 200, `/app.js: status ${asset.status}, expected 200`);
  checkSecurityHeaders(asset, "/app.js");
  check(
    asset.headers.get("content-type")?.startsWith("text/javascript"),
    `/app.js: content-type ${asset.headers.get("content-type")}`,
  );
  const etag = asset.headers.get("etag");
  check(etag, "/app.js: no ETag");
  await asset.arrayBuffer();
  const revalidated = await request("/app.js", { headers: { "If-None-Match": etag } });
  check(revalidated.status === 304, `/app.js with If-None-Match: status ${revalidated.status}`);
  checkSecurityHeaders(revalidated, "/app.js (304)");
  console.log("ok   /app.js: embedded asset, ETag and 304");

  if (state) {
    if (state.instanceId === undefined) {
      state.instanceId = body.instanceId;
      console.log("ok   instanceId recorded in the state file");
    } else {
      check(
        state.instanceId === body.instanceId,
        `instanceId changed: was ${state.instanceId}, now ${body.instanceId}`,
      );
      console.log("ok   instanceId unchanged since the state file was written");
    }
  }
}

// Reads a line from the terminal without echoing it.
function promptHidden(question) {
  const { stdin, stdout } = process;
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          resolve(value);
          return;
        }
        if (char === "\u0003") {
          finish();
          reject(new Error("cancelled"));
          return;
        }
        value = char === "\u007f" || char === "\b" ? value.slice(0, -1) : value + char;
      }
    };
    stdout.write(question);
    stdin.setEncoding("utf8");
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

async function setupToken() {
  if (process.env.SETUP_TOKEN) return process.env.SETUP_TOKEN;
  check(process.stdin.isTTY, "setup: set SETUP_TOKEN, or run in a terminal to be prompted");
  return promptHidden("Setup token: ");
}

// POSTs JSON from the league's own origin, as public/app.js does.
function jsonPoster(request, origin) {
  return (path, body, headers = { Origin: origin }) =>
    request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
}

// SPEC.md §3.4: the first admin registers a passkey with the setup token and lands signed
// in on the members-only home page. Needs an instance where setup hasn't run. Returns the
// Cookie header of Ada's session.
async function setup({ request, base, state }) {
  const token = await setupToken();
  const origin = base.origin;
  const postJson = jsonPoster(request, origin);

  const page = await request("/setup");
  check(page.status === 200, `/setup: status ${page.status}, expected 200 (is setup done?)`);
  checkSecurityHeaders(page, "/setup");
  check((await page.text()).includes('data-webauthn="register"'), "/setup: no setup form");
  console.log("ok   /setup: setup form");

  const crossOrigin = await postJson("/setup/options", { token, displayName: "Ada" }, {});
  check(
    crossOrigin.status === 403,
    `POST without Origin: status ${crossOrigin.status}, expected 403`,
  );
  await crossOrigin.arrayBuffer();
  const wrong = await postJson("/setup/options", { token: `${token}-wrong`, displayName: "Ada" });
  check(wrong.status === 403, `wrong setup token: status ${wrong.status}, expected 403`);
  await wrong.arrayBuffer();
  console.log("ok   POST without Origin and a wrong setup token are both 403");

  const started = await postJson("/setup/options", { token, displayName: "Ada" });
  check(started.status === 200, `/setup/options: status ${started.status}, expected 200`);
  const options = await started.json();
  check(options.rp?.id === base.hostname, `RP ID is ${options.rp?.id}, expected ${base.hostname}`);
  const authenticator = new SoftAuthenticator(-7);
  const credential = await authenticator.register(options, { origin });
  const registered = await postJson("/setup/register", credential);
  const reply = await registered.json();
  check(
    registered.status === 200,
    `/setup/register: status ${registered.status}, ${JSON.stringify(reply)}`,
  );
  check(reply.redirect === "/", `/setup/register: redirect ${reply.redirect}`);
  const cookie = sessionCookie(registered, "/setup/register");
  console.log("ok   Ada registered an ES256 passkey and got a session");
  if (state) {
    // For the recover phase, which runs in another process after a restart: what it needs
    // to show Ada's old passkey is gone (probeOldPasskey). Every sign-in sends both values,
    // and neither signs anything. This is a new league, so any earlier instanceId goes.
    const [passkey] = authenticator.credentials;
    state.ada = {
      credentialId: toBase64url(passkey.id),
      userHandle: toBase64url(passkey.userHandle),
    };
    state.instanceId = (await (await request("/health")).json()).instanceId;
    check(UUID.test(String(state.instanceId)), `/health: instanceId is ${state.instanceId}`);
    console.log("ok   instanceId and Ada's credential ID recorded in the state file");
  }

  await expectHome(request, cookie);
  const anonymous = await request("/");
  check(
    anonymous.status === 303 && anonymous.headers.get("location") === "/signin",
    `/ anonymous: status ${anonymous.status}, location ${anonymous.headers.get("location")}`,
  );
  await anonymous.arrayBuffer();
  console.log("ok   /: members only; Ada lands signed in");

  const closed = await request("/setup");
  check(closed.status === 404, `/setup after setup: status ${closed.status}, expected 404`);
  await closed.arrayBuffer();
  console.log("ok   /setup is 404 once used");

  return signOutAndIn({ request, postJson, base, cookie, authenticator });
}

// The Cookie header for the session a response sets.
function sessionCookie(response, label) {
  const session = /^__Host-bd_session=([A-Za-z0-9_-]{43});/.exec(
    response.headers.get("set-cookie") ?? "",
  );
  check(session, `${label}: no __Host-bd_session cookie`);
  return `__Host-bd_session=${session[1]}`;
}

async function expectHome(request, cookie, name = "Ada") {
  const home = await request("/", { headers: { Cookie: cookie } });
  check(home.status === 200, `/ signed in: status ${home.status}, expected 200`);
  checkSecurityHeaders(home, "/");
  check(
    (await home.text()).includes(`Signed in as ${name}`),
    `/ signed in: no greeting for ${name}`,
  );
}

async function expectSignInRedirect(response, label) {
  const location = response.headers.get("location");
  check(
    response.status === 303 && location === "/signin",
    `${label}: status ${response.status}, location ${location}`,
  );
  await response.arrayBuffer();
}

// SPEC.md §3.4: sign-out ends the session on the server, and the passkey signs back in
// with no username.
async function signOutAndIn({ request, postJson, base, cookie, authenticator }) {
  const origin = base.origin;
  const signedOut = await request("/signout", {
    method: "POST",
    headers: { Cookie: cookie, Origin: origin },
  });
  await expectSignInRedirect(signedOut, "/signout");
  check(
    /^__Host-bd_session=;/.test(signedOut.headers.get("set-cookie") ?? ""),
    "/signout: the session cookie is not cleared",
  );
  await expectSignInRedirect(
    await request("/", { headers: { Cookie: cookie } }),
    "/ after sign-out",
  );
  console.log("ok   Ada signed out; the old session no longer works");

  const page = await request("/signin");
  check(page.status === 200, `/signin: status ${page.status}, expected 200`);
  checkSecurityHeaders(page, "/signin");
  check((await page.text()).includes('data-webauthn="signin"'), "/signin: no sign-in form");

  const started = await postJson("/signin/options", {});
  check(started.status === 200, `/signin/options: status ${started.status}, expected 200`);
  const options = await started.json();
  check(options.rpId === base.hostname, `RP ID is ${options.rpId}, expected ${base.hostname}`);
  check(options.userVerification === "required", "/signin/options: user verification optional");
  const assertion = await authenticator.authenticate(options, { origin });
  const verified = await postJson("/signin/verify", assertion);
  const reply = await verified.json();
  check(
    verified.status === 200,
    `/signin/verify: status ${verified.status}, ${JSON.stringify(reply)}`,
  );
  check(reply.redirect === "/", `/signin/verify: redirect ${reply.redirect}`);
  const signedIn = sessionCookie(verified, "/signin/verify");
  check(signedIn !== cookie, "/signin/verify: the old session token came back");
  await expectHome(request, signedIn);
  console.log("ok   Ada signed back in with the same passkey");

  const replayed = await postJson("/signin/verify", assertion);
  check(replayed.status === 400, `replayed sign-in: status ${replayed.status}, expected 400`);
  await replayed.arrayBuffer();
  console.log("ok   a replayed sign-in is refused");
  return signedIn;
}

// The admin page's invite form, as a browser posts it. Returns the token from the link the
// page shows. The token is a credential, so no message ever prints it.
async function createInvite({ base, postForm, cookie }, name) {
  const created = await postForm("/admin/invites", { displayName: name }, cookie);
  check(created.status === 200, `invite for ${name}: status ${created.status}, expected 200`);
  checkSecurityHeaders(created, "/admin/invites");
  check(
    created.headers.get("cache-control") === "private, no-store",
    `invite for ${name}: cache-control ${created.headers.get("cache-control")}`,
  );
  const link = /value="([^"#]*\/invite#[A-Za-z0-9_-]{43})"/.exec(await created.text())?.[1];
  check(link, `invite for ${name}: no invite link on the page`);
  const url = new URL(link);
  check(
    url.origin === base.origin && url.pathname === "/invite",
    `invite for ${name}: link to ${url.origin}${url.pathname}`,
  );
  return url.hash.slice(1);
}

// SPEC.md §3.4: Ada invites Bo, Cy and Di; each enrolls a passkey from their link and
// lands signed in. A used link is refused, a member can't invite, and a revoked link is
// refused.
async function invites({ request, base, cookie }) {
  const origin = base.origin;
  const postJson = jsonPoster(request, origin);
  const postForm = (path, fields, sessionCookie) =>
    request(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: origin,
        Cookie: sessionCookie,
      },
      body: new URLSearchParams(fields).toString(),
    });
  const ctx = { base, postForm, cookie };
  const players = ["Bo", "Cy", "Di"];

  const tokens = {};
  for (const name of players) tokens[name] = await createInvite(ctx, name);
  console.log("ok   Ada created invite links for Bo, Cy and Di");

  const page = await request("/invite");
  check(page.status === 200, `/invite: status ${page.status}, expected 200`);
  checkSecurityHeaders(page, "/invite");
  check((await page.text()).includes("data-from-fragment"), "/invite: no form for the token");

  const sessions = {};
  const authenticators = {};
  for (const name of players) {
    const started = await postJson("/invite/options", { token: tokens[name] });
    check(started.status === 200, `${name}'s /invite/options: status ${started.status}`);
    const options = await started.json();
    check(
      options.user?.displayName === name,
      `${name}'s options name ${options.user?.displayName}`,
    );
    check(
      options.rp?.id === base.hostname,
      `RP ID is ${options.rp?.id}, expected ${base.hostname}`,
    );
    // Cy's device uses RS256, the others ES256.
    const authenticator = new SoftAuthenticator(name === "Cy" ? -257 : -7);
    authenticators[name] = authenticator;
    const registered = await postJson(
      "/invite/register",
      await authenticator.register(options, { origin }),
    );
    const reply = await registered.json();
    check(
      registered.status === 200,
      `${name}'s /invite/register: status ${registered.status}, ${JSON.stringify(reply)}`,
    );
    check(reply.redirect === "/", `${name}'s /invite/register: redirect ${reply.redirect}`);
    sessions[name] = sessionCookie(registered, `${name}'s /invite/register`);
    await expectHome(request, sessions[name], name);
  }
  console.log("ok   Bo, Cy and Di enrolled passkeys from their links and landed signed in");

  const reused = await postJson("/invite/options", { token: tokens.Bo });
  check(reused.status === 403, `a used invite: status ${reused.status}, expected 403`);
  await reused.arrayBuffer();
  console.log("ok   a used invite link is refused");

  const byMember = await postForm("/admin/invites", { displayName: "Eve" }, sessions.Bo);
  check(byMember.status === 403, `a member's invite: status ${byMember.status}, expected 403`);
  await byMember.arrayBuffer();
  console.log("ok   a member can't create invites");

  const eve = await createInvite(ctx, "Eve");
  const admin = await request("/admin", { headers: { Cookie: cookie } });
  check(admin.status === 200, `/admin: status ${admin.status}, expected 200`);
  const revokeForms = [
    ...(await admin.text()).matchAll(/action="(\/admin\/invites\/\d+\/revoke)"/g),
  ];
  check(revokeForms.length === 1, `/admin: ${revokeForms.length} open invites, expected Eve's`);
  const revoked = await postForm(revokeForms[0][1], {}, cookie);
  check(
    revoked.status === 303 && revoked.headers.get("location") === "/admin",
    `revoke: status ${revoked.status}, location ${revoked.headers.get("location")}`,
  );
  await revoked.arrayBuffer();
  const refused = await postJson("/invite/options", { token: eve });
  check(refused.status === 403, `a revoked invite: status ${refused.status}, expected 403`);
  await refused.arrayBuffer();
  console.log("ok   Ada revoked Eve's invite, and its link is refused");

  const list = await request("/players", { headers: { Cookie: sessions.Di } });
  check(list.status === 200, `/players: status ${list.status}, expected 200`);
  const names = listedPlayers(await list.text());
  const expected = ["Ada (admin)", ...players];
  check(names.join("|") === expected.join("|"), `/players lists ${names.join(", ")}`);
  console.log("ok   members see Ada, Bo, Cy and Di on /players");
  return { postForm, sessions, authenticators };
}

// A plain form post that should redirect to `location`.
async function expectRedirect(response, location, label) {
  const actual = response.headers.get("location");
  check(
    response.status === 303 && actual === location,
    `${label}: status ${response.status}, location ${actual}`,
  );
  await response.arrayBuffer();
}

// Each player's id, by name, from the admin page's players table.
async function playerIds(request, cookie) {
  const admin = await request("/admin", { headers: { Cookie: cookie } });
  check(admin.status === 200, `/admin: status ${admin.status}, expected 200`);
  const rows = (await admin.text()).matchAll(
    /<th scope="row">([^<]*)<\/th><td>[^<]*<\/td><td><form method="post" action="\/admin\/players\/(\d+)\//g,
  );
  return Object.fromEntries([...rows].map((match) => [match[1], match[2]]));
}

// Enrolls a passkey from an invite or re-enroll link's token, as public/app.js does.
// Returns the Cookie header of the new session.
async function enroll(postJson, base, token, authenticator, name) {
  const started = await postJson("/invite/options", { token });
  check(started.status === 200, `${name}'s /invite/options: status ${started.status}`);
  const options = await started.json();
  check(options.user?.displayName === name, `${name}'s options name ${options.user?.displayName}`);
  const registered = await postJson(
    "/invite/register",
    await authenticator.register(options, { origin: base.origin }),
  );
  const reply = await registered.json();
  check(
    registered.status === 200,
    `${name}'s /invite/register: status ${registered.status}, ${JSON.stringify(reply)}`,
  );
  return sessionCookie(registered, `${name}'s /invite/register`);
}

// SPEC.md §2 "Admin": Ada promotes and demotes Bo, sends Cy a re-enroll link for a new
// device, and removes Eve with anonymization. Every action shows in the audit log, and
// the last admin can't step down.
async function adminManagement({ request, base, cookie, postForm, sessions, authenticators }) {
  const postJson = jsonPoster(request, base.origin);
  const ids = await playerIds(request, cookie);
  check(ids.Bo && ids.Cy && ids.Di, `/admin lists players ${Object.keys(ids).join(", ")}`);

  await expectRedirect(
    await postForm(`/admin/players/${ids.Bo}/promote`, {}, cookie),
    "/admin",
    "promote Bo",
  );
  const asAdmin = await request("/admin", { headers: { Cookie: sessions.Bo } });
  check(asAdmin.status === 200, `/admin as promoted Bo: status ${asAdmin.status}`);
  await asAdmin.arrayBuffer();
  await expectRedirect(
    await postForm(`/admin/players/${ids.Bo}/demote`, {}, cookie),
    "/admin",
    "demote Bo",
  );
  const asMember = await request("/admin", { headers: { Cookie: sessions.Bo } });
  check(asMember.status === 403, `/admin as demoted Bo: status ${asMember.status}`);
  await asMember.arrayBuffer();
  console.log("ok   Ada promoted Bo to admin, then demoted Bo again");

  const lastAdmin = await postForm(`/admin/players/${ids.Ada}/demote`, {}, cookie);
  check(lastAdmin.status === 409, `demote the last admin: status ${lastAdmin.status}`);
  await lastAdmin.arrayBuffer();
  console.log("ok   the last admin can't be demoted");

  const created = await postForm(`/admin/players/${ids.Cy}/reenroll`, {}, cookie);
  check(created.status === 200, `re-enroll link for Cy: status ${created.status}`);
  check(
    created.headers.get("cache-control") === "private, no-store",
    `re-enroll link: cache-control ${created.headers.get("cache-control")}`,
  );
  const link = /value="[^"#]*\/invite#([A-Za-z0-9_-]{43})"/.exec(await created.text())?.[1];
  check(link, "re-enroll link for Cy: no link on the page");
  const newDevice = new SoftAuthenticator(-7);
  const cy = await enroll(postJson, base, link, newDevice, "Cy");
  await expectHome(request, cy, "Cy");
  await expectSignInRedirect(
    await request("/", { headers: { Cookie: sessions.Cy } }),
    "Cy's old session after re-enroll",
  );
  const options = await (await postJson("/signin/options", {})).json();
  const oldPasskey = await postJson(
    "/signin/verify",
    await authenticators.Cy.authenticate(options, { origin: base.origin }),
  );
  const refusal = await oldPasskey.json();
  check(
    oldPasskey.status === 400 && refusal.error === "unknown credential",
    `Cy's old passkey: status ${oldPasskey.status}, ${JSON.stringify(refusal)}`,
  );
  console.log("ok   Cy re-enrolled on a new device; the old session and passkey are refused");

  const eveToken = await createInvite({ base, postForm, cookie }, "Eve");
  const eve = await enroll(postJson, base, eveToken, new SoftAuthenticator(-7), "Eve");
  const eveId = (await playerIds(request, cookie)).Eve;
  const confirm = await request(`/admin/players/${eveId}/remove`, { headers: { Cookie: cookie } });
  check(confirm.status === 200, `remove page for Eve: status ${confirm.status}`);
  check((await confirm.text()).includes('name="anonymize"'), "remove page: no anonymize box");
  await expectRedirect(
    await postForm(`/admin/players/${eveId}/remove`, { anonymize: "1" }, cookie),
    "/admin",
    "remove Eve",
  );
  await expectSignInRedirect(
    await request("/", { headers: { Cookie: eve } }),
    "Eve's session after removal",
  );
  const list = await request("/players", { headers: { Cookie: sessions.Di } });
  const names = listedPlayers(await list.text());
  check(names.join("|") === "Ada (admin)|Bo|Cy|Di", `/players lists ${names.join(", ")}`);
  console.log("ok   Ada removed Eve with anonymization; Eve's session ended");

  const audit = await request("/admin/audit", { headers: { Cookie: cookie } });
  check(audit.status === 200, `/admin/audit: status ${audit.status}`);
  checkSecurityHeaders(audit, "/admin/audit");
  const log = await audit.text();
  for (const entry of [
    `removed and anonymized Former player ${eveId}`,
    "created a re-enroll link for Cy",
    "re-enrolled with a new passkey",
    "demoted Bo from admin",
    "promoted Bo to admin",
    "created an invite for Bo",
  ]) {
    check(log.includes(entry), `/admin/audit: no "${entry}"`);
  }
  check(!/\bEve\b/.test(log), "/admin/audit still names Eve");
  console.log("ok   the audit log lists every action, and Eve only as a former player");
  return { ...sessions, Cy: cy };
}

// Signs in as Ada's old passkey, by its credential ID and user handle from the state
// file, but with a key of its own, and returns which check refused it. While the passkey
// exists, the lookup finds it and the signature fails; once it is gone, the lookup fails.
// So the old key itself is never needed, or written anywhere.
async function probeOldPasskey({ postJson, base, saved }) {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const options = await (await postJson("/signin/options", {})).json();
  const lookalike = {
    id: fromBase64url(saved.credentialId),
    alg: -7,
    rpId: options.rpId,
    userHandle: fromBase64url(saved.userHandle),
    privateKey,
    signCount: 0,
  };
  const response = await postJson(
    "/signin/verify",
    await new SoftAuthenticator(-7).authenticate(options, {
      origin: base.origin,
      credential: lookalike,
    }),
  );
  return { status: response.status, error: (await response.json()).error };
}

// SPEC.md §3.4 "Recovery": the instance was restarted with a new SETUP_TOKEN, so /setup
// opens once more. Ada gets a new passkey and admin access back, her old passkey stops
// working, and setup closes again.
async function recover({ request, base, state }) {
  check(
    state?.ada && state.instanceId,
    "--phase recover needs --state with the file that full wrote (Ada's credential ID)",
  );
  const token = await setupToken();
  const postJson = jsonPoster(request, base.origin);

  const { instanceId } = await (await request("/health")).json();
  check(
    instanceId === state.instanceId,
    `instanceId changed: was ${state.instanceId}, now ${instanceId} (a new volume?)`,
  );
  const before = await probeOldPasskey({ postJson, base, saved: state.ada });
  check(
    before.status === 400 && before.error === "invalid signature",
    `Ada's old passkey before recovery: status ${before.status}, ${before.error}`,
  );
  console.log("ok   same instance after the restart, and Ada's old passkey still on file");

  const page = await request("/setup");
  check(
    page.status === 200,
    `/setup: status ${page.status}, expected 200 (was the token rotated?)`,
  );
  checkSecurityHeaders(page, "/setup");
  const html = await page.text();
  check(html.includes("Recover admin access"), "/setup: no recovery form");
  check(!html.includes("Ada"), "/setup: the public recovery page names a player");
  console.log("ok   /setup reopened for recovery, naming no player");

  const wrong = await postJson("/setup/options", { token: `${token}-wrong`, displayName: "Ada" });
  check(wrong.status === 403, `wrong setup token: status ${wrong.status}, expected 403`);
  await wrong.arrayBuffer();
  const nobody = await postJson("/setup/options", { token, displayName: "Nobody" });
  check(nobody.status === 404, `recovery for an unknown name: status ${nobody.status}`);
  await nobody.arrayBuffer();
  console.log("ok   a wrong token is 403, and an unknown player's name 404");

  const started = await postJson("/setup/options", { token, displayName: "Ada" });
  check(started.status === 200, `/setup/options: status ${started.status}, expected 200`);
  const options = await started.json();
  check(options.user?.displayName === "Ada", `recovery options name ${options.user?.displayName}`);
  check(options.rp?.id === base.hostname, `RP ID is ${options.rp?.id}, expected ${base.hostname}`);
  const authenticator = new SoftAuthenticator(-7);
  const registered = await postJson(
    "/setup/register",
    await authenticator.register(options, { origin: base.origin }),
  );
  const reply = await registered.json();
  check(
    registered.status === 200,
    `/setup/register: status ${registered.status}, ${JSON.stringify(reply)}`,
  );
  const cookie = sessionCookie(registered, "/setup/register");
  await expectHome(request, cookie);
  const admin = await request("/admin/audit", { headers: { Cookie: cookie } });
  check(admin.status === 200, `/admin/audit after recovery: status ${admin.status}`);
  check(
    (await admin.text()).includes("recovered admin access for Ada"),
    "/admin/audit: no recovery entry",
  );
  console.log("ok   Ada recovered admin access with a new passkey, and it is audited");

  const after = await probeOldPasskey({ postJson, base, saved: state.ada });
  check(
    after.status === 400 && after.error === "unknown credential",
    `Ada's old passkey after recovery: status ${after.status}, ${after.error}`,
  );
  console.log("ok   Ada's old passkey is gone once recovery has run");

  const closed = await request("/setup");
  check(closed.status === 404, `/setup after recovery: status ${closed.status}, expected 404`);
  await closed.arrayBuffer();
  console.log("ok   /setup is 404 again once recovery has run");

  await signOutAndIn({ request, postJson, base, cookie, authenticator });
}

// The inner HTML of a home page section (#waiting, #open).
function homeSection(html, id) {
  return new RegExp(`<section id="${id}">(.*?)</section>`, "s").exec(html)?.[1] ?? "";
}

// The nav bar's count of games waiting for the signed-in player.
function waitingBadge(html) {
  return /<a href="\/#waiting" data-waiting="(\d+)">\1 waiting<\/a>/.exec(html)?.[1];
}

// SPEC.md §3.5 "Submitting": Ada records A(Ada, Bo) 7–5 B(Cy, Di) through the form. It
// waits for Bo, Cy and Di, who each see it on their home page and in the nav bar's count.
async function games({ request, cookie, postForm, sessions }) {
  const ids = await playerIds(request, cookie);
  const form = await request("/games/new", { headers: { Cookie: cookie } });
  check(form.status === 200, `/games/new: status ${form.status}, expected 200`);
  checkSecurityHeaders(form, "/games/new");
  check(
    (await form.text()).includes('<form method="post" action="/games">'),
    "/games/new: no form that posts to /games",
  );

  const fields = {
    a1: ids.Ada,
    a1Points: "4",
    a1Sinks: "0",
    a2: ids.Bo,
    a2Points: "3",
    a2Sinks: "0",
    scoreA: "7",
    b1: ids.Cy,
    b1Points: "3",
    b1Sinks: "0",
    b2: ids.Di,
    b2Points: "2",
    b2Sinks: "0",
    scoreB: "5",
  };
  const invalid = await postForm("/games", { ...fields, b2Points: "3", scoreB: "6" }, cookie);
  check(invalid.status === 400, `a 7–6 game: status ${invalid.status}, expected 400`);
  check(
    (await invalid.text()).includes("7–6 can&#39;t be a final score: first to 7, win by 2."),
    "a 7–6 game: no score error on the form",
  );
  console.log("ok   a 7–6 game is refused under the default rules (win by 2)");

  await expectRedirect(await postForm("/games", fields, cookie), "/", "Ada records 7–5");
  const line = "Ada &amp; Bo 7–5 Cy &amp; Di · submitted by Ada";
  let gameId = "";
  for (const name of ["Bo", "Cy", "Di"]) {
    const home = await request("/", { headers: { Cookie: sessions[name] } });
    check(home.status === 200, `${name}'s home: status ${home.status}`);
    const html = await home.text();
    check(homeSection(html, "waiting").includes(line), `${name}'s home: the game isn't waiting`);
    check(waitingBadge(html) === "1", `${name}'s nav count is ${waitingBadge(html)}, expected 1`);
    gameId = /<a href="\/games\/(\d+)">/.exec(homeSection(html, "waiting"))?.[1] ?? "";
  }
  check(gameId, "the waiting game doesn't link to its page");
  const home = await (await request("/", { headers: { Cookie: cookie } })).text();
  check(waitingBadge(home) === "0", `Ada's nav count is ${waitingBadge(home)}, expected 0`);
  check(
    homeSection(home, "open").includes(line) &&
      homeSection(home, "open").includes("waiting for Bo, Cy and Di"),
    "Ada's home: the game isn't under her open games, waiting for Bo, Cy and Di",
  );
  console.log("ok   Ada recorded A(Ada, Bo) 7–5 B(Cy, Di); Bo, Cy and Di each see it waiting");
  return { ids, gameId };
}

// Where a game stands, as its page says it.
function statusLine(html) {
  return /<p id="status">(.*?)<\/p>/s.exec(html)?.[1];
}

// The revision a game page's forms carry.
function formRevision(html) {
  return /<input type="hidden" name="revision" value="(\d+)"\/>/.exec(html)?.[1];
}

// The /players list: each name, linked to the player's page (S10), with " (admin)" after
// an admin's.
function listedPlayers(html) {
  return [...html.matchAll(/<li><a href="\/players\/\d+">([^<]*)<\/a>([^<]*)<\/li>/g)].map(
    ([, name, mark]) => `${name}${mark}`,
  );
}

// SPEC.md §3.7: /standings as rank, player and Elo per row; [] when no game has counted
// in the period yet. The current season, or `season` ("all", or a season's id), which the
// picker must show selected. Each name links to the player's page in that period (S11).
async function standings(request, cookie, season) {
  const path = season === undefined ? "/standings" : `/standings?season=${season}`;
  const response = await request(path, { headers: { Cookie: cookie } });
  check(response.status === 200, `${path}: status ${response.status}, expected 200`);
  checkSecurityHeaders(response, path);
  const html = await response.text();
  const shown = /<option value="(\d+|all)" selected="">/.exec(html)?.[1];
  check(
    shown !== undefined && (season === undefined || shown === season),
    `${path}: the season picker shows ${shown}, expected ${season ?? "the current season"}`,
  );
  if (html.includes("<p>No confirmed games yet.</p>")) return [];
  const body = /<table id="standings">.*?<tbody>(.*?)<\/tbody>/s.exec(html)?.[1];
  check(body !== undefined, `${path}: neither a table nor “No confirmed games yet.”`);
  const row = new RegExp(
    `<tr><td>(\\d+)</td><th scope="row"><a href="/players/\\d+\\?season=${shown}">([^<]*)</a></th><td>(\\d+)</td>`,
    "g",
  );
  const rows = [...body.matchAll(row)].map(([, rank, name, elo]) => `${rank} ${name} ${elo}`);
  check(
    rows.length === (body.match(/<tr>/g) ?? []).length,
    `${path}: a row whose name isn't linked to the player's page in the season shown`,
  );
  return rows;
}

// The standings once the 8–6 is confirmed (§3.7): in All time and Season 1, and in Season 1
// alone while it is the current season.
const FULL_STANDINGS = "1 Ada 1016, 1 Bo 1016, 3 Cy 984, 3 Di 984";

// SPEC.md §6 steps 5 and 7: the standings as full left them. All time and Season 1 hold the
// 8–6, and the default, Season 2, is empty. Comparing the default alone would pass on an
// empty table and prove nothing (S11's note).
async function expectFullStandings(request, cookie, label) {
  for (const season of ["all", "1"]) {
    const rows = (await standings(request, cookie, season)).join(", ");
    check(rows === FULL_STANDINGS, `${label} for ${season}: ${rows}, expected ${FULL_STANDINGS}`);
  }
  const current = await standings(request, cookie);
  check(current.length === 0, `${label}, Season 2: ${current.join(", ")}, expected none`);
}

// SPEC.md §3.5 "Game lifecycle" and §6 step 4: Bo and Cy confirm Ada's 7–5, and Di rejects
// it, so it is disputed. Ada edits it to 8–6, and a confirm of the 7–5 gets 409. Bo, Cy and
// Di confirm the 8–6, so it is confirmed. Standings are empty until then; after, Ada and Bo
// are on 1016, Cy and Di on 984 (§3.7). Fay, who didn't play, gets 403 confirming it.
async function lifecycle({ request, base, cookie, postForm, sessions, ids, gameId }) {
  const path = `/games/${gameId}`;
  const page = async (name, session) => {
    const response = await request(path, { headers: { Cookie: session } });
    check(response.status === 200, `${name}'s ${path}: status ${response.status}, expected 200`);
    checkSecurityHeaders(response, path);
    return response.text();
  };
  const confirm = (name, revision) =>
    postForm(`${path}/confirm`, { revision }, sessions[name] ?? cookie);

  check(formRevision(await page("Bo", sessions.Bo)) === "1", `Bo's ${path}: no revision 1 form`);
  for (const name of ["Bo", "Cy"]) {
    await expectRedirect(await confirm(name, "1"), path, `${name} confirms the 7–5`);
  }
  const waiting = statusLine(await page("Di", sessions.Di));
  check(waiting === "Waiting for Di", `after two confirmations: "${waiting}"`);
  const before = await standings(request, cookie);
  check(before.length === 0, `standings before the game counts: ${before.join(", ")}`);
  console.log("ok   Bo and Cy confirm the 7–5; it still waits for Di, and standings are empty");

  const reason = "it was 8–6";
  await expectRedirect(
    await postForm(`${path}/reject`, { revision: "1", reason }, sessions.Di),
    path,
    "Di rejects the 7–5",
  );
  const disputed = statusLine(await page("Ada", cookie));
  check(disputed === `Disputed by Di: <bdi>${reason}</bdi>`, `after Di's reject: "${disputed}"`);
  console.log("ok   Di rejects it, and it is disputed");

  const form = await request(`${path}/edit`, { headers: { Cookie: cookie } });
  check(form.status === 200, `${path}/edit: status ${form.status}, expected 200`);
  checkSecurityHeaders(form, `${path}/edit`);
  check(formRevision(await form.text()) === "1", `${path}/edit: no revision 1 in the form`);
  const eightSix = {
    a1: ids.Ada,
    a1Points: "4",
    a1Sinks: "0",
    a2: ids.Bo,
    a2Points: "4",
    a2Sinks: "0",
    scoreA: "8",
    b1: ids.Cy,
    b1Points: "3",
    b1Sinks: "0",
    b2: ids.Di,
    b2Points: "3",
    b2Sinks: "0",
    scoreB: "6",
    revision: "1",
  };
  await expectRedirect(await postForm(`${path}/edit`, eightSix, cookie), path, "Ada edits");
  const stale = await confirm("Bo", "1");
  check(stale.status === 409, `a confirm of the 7–5: status ${stale.status}, expected 409`);
  check(
    (await stale.text()).includes("This game changed — review it again."),
    "a confirm of the 7–5: no stale-revision message",
  );
  console.log("ok   Ada edits it to 8–6; a confirm of the 7–5 gets 409");

  for (const name of ["Bo", "Cy", "Di"]) {
    check(formRevision(await page(name, sessions[name])) === "2", `${name}'s page: not revision 2`);
    await expectRedirect(await confirm(name, "2"), path, `${name} confirms the 8–6`);
  }
  const confirmed = statusLine(await page("Ada", cookie));
  check(confirmed?.startsWith("Confirmed "), `after four confirmations: "${confirmed}"`);
  const home = await (await request("/", { headers: { Cookie: cookie } })).text();
  check(
    homeSection(home, "recent").includes(`<a href="${path}">Ada &amp; Bo 8–6 Cy &amp; Di ·`),
    "Ada's home: the 8–6 isn't under recent results",
  );
  check(waitingBadge(home) === "0", `Ada's nav count is ${waitingBadge(home)}, expected 0`);
  console.log("ok   Bo, Cy and Di confirm the 8–6, and it is confirmed");

  const table = (await standings(request, sessions.Di)).join(", ");
  const expected = "1 Ada 1016, 1 Bo 1016, 3 Cy 984, 3 Di 984";
  check(table === expected, `standings: ${table}, expected ${expected}`);
  await expectSignInRedirect(await request("/standings"), "anonymous /standings");
  console.log("ok   standings: Ada and Bo 1016, Cy and Di 984; anonymous /standings → /signin");
  await playerPages({ request, sessions, ids, gameId });

  const postJson = jsonPoster(request, base.origin);
  const fayToken = await createInvite({ base, postForm, cookie }, "Fay");
  const fay = await enroll(postJson, base, fayToken, new SoftAuthenticator(), "Fay");
  const outsider = await postForm(`${path}/confirm`, { revision: "2" }, fay);
  check(outsider.status === 403, `Fay's confirm: status ${outsider.status}, expected 403`);
  await outsider.arrayBuffer();
  console.log("ok   Fay, who didn't play, gets 403 confirming it");
}

// SPEC.md §3.7 "Pairs table" and "Player page", after the 8–6: no pair has 3 games, so the
// pairs table is empty, and each player's page shows their Elo, the game in their Elo
// history, and the game, confirmed, among their recent games.
async function playerPages({ request, sessions, ids, gameId }) {
  const html = await (await request("/standings", { headers: { Cookie: sessions.Di } })).text();
  check(
    html.includes("<p>No pair has played 3 games together yet.</p>"),
    "/standings: the pairs table isn't empty",
  );
  for (const [name, result, change, elo] of [
    ["Ada", "W", "+16", "1016"],
    ["Bo", "W", "+16", "1016"],
    ["Cy", "L", "−16", "984"],
    ["Di", "L", "−16", "984"],
  ]) {
    const path = `/players/${ids[name]}`;
    const response = await request(path, { headers: { Cookie: sessions.Di } });
    check(response.status === 200, `${path}: status ${response.status}, expected 200`);
    checkSecurityHeaders(response, path);
    const page = await response.text();
    check(page.includes(`<h1>${name}</h1>`), `${path}: not ${name}'s page`);
    const body = /<table id="elo-history">.*?<tbody>(.*?)<\/tbody>/s.exec(page)?.[1] ?? "";
    const history = [
      ...body.matchAll(
        /<tr><th scope="row"><a href="\/games\/(\d+)">[^<]*<\/a><\/th><td>([WL])<\/td><td>([^<]*)<\/td><td>(\d+)<\/td><\/tr>/g,
      ),
    ].map(([, game, won, delta, rating]) => `${game} ${won} ${delta} ${rating}`);
    const expected = `${gameId} ${result} ${change} ${elo}`;
    check(
      history.join(", ") === expected,
      `${path}: Elo history ${history.join(", ")}, expected ${expected}`,
    );
    const games = /<section id="games">(.*?)<\/section>/s.exec(page)?.[1] ?? "";
    check(
      new RegExp(`<a href="/games/${gameId}">[^<]* · confirmed</a>`).test(games),
      `${path}: the 8–6 isn't among the recent games`,
    );
  }
  console.log("ok   the pairs table is empty; each player's page shows their Elo and the 8–6");
}

// SPEC.md §3.7 "Seasons", and S11's Done-when: Ada starts Season 2. Its table, now the one
// shown by default, is empty, while All time and Season 1 still hold the 8–6.
async function seasons({ request, cookie, postForm, sessions }) {
  const expected = FULL_STANDINGS;
  const allTime = (await standings(request, sessions.Di, "all")).join(", ");
  check(allTime === expected, `All time before Season 2: ${allTime}, expected ${expected}`);
  await expectRedirect(
    await postForm("/admin/seasons", { name: "Season 2" }, cookie),
    "/admin",
    "Ada starts Season 2",
  );
  const current = await standings(request, sessions.Di);
  check(current.length === 0, `Season 2's standings: ${current.join(", ")}, expected none`);
  const after = (await standings(request, sessions.Di, "all")).join(", ");
  check(after === expected, `All time after Season 2 started: ${after}, expected ${expected}`);
  const first = (await standings(request, sessions.Di, "1")).join(", ");
  check(first === expected, `Season 1 after Season 2 started: ${first}, expected ${expected}`);
  console.log("ok   Ada starts Season 2: its table is empty, and All time is unchanged");
}

// SPEC.md §3.9: the export's keys, and each table's columns, written out here rather than
// read from src/, as the tests do. A row with any other key fails, so a credential column
// can't come along unseen.
const EXPORT_KEYS = [
  "format",
  "version",
  "exported_at",
  "players",
  "rules",
  "seasons",
  "games",
  "game_players",
  "confirmations",
  "audit_log",
];
const EXPORT_COLUMNS = {
  players: [
    "id",
    "display_name",
    "display_name_key",
    "is_admin",
    "status",
    "anonymized",
    "created_at",
    "removed_at",
  ],
  rules: ["id", "target", "win_by", "sink_rule", "sink_points", "created_by", "created_at"],
  seasons: ["id", "name", "started_at", "started_by"],
  games: [
    "id",
    "status",
    "revision",
    "submitted_by",
    "season_id",
    "rules_id",
    "played_at",
    "updated_at",
    "expires_at",
    "score_a",
    "score_b",
    "winner",
    "dispute_by",
    "dispute_reason",
    "confirmed_at",
    "voided_by",
    "voided_at",
    "void_reason",
  ],
  game_players: ["game_id", "player_id", "team", "points", "sinks"],
  confirmations: ["game_id", "player_id", "revision", "confirmed_at"],
  audit_log: ["id", "at", "actor_id", "action", "target", "detail"],
};

// SPEC.md §3.9 "Export", §6 step 4 and S14's Done-when: a member can't export, and Ada's
// export, taken after Season 2 starts, carries both seasons and no credential. It's saved to
// a new temp directory, readable only by you (it holds names: personal data), for S15's
// import phase.
async function exportLeague({ request, cookie, sessions, state }) {
  const member = await request("/admin/export", { headers: { Cookie: sessions.Di } });
  check(member.status === 403, `/admin/export as Di: status ${member.status}, expected 403`);
  await member.arrayBuffer();

  const response = await request("/admin/export", { headers: { Cookie: cookie } });
  check(response.status === 200, `/admin/export: status ${response.status}, expected 200`);
  checkSecurityHeaders(response, "/admin/export");
  const type = response.headers.get("content-type") ?? "";
  check(type.startsWith("application/json"), `/admin/export: Content-Type ${type}`);
  const cacheControl = response.headers.get("cache-control");
  check(cacheControl === "private, no-store", `/admin/export: Cache-Control ${cacheControl}`);
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = /^attachment; filename="(beerdie-export-\d{4}-\d{2}-\d{2}\.json)"$/.exec(
    disposition,
  )?.[1];
  check(filename, `/admin/export: Content-Disposition ${disposition}`);
  const text = await response.text();
  const file = JSON.parse(text);

  const keys = Object.keys(file).join(", ");
  check(keys === EXPORT_KEYS.join(", "), `export keys: ${keys}`);
  check(file.format === "beerdie-export" && file.version === 1, "export format or version");
  check(Number.isSafeInteger(file.exported_at), `export exported_at: ${file.exported_at}`);
  for (const [table, columns] of Object.entries(EXPORT_COLUMNS)) {
    check(Array.isArray(file[table]) && file[table].length > 0, `export ${table}: no rows`);
    for (const row of file[table]) {
      const found = Object.keys(row).sort().join(", ");
      check(found === [...columns].sort().join(", "), `export ${table} row has ${found}`);
    }
  }
  // No session token, and none of Ada's passkey's identifiers (from the state file, when
  // there is one), in any field.
  const secrets = [cookie, ...Object.values(sessions)].map((value) => value.split("=")[1]);
  if (state?.ada) secrets.push(state.ada.credentialId, state.ada.userHandle);
  for (const secret of secrets) {
    check(secret && !text.includes(secret), "the export carries a credential");
  }
  console.log("ok   a member can't export; Ada's export has every table and no credential");

  // Eve was removed and anonymized, and Fay joined later to try a confirm she can't make.
  check(!/\bEve\b/.test(text), "the export still names Eve");
  const anonymized = file.players.filter((player) => player.anonymized === 1);
  const named = file.players.filter((player) => player.anonymized === 0);
  const names = named.map((player) => player.display_name).join(", ");
  check(names === "Ada, Bo, Cy, Di, Fay", `export players: ${names}`);
  check(
    anonymized.length === 1 && /^Former player \d+$/.test(anonymized[0].display_name),
    `export anonymized players: ${anonymized.map((player) => player.display_name).join(", ")}`,
  );
  const seasonNames = file.seasons.map((season) => season.name).join(", ");
  check(seasonNames === "Season 1, Season 2", `export seasons: ${seasonNames}`);
  const second = file.seasons[1].id;
  check(
    file.audit_log.some(
      (entry) => entry.action === "season.start" && entry.target === `season:${second}`,
    ),
    `export audit_log: no season.start for season:${second}`,
  );
  const confirmed = file.games.filter((game) => game.status === "confirmed");
  check(
    confirmed.length === 1 && confirmed[0].score_a === 8 && confirmed[0].score_b === 6,
    `export confirmed games: ${JSON.stringify(confirmed.map((game) => game.id))}`,
  );
  console.log("ok   the export carries both seasons, the 8–6, and Eve only as a former player");

  const path = join(await mkdtemp(join(tmpdir(), "beerdie-export-")), filename);
  await writeFile(path, text, { mode: 0o600 });
  if (state) state.exportFile = path;
  console.log(`ok   export saved to ${path}`);
}

// SPEC.md §3.9 "Import" and §6 step 7: setup on a fresh instance from the export full saved.
// Ada picks herself and registers a new passkey; nobody else has one until they re-enroll,
// her old one included. The standings are compared as after-restart compares them.
async function importPhase({ request, base, state }) {
  check(
    state?.exportFile && state.ada,
    "--phase import needs --state with the file that full wrote (exportFile)",
  );
  const file = JSON.parse(await readFile(state.exportFile, "utf8"));
  const token = await setupToken();
  const postJson = jsonPoster(request, base.origin);

  const { instanceId } = await (await request("/health")).json();
  check(
    UUID.test(String(instanceId)) && instanceId !== state.instanceId,
    `instanceId is ${instanceId}, the instance full ran against (not a fresh volume?)`,
  );
  const page = await request("/setup");
  check(page.status === 200, `/setup: status ${page.status}, expected 200 (is setup done?)`);
  checkSecurityHeaders(page, "/setup");
  check((await page.text()).includes('action="/setup/import/options"'), "/setup: no import form");
  console.log("ok   a fresh instance, with the import form on /setup");

  const crossOrigin = await postJson(
    "/setup/import/options",
    { token, displayName: "Ada", file },
    {},
  );
  check(crossOrigin.status === 403, `import without Origin: status ${crossOrigin.status}`);
  await crossOrigin.arrayBuffer();
  const wrong = await postJson("/setup/import/options", {
    token: `${token}-wrong`,
    displayName: "Ada",
    file,
  });
  check(wrong.status === 403, `import with a wrong token: status ${wrong.status}, expected 403`);
  await wrong.arrayBuffer();
  const nobody = await postJson("/setup/import/options", { token, displayName: "Nobody", file });
  check(nobody.status === 404, `import naming nobody in the file: status ${nobody.status}`);
  await nobody.arrayBuffer();
  const eve = await postJson("/setup/import/options", {
    token,
    displayName: file.players.find((player) => player.anonymized === 1)?.display_name,
    file,
  });
  check(eve.status === 404, `import as the anonymized player: status ${eve.status}`);
  await eve.arrayBuffer();
  console.log("ok   no Origin and a wrong token are 403; nobody, or a removed player, 404");

  const started = await postJson("/setup/import/options", { token, displayName: "Ada", file });
  const options = await started.json();
  check(started.status === 200, `/setup/import/options: ${started.status} ${options.error}`);
  check(options.user?.displayName === "Ada", `import options name ${options.user?.displayName}`);
  check(options.rp?.id === base.hostname, `RP ID is ${options.rp?.id}, expected ${base.hostname}`);
  const authenticator = new SoftAuthenticator(-7);
  const credential = await authenticator.register(options, { origin: base.origin });
  const registered = await postJson("/setup/import/register", { credential, file });
  const reply = await registered.json();
  check(
    registered.status === 200,
    `/setup/import/register: status ${registered.status}, ${JSON.stringify(reply)}`,
  );
  check(reply.redirect === "/", `/setup/import/register: redirect ${reply.redirect}`);
  const cookie = sessionCookie(registered, "/setup/import/register");
  await expectHome(request, cookie);
  const admin = await request("/admin", { headers: { Cookie: cookie } });
  check(admin.status === 200, `/admin after the import: status ${admin.status}`);
  await admin.arrayBuffer();
  console.log("ok   Ada imported the league and landed signed in as its admin");

  await expectFullStandings(request, cookie, "imported standings");
  console.log("ok   the standings are full's: All time and Season 1, and Season 2 empty");

  const old = await probeOldPasskey({ postJson, base, saved: state.ada });
  check(
    old.status === 400 && old.error === "unknown credential",
    `Ada's passkey from the exported league: status ${old.status}, ${old.error}`,
  );
  const closed = await request("/setup");
  check(closed.status === 404, `/setup after the import: status ${closed.status}`);
  await closed.arrayBuffer();
  console.log("ok   no passkey came with the file, and /setup is 404 once used");

  await signOutAndIn({ request, postJson, base, cookie, authenticator });
}

// A host that only this machine reaches. A session kept for one belongs to a local instance.
function isLoopback(base) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
}

// For after-restart, which runs in another process: the sessions full ends with. A session
// has no stand-in, as Ada's passkey has in its credential ID, so the cookie itself goes in
// the state file. That is a working credential on disk, so it's kept against a loopback
// --base only (decided in S16, 2026-12-23), and one left from an earlier run goes. The
// origin goes with them: after-restart sends them nowhere else.
function keepSessions({ base, state }, sessions) {
  if (isLoopback(base)) {
    state.sessions = sessions;
    state.sessionsOrigin = base.origin;
    console.log("ok   the four sessions kept in the state file, for after-restart");
  } else {
    delete state.sessions;
    delete state.sessionsOrigin;
    console.log(
      `note sessions not kept: ${base.hostname} isn't loopback (after-restart needs them)`,
    );
  }
}

// SPEC.md §6 step 4, as far as the slices built so far go.
async function full(context) {
  const cookie = await setup(context);
  const enrolled = await invites({ ...context, cookie });
  const sessions = await adminManagement({ ...context, cookie, ...enrolled });
  const game = await games({ ...context, cookie, postForm: enrolled.postForm, sessions });
  await lifecycle({ ...context, cookie, postForm: enrolled.postForm, sessions, ...game });
  await seasons({ ...context, cookie, postForm: enrolled.postForm, sessions });
  await exportLeague({ ...context, cookie, sessions });
  if (context.state) keepSessions(context, { Ada: cookie, ...sessions });
}

// SPEC.md §6 step 5: the instance full ran against, restarted. Same instance, its embedded
// assets still served, every session full kept still signed in, and the standings as full
// left them.
async function afterRestart({ request, base, state }) {
  check(
    state?.instanceId && state.sessions,
    "--phase after-restart needs --state with the file that full wrote against a loopback --base (its sessions)",
  );
  // Before any request: the sessions go back only to the loopback origin they came from.
  check(
    isLoopback(base) && base.origin === state.sessionsOrigin,
    `--phase after-restart: the sessions are for ${state.sessionsOrigin}, not ${base.origin}`,
  );
  await health({ request, state });
  const names = Object.keys(state.sessions);
  check(names.join(", ") === "Ada, Bo, Cy, Di", `state file sessions: ${names.join(", ")}`);
  for (const [name, cookie] of Object.entries(state.sessions)) {
    await expectHome(request, cookie, name);
  }
  console.log("ok   Ada's, Bo's, Cy's and Di's sessions still work after the restart");
  await expectFullStandings(request, state.sessions.Ada, "standings after the restart");
  console.log("ok   the standings are full's: All time and Season 1, and Season 2 empty");
}

const PHASES = {
  health,
  setup,
  full,
  "after-restart": afterRestart,
  recover,
  import: importPhase,
};

// The state file, readable only by you: it can hold sessions. Written to a new file that
// only this run can have created (`wx`, mode 0600), then renamed over the old one. Writing
// into an existing file would keep its mode, and its owner, for as long as it held them.
// In a shared directory such as /tmp, the rename fails rather than replace another user's
// file.
async function writeState(path, state) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

const USAGE = `usage: node scripts/e2e.mjs --base <url> --phase <${Object.keys(PHASES).join("|")}> [--state <file>]`;

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      phase: { type: "string" },
      state: { type: "string" },
    },
  });
  if (!values.base || !values.phase) throw new Error(USAGE);
  if (!Object.hasOwn(PHASES, values.phase)) {
    throw new Error(`unknown phase "${values.phase}"\n${USAGE}`);
  }
  const base = new URL(values.base);
  check(base.protocol === "http:" || base.protocol === "https:", "--base must be http(s)");

  let state;
  if (values.state) {
    try {
      state = JSON.parse(await readFile(values.state, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      state = {};
    }
  }

  const request = (path, init) => fetch(new URL(path, base), { redirect: "manual", ...init });
  await PHASES[values.phase]({ request, state, base });

  if (values.state) await writeState(values.state, state);
  console.log(`e2e ${values.phase}: passed against ${base.origin}`);
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
});
