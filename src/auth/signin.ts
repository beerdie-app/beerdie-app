// Passkey sign-in (SPEC.md §3.4). The credential is discoverable: the browser offers the
// player's passkeys, and its userHandle names the player, so there is no username field.
import type { LeagueContext } from "../http/context";
import { insertSession, newSession } from "./session";
import {
  type AuthenticationJSON,
  CHALLENGE_TTL_MS,
  checkSignCount,
  decodeClientData,
  ES256,
  equalBytes,
  fromBase64url,
  RS256,
  randomBytes,
  requestOptions,
  verifyAuthentication,
  WebAuthnError,
} from "./webauthn";

// Stored with the challenge: the origin it was issued for.
interface SignInContext {
  origin: string;
}

// Request options for a passkey. `origin` is the league's origin as this request sees it.
export function startSignIn(league: LeagueContext, origin: string) {
  const now = league.now();
  const challenge = randomBytes(32);
  const context: SignInContext = { origin };
  league.sql.exec("DELETE FROM challenges WHERE expires_at <= ?", now);
  league.sql.exec(
    "INSERT INTO challenges (challenge, purpose, context, expires_at) VALUES (?, 'signin', ?, ?)",
    challenge,
    JSON.stringify(context),
    now + CHALLENGE_TTL_MS,
  );
  return requestOptions({ challenge, rpId: new URL(origin).hostname });
}

interface PasskeyRow extends Record<string, SqlStorageValue> {
  id: number;
  player_id: number;
  public_key_jwk: string;
  alg: number;
  webauthn_user_id: ArrayBuffer;
}

// Verifies a sign-in and returns the new session's token. Throws WebAuthnError when a
// check fails; nothing is written then.
export async function finishSignIn(
  league: LeagueContext,
  origin: string,
  credential: AuthenticationJSON,
): Promise<string> {
  const { sql } = league;
  const clientData = decodeClientData(credential.response.clientDataJSON);
  // Deleted on first use, so a challenge never gets a second try, even after a failure.
  const challenge = sql
    .exec<{ context: string; expires_at: number }>(
      "DELETE FROM challenges WHERE challenge = ? AND purpose = 'signin' RETURNING context, expires_at",
      clientData.challenge,
    )
    .toArray()[0];
  if (!challenge) throw new WebAuthnError("unknown challenge");
  if (challenge.expires_at <= league.now()) throw new WebAuthnError("challenge expired");
  const context = JSON.parse(challenge.context) as SignInContext;
  // Started on one host, finished on another (possible only before setup pins the origin).
  if (context.origin !== origin) throw new WebAuthnError("challenge issued for another origin");

  const rawId = fromBase64url(credential.rawId);
  if (credential.id !== credential.rawId || !rawId) {
    throw new WebAuthnError("credential id mismatch");
  }
  const passkey = sql
    .exec<PasskeyRow>(
      `SELECT passkeys.id, passkeys.player_id, passkeys.public_key_jwk, passkeys.alg,
              players.webauthn_user_id
       FROM passkeys JOIN players ON players.id = passkeys.player_id
       WHERE passkeys.credential_id = ?`,
      rawId,
    )
    .toArray()[0];
  if (!passkey) throw new WebAuthnError("unknown credential");
  const userHandle = fromBase64url(credential.response.userHandle);
  if (!userHandle || !equalBytes(userHandle, new Uint8Array(passkey.webauthn_user_id))) {
    throw new WebAuthnError("user handle mismatch");
  }
  const { alg } = passkey;
  if (alg !== ES256 && alg !== RS256) throw new WebAuthnError("unsupported algorithm");

  const { signCount } = await verifyAuthentication(
    credential,
    clientData,
    { alg, publicKeyJwk: JSON.parse(passkey.public_key_jwk) as JsonWebKey },
    { origin: context.origin, rpId: new URL(context.origin).hostname },
  );
  const session = await newSession();

  // No await from here: the checks and the writes run as one, and commit together. The
  // player's status and the sign count are checked here and only here: other requests run
  // during the awaits above, so a removal, a re-enrollment or another sign-in with this
  // passkey may have landed since it was first read.
  return league.storage.transactionSync(() => {
    // One check for both a removed player and a revoked passkey. The passkey is found by its
    // credential id as well as its row id: a re-enrollment or recovery during the awaits
    // deletes it and inserts the new device's passkey, which SQLite can give the same id.
    const current = sql
      .exec<{ sign_count: number }>(
        `SELECT passkeys.sign_count
         FROM passkeys JOIN players ON players.id = passkeys.player_id
         WHERE passkeys.id = ? AND passkeys.credential_id = ? AND players.status = 'active'`,
        passkey.id,
        rawId,
      )
      .toArray()[0];
    if (!current) throw new WebAuthnError("removed player or revoked passkey");
    checkSignCount(current.sign_count, signCount);
    const now = league.now();
    sql.exec(
      "UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?",
      signCount,
      now,
      passkey.id,
    );
    insertSession(sql, session, passkey.player_id, now);
    return session.token;
  });
}
