import type { Context, Handler, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  hashImport,
  IMPORT_MAX_BYTES,
  IMPORT_NOT_FRESH,
  IMPORT_TOO_LARGE,
  importerByName,
  NO_IMPORTER,
  readImport,
} from "../export/import";
import type { AppEnv } from "../http/context";
import { BODY_LIMIT } from "../http/middleware";
import {
  activePlayerByName,
  DISPLAY_NAME_ERROR,
  parseDisplayName,
  RESERVED_NAME_ERROR,
  reservedName,
} from "../players";
import { InvitePage } from "../views/invite";
import { RecoveryPage, SetupPage, SetupUnavailablePage } from "../views/setup";
import { SignInPage } from "../views/signin";
import { checkInviteToken, finishInvite, startInvite } from "./invites";
import { endSession, setSessionCookie } from "./session";
import {
  checkSetupToken,
  finishImport,
  finishSetup,
  setupState,
  startImport,
  startRecovery,
  startSetup,
} from "./setup";
import { finishSignIn, startSignIn } from "./signin";
import { parseAuthenticationJSON, parseRegistrationJSON, WebAuthnError } from "./webauthn";

// The body as JSON, or undefined if it isn't JSON. Parse errors are dropped, not logged:
// V8 copies part of the input into their messages.
async function readJson(c: Context<AppEnv>): Promise<unknown> {
  try {
    return JSON.parse(await c.req.text());
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const setupPage: Handler<AppEnv> = async (c) => {
  const state = await setupState(c.var.league);
  if (state === "closed") return c.notFound();
  if (state === "unconfigured") {
    c.status(503);
    return c.render(<SetupUnavailablePage />, { title: "Setup" });
  }
  if (state === "recovery") return c.render(<RecoveryPage />, { title: "Recover admin access" });
  return c.render(<SetupPage />, { title: "Set up your league" });
};

// Step 1: the setup token and display name in, creation options for a passkey out. In
// recovery the name is an active player's, looked up only once the token is right: the
// page is public, so it never lists who plays.
export const setupOptions: Handler<AppEnv> = async (c) => {
  const league = c.var.league;
  const state = await setupState(league);
  if (state === "closed") return c.notFound();
  if (state === "unconfigured") return c.json({ error: "setup is not configured" }, 503);

  const body = await readJson(c);
  if (!isRecord(body) || typeof body.token !== "string") {
    return c.json({ error: "malformed request" }, 400);
  }
  const check = await checkSetupToken(league, body.token);
  if (check.result === "limited") {
    c.header("Retry-After", String(Math.ceil(check.retryAfterMs / 1000)));
    return c.json({ error: "too many wrong tokens; try again later" }, 429);
  }
  if (check.result === "wrong") return c.json({ error: "wrong setup token" }, 403);

  const displayName = parseDisplayName(body.displayName);
  if (displayName === null) return c.json({ error: DISPLAY_NAME_ERROR }, 400);
  if (state === "recovery") {
    const player = activePlayerByName(league.sql, displayName);
    if (!player) return c.json({ error: "no active player has that display name" }, 404);
    return c.json(startRecovery(league, c.var.origin, player, check.tokenHash));
  }
  if (reservedName(displayName)) return c.json({ error: RESERVED_NAME_ERROR }, 400);
  return c.json(startSetup(league, c.var.origin, displayName, check.tokenHash));
};

// Step 2: the new passkey in; the admin (new, or recovered) and a session out.
export const setupRegister: Handler<AppEnv> = async (c) => {
  const league = c.var.league;
  const state = await setupState(league);
  if (state === "closed") return c.notFound();
  if (state === "unconfigured") return c.json({ error: "setup is not configured" }, 503);

  const credential = parseRegistrationJSON(await readJson(c));
  if (!credential) return c.json({ error: "malformed request" }, 400);
  let sessionToken: string | null;
  try {
    sessionToken = await finishSetup(league, c.var.origin, credential);
  } catch (error) {
    if (error instanceof WebAuthnError) return c.json({ error: error.message }, 400);
    throw error;
  }
  // Another setup or recovery finished while this one was being verified, or the player
  // being recovered was removed.
  if (sessionToken === null) return c.notFound();
  setSessionCookie(c, sessionToken);
  return c.json({ redirect: "/" });
};

// The import routes take the export with the other fields (SPEC.md §4: 5 MB for imports).
// Every other route keeps the 16 KB limit (src/http/middleware.ts).
export const importBodyLimit: MiddlewareHandler<AppEnv> = bodyLimit({
  maxSize: IMPORT_MAX_BYTES + BODY_LIMIT,
  onError: (c) => c.json({ error: IMPORT_TOO_LARGE }, 413),
});

// Import is for a fresh instance only (§3.9): once setup has run, a rotated token reopens it
// for recovery, never for an import.
async function importRefusal(c: Context<AppEnv>): Promise<Response | null> {
  const state = await setupState(c.var.league);
  if (state === "closed") return c.notFound();
  if (state === "unconfigured") return c.json({ error: "setup is not configured" }, 503);
  if (state === "recovery") return c.json({ error: IMPORT_NOT_FRESH }, 409);
  return null;
}

// Step 1 of setup from an export (S15): the setup token, the importer's display name and the
// file in, creation options for a passkey out. The file arrives parsed, inside the JSON, and
// is checked in full here, before the passkey is made. The importer is the active player in
// the file with that name.
export const setupImportOptions: Handler<AppEnv> = async (c) => {
  const refused = await importRefusal(c);
  if (refused) return refused;
  const league = c.var.league;
  const body = await readJson(c);
  if (!isRecord(body) || typeof body.token !== "string") {
    return c.json({ error: "malformed request" }, 400);
  }
  const check = await checkSetupToken(league, body.token);
  if (check.result === "limited") {
    c.header("Retry-After", String(Math.ceil(check.retryAfterMs / 1000)));
    return c.json({ error: "too many wrong tokens; try again later" }, 429);
  }
  if (check.result === "wrong") return c.json({ error: "wrong setup token" }, 403);

  const displayName = parseDisplayName(body.displayName);
  if (displayName === null) return c.json({ error: DISPLAY_NAME_ERROR }, 400);
  const file = await readImport(body.file, league.now());
  if (!file.ok) return c.json({ error: file.error }, file.status);
  const importer = importerByName(file.rows, displayName);
  if (!importer) return c.json({ error: NO_IMPORTER }, 404);
  return c.json(startImport(league, c.var.origin, check.tokenHash, importer, file.hash));
};

// Step 2: the passkey and the same file in; the league, its admin and a session out. The file
// is checked again: nothing is kept between the steps, and the challenge holds its hash. Only
// its size and hash come before the challenge is found (finishImport).
export const setupImportRegister: Handler<AppEnv> = async (c) => {
  const refused = await importRefusal(c);
  if (refused) return refused;
  const league = c.var.league;
  const body = await readJson(c);
  if (!isRecord(body)) return c.json({ error: "malformed request" }, 400);
  const credential = parseRegistrationJSON(body.credential);
  if (!credential) return c.json({ error: "malformed request" }, 400);
  const hashed = await hashImport(body.file);
  if (!hashed.ok) return c.json({ error: hashed.error }, hashed.status);
  let result: Awaited<ReturnType<typeof finishImport>>;
  try {
    result = await finishImport(league, c.var.origin, credential, {
      file: body.file,
      hash: hashed.hash,
    });
  } catch (error) {
    if (error instanceof WebAuthnError) return c.json({ error: error.message }, 400);
    throw error;
  }
  if (!result.ok) {
    // Another setup finished while this one was being verified.
    if (result.status === 404) return c.notFound();
    return c.json({ error: result.error }, result.status);
  }
  setSessionCookie(c, result.token);
  return c.json({ redirect: "/" });
};

export const signinPage: Handler<AppEnv> = (c) => c.render(<SignInPage />, { title: "Sign in" });

// Step 1: request options for a passkey. The body carries nothing the server needs.
export const signinOptions: Handler<AppEnv> = (c) =>
  c.json(startSignIn(c.var.league, c.var.origin));

// Step 2: the passkey's assertion in; a session out.
export const signinVerify: Handler<AppEnv> = async (c) => {
  const credential = parseAuthenticationJSON(await readJson(c));
  if (!credential) return c.json({ error: "malformed request" }, 400);
  let sessionToken: string;
  try {
    sessionToken = await finishSignIn(c.var.league, c.var.origin, credential);
  } catch (error) {
    if (error instanceof WebAuthnError) return c.json({ error: error.message }, 400);
    throw error;
  }
  setSessionCookie(c, sessionToken);
  return c.json({ redirect: "/" });
};

export const invitePage: Handler<AppEnv> = (c) =>
  c.render(<InvitePage />, { title: "Join the league" });

// Step 1: the token from the link's fragment in, creation options for a passkey out.
export const inviteOptions: Handler<AppEnv> = async (c) => {
  const body = await readJson(c);
  if (!isRecord(body) || typeof body.token !== "string") {
    return c.json({ error: "malformed request" }, 400);
  }
  const league = c.var.league;
  const check = await checkInviteToken(league, body.token);
  if (check.result === "limited") {
    c.header("Retry-After", String(Math.ceil(check.retryAfterMs / 1000)));
    return c.json({ error: "too many invalid invites; try again later" }, 429);
  }
  if (check.result === "invalid") {
    return c.json({ error: "invalid invite: ask an admin for a new link" }, 403);
  }
  return c.json(startInvite(league, c.var.origin, check.tokenHash, check.invitee));
};

// Step 2: the new passkey in; the player and a session out.
export const inviteRegister: Handler<AppEnv> = async (c) => {
  const credential = parseRegistrationJSON(await readJson(c));
  if (!credential) return c.json({ error: "malformed request" }, 400);
  let sessionToken: string | null;
  try {
    sessionToken = await finishInvite(c.var.league, c.var.origin, credential);
  } catch (error) {
    if (error instanceof WebAuthnError) return c.json({ error: error.message }, 400);
    throw error;
  }
  if (sessionToken === null) {
    return c.json({ error: "invite no longer valid: ask an admin for a new link" }, 409);
  }
  setSessionCookie(c, sessionToken);
  return c.json({ redirect: "/" });
};

// A plain form post from the nav, so it works without JavaScript.
export const signout: Handler<AppEnv> = async (c) => {
  await endSession(c, c.var.league.sql);
  return c.redirect("/signin", 303);
};
