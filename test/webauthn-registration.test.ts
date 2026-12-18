// SPEC.md §5 "WebAuthn": every check the server makes on a registration has a test that
// breaks only that check. Registrations go through /setup/register, the only
// registration ceremony until invites (S4).
import { expect, it } from "vitest";
import {
  freshLeague,
  jsonPost,
  MINUTE,
  ORIGIN,
  randomToken,
  setupOptions,
  T0,
  type TestLeague,
} from "./helpers/league";
import {
  type CoseAlg,
  concat,
  FLAG_AT,
  FLAG_UP,
  FLAG_UV,
  fromBase64url,
  type RegisterOptions,
  type RegistrationResponseJSON,
  SoftAuthenticator,
  toBase64url,
} from "./helpers/soft-authenticator";

interface Attempt {
  league: TestLeague;
  response: Response;
}

async function attempt(
  tamper: Partial<RegisterOptions> = {},
  {
    authenticator = new SoftAuthenticator(),
    edit,
  }: {
    authenticator?: SoftAuthenticator;
    edit?: (credential: RegistrationResponseJSON) => void;
  } = {},
): Promise<Attempt> {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const options = await setupOptions(league, token);
  const credential = await authenticator.register(options, { origin: ORIGIN, ...tamper });
  edit?.(credential);
  return { league, response: await league.fetch("/setup/register", jsonPost(credential)) };
}

async function expectRejected({ league, response }: Attempt, error: string): Promise<void> {
  expect(await response.json()).toEqual({ error });
  expect(response.status).toBe(400);
  expect(response.headers.get("set-cookie")).toBeNull();
  // Nothing was created, and setup is still open.
  expect(await league.query("SELECT id FROM players")).toEqual([]);
  expect(await league.query("SELECT id FROM passkeys")).toEqual([]);
  expect(await league.query("SELECT key FROM meta WHERE key = 'setup_token_hash'")).toEqual([]);
  expect((await league.fetch("/setup")).status).toBe(200);
}

// The attestation object's bytes, rewritten.
function editAttestation(edit: (bytes: Uint8Array) => Uint8Array) {
  return (credential: RegistrationResponseJSON) => {
    const bytes = fromBase64url(credential.response.attestationObject);
    credential.response.attestationObject = toBase64url(edit(bytes));
  };
}

// Where the COSE key starts in authenticatorData: after rpIdHash (32), flags (1), sign
// count (4), AAGUID (16), the credential id length (2) and the credential id.
function coseKeyOffset(authData: Uint8Array): number {
  return 55 + (((authData[53] ?? 0) << 8) | (authData[54] ?? 0));
}

async function expectRegistered(alg: CoseAlg, kty: string): Promise<void> {
  const { league, response } = await attempt({}, { authenticator: new SoftAuthenticator(alg) });
  expect(await response.json()).toEqual({ redirect: "/" });
  expect(response.status).toBe(200);
  const [passkey] = await league.query<{ alg: number; public_key_jwk: string }>(
    "SELECT alg, public_key_jwk FROM passkeys",
  );
  expect(passkey?.alg).toBe(alg);
  expect(JSON.parse(passkey?.public_key_jwk ?? "{}")).toMatchObject({ kty });
}

it("registers a passkey with ES256", async () => {
  await expectRegistered(-7, "EC");
});

it("registers a passkey with RS256", async () => {
  await expectRegistered(-257, "RSA");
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
  await expectRejected(await attempt({ type: "webauthn.get" }), "unexpected type");
});

it("rejects an unknown challenge", async () => {
  const challenge = toBase64url(crypto.getRandomValues(new Uint8Array(32)));
  await expectRejected(await attempt({ challenge }), "unknown challenge");
});

it("rejects an expired challenge", async () => {
  const token = randomToken();
  const register = async (age: number) => {
    const league = await freshLeague({ SETUP_TOKEN: token });
    const options = await setupOptions(league, token);
    const credential = await new SoftAuthenticator().register(options, { origin: ORIGIN });
    league.clock.now = T0 + age;
    return { league, response: await league.fetch("/setup/register", jsonPost(credential)) };
  };

  // Challenges last 5 minutes.
  expect((await register(5 * MINUTE - 1)).response.status).toBe(200);
  await expectRejected(await register(5 * MINUTE), "challenge expired");
});

it("rejects a reused challenge", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const options = await setupOptions(league, token);
  const authenticator = new SoftAuthenticator();

  // A failed attempt uses the challenge up.
  const failed = await authenticator.register(options, {
    origin: ORIGIN,
    flags: (flags) => flags & ~FLAG_UV,
  });
  const first = await league.fetch("/setup/register", jsonPost(failed));
  expect(await first.json()).toEqual({ error: "user verification required" });

  const valid = await authenticator.register(options, { origin: ORIGIN });
  await expectRejected(
    { league, response: await league.fetch("/setup/register", jsonPost(valid)) },
    "unknown challenge",
  );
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

it("rejects authenticator data without a credential", async () => {
  await expectRejected(
    await attempt({ flags: (flags) => flags & ~FLAG_AT, authData: (data) => data.slice(0, 37) }),
    "missing credential data",
  );
});

it("rejects trailing bytes after the credential public key", async () => {
  await expectRejected(
    await attempt({ authData: (data) => concat(data, [0]) }),
    "malformed authenticator data",
  );
});

it("rejects a credential id that differs from the authenticator data", async () => {
  const otherId = toBase64url(crypto.getRandomValues(new Uint8Array(16)));
  await expectRejected(
    await attempt(
      {},
      {
        edit: (credential) => {
          credential.id = otherId;
          credential.rawId = otherId;
        },
      },
    ),
    "credential id mismatch",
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

it("rejects a credential id over 1023 bytes", async () => {
  expect((await attempt({ credentialIdLength: 1023 })).response.status).toBe(200);
  await expectRejected(await attempt({ credentialIdLength: 1024 }), "malformed authenticator data");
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

it("rejects a non-empty attestation statement", async () => {
  await expectRejected(
    await attempt({ attStmt: new Map([["sig", new Uint8Array(8)]]) }),
    "malformed attestation object",
  );
});

it("rejects client data that is not a JSON object with a challenge", async () => {
  const encode = (text: string) => toBase64url(new TextEncoder().encode(text));
  for (const clientData of [
    "not json",
    "[]",
    JSON.stringify({ type: "webauthn.create", origin: ORIGIN }),
    JSON.stringify({ type: "webauthn.create", origin: ORIGIN, challenge: "!!" }),
  ]) {
    await expectRejected(
      await attempt(
        {},
        {
          edit: (credential) => {
            credential.response.clientDataJSON = encode(clientData);
          },
        },
      ),
      "malformed client data",
    );
  }
});

it("rejects an unsupported algorithm", async () => {
  await expectRejected(
    await attempt({}, { authenticator: new SoftAuthenticator(-8) }),
    "unsupported algorithm",
  );
});

it("rejects an RSA key under 2048 bits", async () => {
  await expectRejected(
    await attempt({}, { authenticator: new SoftAuthenticator(-257, { modulusLength: 1024 }) }),
    "invalid public key",
  );
});

it("rejects an EC key that is not a P-256 point", async () => {
  await expectRejected(
    await attempt({
      coseKey: (key) => {
        key.set(-3, key.get(-2) ?? new Uint8Array(32));
        return key;
      },
    }),
    "invalid public key",
  );
  await expectRejected(
    await attempt({ coseKey: (key) => key.set(-1, 2) }), // crv: P-384
    "invalid public key",
  );
});

it("rejects an EC key with the wrong key type or coordinate size", async () => {
  await expectRejected(
    await attempt({ coseKey: (key) => key.set(1, 3) }), // kty: RSA, with alg ES256
    "invalid public key",
  );
  await expectRejected(
    await attempt({ coseKey: (key) => key.set(-2, concat([0], key.get(-2) as Uint8Array)) }),
    "invalid public key",
  );
});

it("rejects truncated CBOR", async () => {
  // The attestation object ends early.
  await expectRejected(
    await attempt({}, { edit: editAttestation((bytes) => bytes.slice(0, -10)) }),
    "invalid CBOR",
  );
  // The attestation object is whole, but the COSE key inside authData ends early.
  await expectRejected(await attempt({ authData: (data) => data.slice(0, -5) }), "invalid CBOR");
});

it("rejects an unsupported CBOR major type", async () => {
  // A tag (major type 6) around the attestation object.
  await expectRejected(
    await attempt({}, { edit: editAttestation((bytes) => concat([0xc0], bytes)) }),
    "invalid CBOR",
  );
  // A half-precision float (major type 7) where the COSE key should be.
  await expectRejected(
    await attempt({
      authData: (data) => concat(data.slice(0, coseKeyOffset(data)), [0xf9, 0x3c, 0x00]),
    }),
    "invalid CBOR",
  );
});

it("rejects an attestation format other than none", async () => {
  await expectRejected(await attempt({ fmt: "packed" }), "unsupported attestation format");
});

it("rejects a malformed registration body", async () => {
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  for (const body of [
    "not json",
    "[]",
    "{}",
    JSON.stringify({ id: "x", rawId: "x", type: "public-key", response: {} }),
    JSON.stringify({
      id: "x",
      rawId: "x",
      type: "public-key",
      response: { clientDataJSON: "!!", attestationObject: "AA" },
    }),
  ]) {
    const response = await league.fetch("/setup/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(response.status, body).toBe(400);
  }
  expect(await league.query("SELECT id FROM players")).toEqual([]);
});
