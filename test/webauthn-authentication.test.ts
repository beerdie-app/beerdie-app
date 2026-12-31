// SPEC.md §5 "WebAuthn": sign-in with a discoverable passkey. Every check the server makes
// on an assertion has a test that breaks only that check.
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { finishSignIn } from "../src/auth/signin";
import { type RegisteredCredential, WebAuthnError } from "../src/auth/webauthn";
import { insertPasskey, revokeCredentials } from "../src/players";
import {
  DAY,
  freshLeague,
  jsonPost,
  leagueContext,
  MINUTE,
  ORIGIN,
  randomToken,
  sessionTokenOf,
  setupAdmin,
  signIn,
  signinOptions,
  T0,
  type TestLeague,
} from "./helpers/league";
import {
  type AuthenticateOptions,
  type AuthenticationResponseJSON,
  type CoseAlg,
  concat,
  FLAG_ED,
  FLAG_UP,
  FLAG_UV,
  fromBase64url,
  SoftAuthenticator,
  toBase64url,
} from "./helpers/soft-authenticator";

// A league whose admin, Ada, registered a passkey on `authenticator` at T0.
async function registered(authenticator = new SoftAuthenticator()): Promise<TestLeague> {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const { response } = await setupAdmin(league, { token, authenticator });
  expect(response.status).toBe(200);
  return league;
}

interface Snapshot {
  sessions: Record<string, SqlStorageValue>[];
  passkeys: Record<string, SqlStorageValue>[];
}

async function snapshot(league: TestLeague): Promise<Snapshot> {
  return {
    sessions: await league.query(
      "SELECT hex(token_hash) AS token, expires_at, last_seen_at FROM sessions ORDER BY token",
    ),
    passkeys: await league.query("SELECT id, sign_count, last_used_at FROM passkeys ORDER BY id"),
  };
}

interface Attempt {
  league: TestLeague;
  before: Snapshot;
  response: Response;
}

async function verify(
  league: TestLeague,
  credential: AuthenticationResponseJSON | string,
): Promise<Attempt> {
  const before = await snapshot(league);
  const init =
    typeof credential === "string"
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: credential }
      : jsonPost(credential);
  return { league, before, response: await league.fetch("/signin/verify", init) };
}

// Ada signs in to a new league with one thing broken.
async function attempt(
  tamper: Partial<AuthenticateOptions> = {},
  {
    authenticator = new SoftAuthenticator(),
    edit,
  }: {
    authenticator?: SoftAuthenticator;
    edit?: (credential: AuthenticationResponseJSON) => void;
  } = {},
): Promise<Attempt> {
  const league = await registered(authenticator);
  const options = await signinOptions(league);
  const credential = await authenticator.authenticate(options, { origin: ORIGIN, ...tamper });
  edit?.(credential);
  return verify(league, credential);
}

async function expectRejected({ league, before, response }: Attempt, error: string) {
  expect(await response.json()).toEqual({ error });
  expect(response.status).toBe(400);
  expect(response.headers.get("set-cookie")).toBeNull();
  // No session was created, and the passkey's counter and last use are untouched.
  expect(await snapshot(league)).toEqual(before);
}

async function expectSignedIn(alg: CoseAlg): Promise<void> {
  const authenticator = new SoftAuthenticator(alg);
  const league = await registered(authenticator);

  const page = await league.fetch("/signin");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('data-webauthn="signin"');

  league.clock.now = T0 + MINUTE;
  const options = await signinOptions(league);
  // Discoverable: no allowCredentials, so nobody types a username.
  expect(options).toEqual({
    challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    rpId: "league.test",
    timeout: 5 * MINUTE,
    userVerification: "required",
    allowCredentials: [],
  });
  const credential = await authenticator.authenticate(options, { origin: ORIGIN });
  const response = await league.fetch("/signin/verify", jsonPost(credential));
  expect(await response.json()).toEqual({ redirect: "/" });
  expect(response.status).toBe(200);
  const [pair, ...attributes] = (response.headers.get("set-cookie") ?? "").split("; ");
  expect(pair).toMatch(/^__Host-bd_session=[A-Za-z0-9_-]{43}$/);
  expect(attributes.sort()).toEqual(
    ["HttpOnly", "Max-Age=7776000", "Path=/", "SameSite=Lax", "Secure"].sort(),
  );

  // A second session next to setup's, and the passkey's use recorded.
  expect(
    await league.query(
      "SELECT player_id, created_at, expires_at, last_seen_at FROM sessions ORDER BY created_at",
    ),
  ).toEqual([
    { player_id: 1, created_at: T0, expires_at: T0 + 90 * DAY, last_seen_at: T0 },
    {
      player_id: 1,
      created_at: T0 + MINUTE,
      expires_at: T0 + MINUTE + 90 * DAY,
      last_seen_at: T0 + MINUTE,
    },
  ]);
  expect(await league.query("SELECT alg, sign_count, last_used_at FROM passkeys")).toEqual([
    { alg, sign_count: 0, last_used_at: T0 + MINUTE },
  ]);
  expect(await league.query("SELECT * FROM challenges")).toEqual([]);

  const home = await league.fetch("/", {
    headers: { Cookie: `__Host-bd_session=${sessionTokenOf(response)}` },
  });
  expect(home.status).toBe(200);
  expect(await home.text()).toContain("Signed in as Ada");
}

it("signs in with ES256", async () => {
  await expectSignedIn(-7);
});

it("signs in with RS256", async () => {
  await expectSignedIn(-257);
});

it("rejects a wrong origin", async () => {
  await expectRejected(await attempt({ origin: "https://evil.test" }), "unexpected origin");
  await expectRejected(await attempt({ origin: "http://league.test" }), "unexpected origin");
});

it("rejects a cross-origin ceremony", async () => {
  await expectRejected(await attempt({ crossOrigin: true }), "cross-origin ceremony");
});

it("rejects a wrong rpIdHash", async () => {
  await expectRejected(await attempt({ rpId: "evil.test" }), "unexpected rpIdHash");
});

it("rejects a wrong type", async () => {
  await expectRejected(await attempt({ type: "webauthn.create" }), "unexpected type");
});

it("rejects an unknown challenge", async () => {
  const challenge = toBase64url(crypto.getRandomValues(new Uint8Array(32)));
  await expectRejected(await attempt({ challenge }), "unknown challenge");
});

it("rejects a challenge issued for another ceremony", async () => {
  const authenticator = new SoftAuthenticator();
  const league = await registered(authenticator);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  await league.query(
    "INSERT INTO challenges (challenge, purpose, context, expires_at) VALUES (?, 'setup', ?, ?)",
    challenge,
    JSON.stringify({ origin: ORIGIN }),
    T0 + 5 * MINUTE,
  );
  const options = { challenge: toBase64url(challenge), rpId: "league.test" };
  const credential = await authenticator.authenticate(options, { origin: ORIGIN });
  await expectRejected(await verify(league, credential), "unknown challenge");
});

it("rejects a challenge issued for another origin", async () => {
  // Before setup pins the origin, each host gets challenges for its own origin. One issued
  // on a.test can't finish on b.test. The check comes before the credential is looked
  // up, so no passkey is needed.
  const league = await freshLeague();
  const issued = await league.fetch("https://a.test/signin/options", {
    ...jsonPost({}),
    origin: "https://a.test",
  });
  const { challenge } = await issued.json<{ challenge: string }>();
  const clientData = { type: "webauthn.get", challenge, origin: "https://b.test" };
  const credential: AuthenticationResponseJSON = {
    id: "AAAA",
    rawId: "AAAA",
    type: "public-key",
    response: {
      clientDataJSON: toBase64url(new TextEncoder().encode(JSON.stringify(clientData))),
      authenticatorData: "AA",
      signature: "AA",
      userHandle: "AA",
    },
  };
  const response = await league.fetch("https://b.test/signin/verify", {
    ...jsonPost(credential),
    origin: "https://b.test",
  });
  expect(await response.json()).toEqual({ error: "challenge issued for another origin" });
  expect(response.status).toBe(400);
  expect(await league.query("SELECT id FROM challenges")).toEqual([]);
});

it("rejects an expired challenge", async () => {
  const signInAfter = async (age: number) => {
    const authenticator = new SoftAuthenticator();
    const league = await registered(authenticator);
    const options = await signinOptions(league);
    const credential = await authenticator.authenticate(options, { origin: ORIGIN });
    league.clock.now = T0 + age;
    return verify(league, credential);
  };

  // Challenges last 5 minutes.
  expect((await signInAfter(5 * MINUTE - 1)).response.status).toBe(200);
  await expectRejected(await signInAfter(5 * MINUTE), "challenge expired");
});

it("rejects a reused challenge", async () => {
  const authenticator = new SoftAuthenticator();
  const league = await registered(authenticator);

  // A successful sign-in can't be replayed.
  const { response, credential } = await signIn(league, authenticator);
  expect(response.status).toBe(200);
  await expectRejected(await verify(league, credential), "unknown challenge");

  // A failed attempt uses the challenge up too.
  const options = await signinOptions(league);
  const failed = await authenticator.authenticate(options, {
    origin: ORIGIN,
    flags: (flags) => flags & ~FLAG_UV,
  });
  await expectRejected(await verify(league, failed), "user verification required");
  const valid = await authenticator.authenticate(options, { origin: ORIGIN });
  await expectRejected(await verify(league, valid), "unknown challenge");
});

it("rejects a missing UP flag", async () => {
  await expectRejected(
    await attempt({ flags: (flags) => flags & ~FLAG_UP }),
    "user presence required",
  );
});

it("rejects a missing UV flag", async () => {
  await expectRejected(
    await attempt({ flags: (flags) => flags & ~FLAG_UV }),
    "user verification required",
  );
});

// CBOR appears in an assertion only as the extensions block, flagged by ED.
function withExtensions(extensions: number[]): Partial<AuthenticateOptions> {
  return { flags: (flags) => flags | FLAG_ED, authData: (data) => concat(data, extensions) };
}

it("rejects truncated CBOR", async () => {
  // A well-formed extensions block (an empty map) is fine.
  expect((await attempt(withExtensions([0xa0]))).response.status).toBe(200);
  // A map of one entry that ends before the entry.
  await expectRejected(await attempt(withExtensions([0xa1])), "invalid CBOR");
  // A text key that ends early.
  await expectRejected(await attempt(withExtensions([0xa1, 0x63, 0x61])), "invalid CBOR");
});

it("rejects an unsupported CBOR major type", async () => {
  // A tag (major type 6) around an empty map.
  await expectRejected(await attempt(withExtensions([0xc0, 0xa0])), "invalid CBOR");
  // A half-precision float (major type 7).
  await expectRejected(await attempt(withExtensions([0xf9, 0x3c, 0x00])), "invalid CBOR");
});

it("rejects malformed authenticator data", async () => {
  // Shorter than rpIdHash, flags and the counter.
  await expectRejected(
    await attempt({ authData: (data) => data.slice(0, 36) }),
    "malformed authenticator data",
  );
  // Trailing bytes without the ED flag.
  await expectRejected(
    await attempt({ authData: (data) => concat(data, [0]) }),
    "malformed authenticator data",
  );
});

it("rejects a bad signature", async () => {
  const flipLastByte = (signature: Uint8Array) => {
    const copy = signature.slice();
    copy[copy.length - 1] = (copy.at(-1) ?? 0) ^ 0x01;
    return copy;
  };
  for (const alg of [-7, -257] as const) {
    await expectRejected(
      await attempt({ signature: flipLastByte }, { authenticator: new SoftAuthenticator(alg) }),
      "invalid signature",
    );
  }
  // A correct ES256 signature, but as raw r‖s instead of DER.
  await expectRejected(await attempt({ rawEcdsa: true }), "invalid signature");
  // Signed over different client data than was sent.
  await expectRejected(
    await attempt(
      {},
      {
        edit: (credential) => {
          const clientData = JSON.parse(
            new TextDecoder().decode(fromBase64url(credential.response.clientDataJSON)),
          );
          credential.response.clientDataJSON = toBase64url(
            new TextEncoder().encode(JSON.stringify({ ...clientData, extra: 1 })),
          );
        },
      },
    ),
    "invalid signature",
  );
});

it("rejects an unknown credential", async () => {
  // Ada's passkey from another league on the same domain.
  const stranger = new SoftAuthenticator();
  await registered(stranger);
  const league = await registered();
  const options = await signinOptions(league);
  const credential = await stranger.authenticate(options, { origin: ORIGIN });
  await expectRejected(await verify(league, credential), "unknown credential");
});

// The same check also refuses a passkey revoked while the signature was being checked,
// a race no deterministic test can stage (SPEC.md S5).
it("rejects a removed player's credential", async () => {
  const authenticator = new SoftAuthenticator();
  const league = await registered(authenticator);
  await league.query("UPDATE players SET status = 'removed', removed_at = ?", T0);
  const options = await signinOptions(league);
  const credential = await authenticator.authenticate(options, { origin: ORIGIN });
  await expectRejected(await verify(league, credential), "removed player or revoked passkey");
});

// Other requests run while the assertion's signature is checked. A re-enrollment that lands
// then deletes Ada's passkey and inserts her new device's, and SQLite gives the new row the
// old one's id: the recheck must not take it for the passkey that signed.
it("rejects a passkey replaced while its assertion was checked", async () => {
  const authenticator = new SoftAuthenticator();
  const league = await registered(authenticator);
  const options = await signinOptions(league);
  const credential = await authenticator.authenticate(options, { origin: ORIGIN });
  const { publicKey } = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const newDevice: RegisteredCredential = {
    id: crypto.getRandomValues(new Uint8Array(16)),
    alg: -7,
    publicKeyJwk: (await crypto.subtle.exportKey("jwk", publicKey)) as JsonWebKey,
    signCount: 0,
  };

  await runInDurableObject(league.stub, async (instance, state) => {
    const { sql } = state.storage;
    const passkeyIds = () => sql.exec<{ id: number }>("SELECT id FROM passkeys").toArray();
    const [old] = passkeyIds();
    const signingIn = finishSignIn(leagueContext(instance, state), ORIGIN, credential);
    // Runs before signingIn resumes: what a re-enrollment writes (src/auth/invites.ts).
    state.storage.transactionSync(() => {
      revokeCredentials(sql, 1);
      insertPasskey(sql, 1, newDevice, instance.now());
    });
    expect(passkeyIds()).toEqual([old]);
    const error = await signingIn.then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(WebAuthnError);
    expect((error as Error).message).toBe("removed player or revoked passkey");
  });
  expect(await league.query("SELECT player_id FROM sessions")).toEqual([]);
});

it("rejects a user handle that is not the credential's player", async () => {
  await expectRejected(
    await attempt({ userHandle: crypto.getRandomValues(new Uint8Array(16)) }),
    "user handle mismatch",
  );
});

it("rejects an id that differs from rawId", async () => {
  const otherId = toBase64url(crypto.getRandomValues(new Uint8Array(16)));
  await expectRejected(
    await attempt(
      {},
      {
        edit: (credential) => {
          credential.id = otherId;
        },
      },
    ),
    "credential id mismatch",
  );
});

it("rejects a credential type other than public-key", async () => {
  await expectRejected(
    await attempt(
      {},
      {
        edit: (credential) => {
          credential.type = "password";
        },
      },
    ),
    "unexpected credential type",
  );
});

it("rejects a malformed sign-in body", async () => {
  const league = await registered();
  const response = { clientDataJSON: "e30", authenticatorData: "AA", signature: "AA" };
  for (const body of [
    "not json",
    "[]",
    "{}",
    JSON.stringify({ id: "x", rawId: "x", type: "public-key", response: {} }),
    // A non-discoverable credential has no user handle.
    JSON.stringify({ id: "x", rawId: "x", type: "public-key", response }),
    JSON.stringify({
      id: "x",
      rawId: "x",
      type: "public-key",
      response: { ...response, userHandle: null },
    }),
  ]) {
    const result = await verify(league, body);
    expect(result.response.status, body).toBe(400);
    expect(await result.response.json(), body).toEqual({ error: "malformed request" });
    expect(await snapshot(league), body).toEqual(result.before);
  }
});

// An assertion names no algorithm: it is fixed when the passkey is registered, and the
// registration tests reject anything but ES256 and RS256. The table can't hold another.
it("a passkey with an unsupported algorithm can't be stored", async () => {
  const league = await registered();
  await expect(
    league.query(
      `INSERT INTO passkeys (player_id, credential_id, public_key_jwk, alg, sign_count, created_at)
       VALUES (1, ?, '{}', -8, 0, ?)`,
      crypto.getRandomValues(new Uint8Array(16)),
      T0,
    ),
  ).rejects.toThrow(/CHECK constraint failed/);
});

it("accepts zero sign counts", async () => {
  // Synced passkeys report 0 every time.
  const authenticator = new SoftAuthenticator();
  const league = await registered(authenticator);
  for (const round of [1, 2]) {
    const { response } = await signIn(league, authenticator, { signCount: 0 });
    expect(response.status, `sign-in ${round}`).toBe(200);
  }
  expect(await league.query("SELECT sign_count FROM passkeys")).toEqual([{ sign_count: 0 }]);
});

it("rejects sign-count regression", async () => {
  const authenticator = new SoftAuthenticator();
  const league = await registered(authenticator);
  await league.query("UPDATE passkeys SET sign_count = 5");

  // A counter that doesn't move forward suggests a cloned authenticator.
  for (const signCount of [5, 4, 0]) {
    const options = await signinOptions(league);
    const credential = await authenticator.authenticate(options, { origin: ORIGIN, signCount });
    await expectRejected(await verify(league, credential), "sign count regression");
  }

  const { response } = await signIn(league, authenticator, { signCount: 6 });
  expect(response.status).toBe(200);
  expect(await league.query("SELECT sign_count FROM passkeys")).toEqual([{ sign_count: 6 }]);
});
