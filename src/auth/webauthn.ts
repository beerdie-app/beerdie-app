// WebAuthn for passkeys, hand-written (SPEC.md §3.4): registration with attestation
// "none" only, sign-in with discoverable credentials, ES256 and RS256 only, and user
// verification required on both.
import { CborError, type CborValue, decodeCbor, decodeCborPrefix } from "./cbor";

export const ES256 = -7;
export const RS256 = -257;
export type Alg = typeof ES256 | typeof RS256;

export const CHALLENGE_TTL_MS = 5 * 60_000;
const RP_NAME = "beerdie";

// A check failed. The message names which one, for the client and the tests; it never
// carries request data, and like every error message it is not logged.
export class WebAuthnError extends Error {
  override name = "WebAuthnError";
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;

export function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Strict: only the base64url alphabet, no padding, no impossible lengths.
export function fromBase64url(text: string): Uint8Array | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "===".slice((base64.length + 3) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export async function sha256(input: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// Constant time for equal lengths; lengths are not secret here (digests, credential ids).
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}

// PublicKeyCredentialCreationOptions in JSON form; public/app.js decodes the base64url
// fields before calling navigator.credentials.create().
export function creationOptions({
  challenge,
  rpId,
  userId,
  displayName,
}: {
  challenge: Uint8Array;
  rpId: string;
  userId: Uint8Array;
  displayName: string;
}) {
  return {
    challenge: toBase64url(challenge),
    rp: { id: rpId, name: RP_NAME },
    user: { id: toBase64url(userId), name: displayName, displayName },
    pubKeyCredParams: [
      { type: "public-key", alg: ES256 },
      { type: "public-key", alg: RS256 },
    ],
    timeout: CHALLENGE_TTL_MS,
    attestation: "none",
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
  };
}

// PublicKeyCredentialRequestOptions in JSON form. No allowCredentials: the credential is
// discoverable, so the browser offers the player's passkeys and nobody types a username.
export function requestOptions({ challenge, rpId }: { challenge: Uint8Array; rpId: string }) {
  return {
    challenge: toBase64url(challenge),
    rpId,
    timeout: CHALLENGE_TTL_MS,
    userVerification: "required",
    allowCredentials: [],
  };
}

// The registration credential as public/app.js posts it, still base64url-encoded.
export interface RegistrationJSON {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The request body's shape; null if it isn't a registration credential.
export function parseRegistrationJSON(body: unknown): RegistrationJSON | null {
  if (!isRecord(body) || !isRecord(body.response)) return null;
  const { id, rawId, type } = body;
  const { clientDataJSON, attestationObject } = body.response;
  for (const field of [id, rawId, type, clientDataJSON, attestationObject]) {
    if (typeof field !== "string") return null;
  }
  return {
    id: id as string,
    rawId: rawId as string,
    type: type as string,
    response: {
      clientDataJSON: clientDataJSON as string,
      attestationObject: attestationObject as string,
    },
  };
}

// The sign-in credential as public/app.js posts it, still base64url-encoded. userHandle
// is required: a discoverable credential always returns one.
export interface AuthenticationJSON {
  id: string;
  rawId: string;
  type: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string;
  };
}

// The request body's shape; null if it isn't a sign-in credential.
export function parseAuthenticationJSON(body: unknown): AuthenticationJSON | null {
  if (!isRecord(body) || !isRecord(body.response)) return null;
  const { id, rawId, type } = body;
  const { clientDataJSON, authenticatorData, signature, userHandle } = body.response;
  for (const field of [id, rawId, type, clientDataJSON, authenticatorData, signature, userHandle]) {
    if (typeof field !== "string") return null;
  }
  return {
    id: id as string,
    rawId: rawId as string,
    type: type as string,
    response: {
      clientDataJSON: clientDataJSON as string,
      authenticatorData: authenticatorData as string,
      signature: signature as string,
      userHandle: userHandle as string,
    },
  };
}

export interface ClientData {
  type: string;
  challenge: Uint8Array;
  origin: string;
  crossOrigin: boolean;
}

export function decodeClientData(encoded: string): ClientData {
  const bytes = fromBase64url(encoded);
  if (!bytes) throw new WebAuthnError("malformed client data");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new WebAuthnError("malformed client data");
  }
  if (!isRecord(parsed)) throw new WebAuthnError("malformed client data");
  const { type, challenge, origin, crossOrigin } = parsed;
  const challengeBytes = typeof challenge === "string" ? fromBase64url(challenge) : null;
  if (typeof type !== "string" || typeof origin !== "string" || !challengeBytes) {
    throw new WebAuthnError("malformed client data");
  }
  return { type, challenge: challengeBytes, origin, crossOrigin: crossOrigin === true };
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

interface AuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  credential: { id: Uint8Array; publicKey: CborValue } | null;
}

function parseAuthenticatorData(bytes: Uint8Array): AuthenticatorData {
  const malformed = () => new WebAuthnError("malformed authenticator data");
  if (bytes.length < 37) throw malformed();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(32);
  const data: AuthenticatorData = {
    rpIdHash: bytes.slice(0, 32),
    flags,
    signCount: view.getUint32(33),
    credential: null,
  };
  let offset = 37;
  if (flags & FLAG_AT) {
    // AAGUID (16 bytes), then a 2-byte length and the credential id.
    if (bytes.length < offset + 18) throw malformed();
    const idLength = view.getUint16(offset + 16);
    offset += 18;
    if (idLength < 1 || idLength > 1023 || bytes.length < offset + idLength) throw malformed();
    const id = bytes.slice(offset, offset + idLength);
    const { value, end } = decodeCborPrefix(bytes, offset + idLength);
    data.credential = { id, publicKey: value };
    offset = end;
  }
  if (flags & FLAG_ED) offset = decodeCborPrefix(bytes, offset).end;
  if (offset !== bytes.length) throw malformed();
  return data;
}

function coseBytes(key: Map<unknown, CborValue>, label: number): Uint8Array | null {
  const value = key.get(label);
  return value instanceof Uint8Array ? value : null;
}

// JWK integers must not have leading zero bytes (RFC 7518 §6.3.1); some authenticators
// pad the COSE ones.
function withoutLeadingZeros(bytes: Uint8Array | null): Uint8Array | null {
  if (!bytes) return null;
  const start = bytes.findIndex((byte) => byte !== 0);
  return start === -1 ? new Uint8Array() : bytes.subarray(start);
}

// A COSE_Key (RFC 9053) as a JWK, imported to prove it is a usable public key.
async function importCoseKey(cose: CborValue): Promise<{ alg: Alg; jwk: JsonWebKey }> {
  if (!(cose instanceof Map)) throw new WebAuthnError("invalid public key");
  const alg = cose.get(3);
  const kty = cose.get(1);
  let jwk: JsonWebKey;
  let algorithm: SubtleCryptoImportKeyAlgorithm;
  if (alg === ES256) {
    const x = coseBytes(cose, -2);
    const y = coseBytes(cose, -3);
    if (kty !== 2 || cose.get(-1) !== 1 || x?.length !== 32 || y?.length !== 32) {
      throw new WebAuthnError("invalid public key");
    }
    jwk = { kty: "EC", crv: "P-256", x: toBase64url(x), y: toBase64url(y) };
    algorithm = { name: "ECDSA", namedCurve: "P-256" };
  } else if (alg === RS256) {
    const n = withoutLeadingZeros(coseBytes(cose, -1));
    const e = withoutLeadingZeros(coseBytes(cose, -2));
    // A modulus of 2048 bits or more.
    if (kty !== 3 || !n || !e || n.length < 256 || e.length === 0) {
      throw new WebAuthnError("invalid public key");
    }
    jwk = { kty: "RSA", n: toBase64url(n), e: toBase64url(e), alg: "RS256" };
    algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  } else {
    throw new WebAuthnError("unsupported algorithm");
  }
  try {
    await crypto.subtle.importKey("jwk", jwk, algorithm, true, ["verify"]);
  } catch {
    throw new WebAuthnError("invalid public key");
  }
  return { alg, jwk };
}

export interface RegisteredCredential {
  id: Uint8Array;
  alg: Alg;
  publicKeyJwk: JsonWebKey;
  signCount: number;
}

// Verifies a registration whose challenge the caller has already found and used up.
// `origin` is the league's origin and `rpId` its hostname.
export async function verifyRegistration(
  credential: RegistrationJSON,
  clientData: ClientData,
  expected: { origin: string; rpId: string },
): Promise<RegisteredCredential> {
  if (clientData.type !== "webauthn.create") throw new WebAuthnError("unexpected type");
  if (clientData.origin !== expected.origin) throw new WebAuthnError("unexpected origin");
  if (clientData.crossOrigin) throw new WebAuthnError("cross-origin ceremony");
  if (credential.type !== "public-key") throw new WebAuthnError("unexpected credential type");

  const encoded = fromBase64url(credential.response.attestationObject);
  if (!encoded) throw new WebAuthnError("malformed attestation object");
  let attestation: CborValue;
  let authData: AuthenticatorData;
  try {
    attestation = decodeCbor(encoded);
    if (!(attestation instanceof Map)) throw new WebAuthnError("malformed attestation object");
    if (attestation.get("fmt") !== "none") {
      throw new WebAuthnError("unsupported attestation format");
    }
    const statement = attestation.get("attStmt");
    const rawAuthData = attestation.get("authData");
    if (!(statement instanceof Map) || statement.size !== 0) {
      throw new WebAuthnError("malformed attestation object");
    }
    if (!(rawAuthData instanceof Uint8Array)) {
      throw new WebAuthnError("malformed attestation object");
    }
    authData = parseAuthenticatorData(rawAuthData);
  } catch (error) {
    if (error instanceof CborError) throw new WebAuthnError("invalid CBOR");
    throw error;
  }

  if (!equalBytes(authData.rpIdHash, await sha256(expected.rpId))) {
    throw new WebAuthnError("unexpected rpIdHash");
  }
  if (!(authData.flags & FLAG_UP)) throw new WebAuthnError("user presence required");
  if (!(authData.flags & FLAG_UV)) throw new WebAuthnError("user verification required");
  if (!authData.credential) throw new WebAuthnError("missing credential data");

  const rawId = fromBase64url(credential.rawId);
  if (credential.id !== credential.rawId || !rawId || !equalBytes(rawId, authData.credential.id)) {
    throw new WebAuthnError("credential id mismatch");
  }

  const { alg, jwk } = await importCoseKey(authData.credential.publicKey);
  return { id: authData.credential.id, alg, publicKeyJwk: jwk, signCount: authData.signCount };
}

// An ECDSA signature as WebAuthn sends it, a DER SEQUENCE of two INTEGERs, as the raw r‖s
// that WebCrypto verifies; null if it isn't one. Short-form lengths only (a P-256
// signature is at most 72 bytes), nothing after the sequence, and each integer at most 32
// bytes once leading zeros are dropped. The signature check itself rejects bad values.
export function derToRaw(der: Uint8Array): Uint8Array | null {
  if (der[0] !== 0x30 || der[1] === undefined || der[1] >= 0x80 || der[1] !== der.length - 2) {
    return null;
  }
  const raw = new Uint8Array(64);
  let offset = 2;
  for (const half of [0, 32]) {
    const length = der[offset + 1];
    if (der[offset] !== 0x02 || length === undefined || length < 1 || length >= 0x80) return null;
    const start = offset + 2;
    const end = start + length;
    if (end > der.length) return null;
    let integer = der.subarray(start, end);
    while (integer.length > 1 && integer[0] === 0) integer = integer.subarray(1);
    if (integer.length > 32) return null;
    raw.set(integer, half + 32 - integer.length);
    offset = end;
  }
  return offset === der.length ? raw : null;
}

export interface StoredPasskey {
  alg: Alg;
  publicKeyJwk: JsonWebKey;
}

async function verifySignature(
  passkey: StoredPasskey,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  if (passkey.alg === ES256) {
    const raw = derToRaw(signature);
    if (!raw) return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      passkey.publicKeyJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, data);
  }
  if (passkey.alg === RS256) {
    const key = await crypto.subtle.importKey(
      "jwk",
      passkey.publicKeyJwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, data);
  }
  throw new WebAuthnError("unsupported algorithm");
}

// Verifies a sign-in by `passkey`, whose challenge the caller has already found and used
// up. Returns the authenticator's sign count, for the caller to check (checkSignCount)
// against the stored one when it writes.
export async function verifyAuthentication(
  credential: AuthenticationJSON,
  clientData: ClientData,
  passkey: StoredPasskey,
  expected: { origin: string; rpId: string },
): Promise<{ signCount: number }> {
  if (clientData.type !== "webauthn.get") throw new WebAuthnError("unexpected type");
  if (clientData.origin !== expected.origin) throw new WebAuthnError("unexpected origin");
  if (clientData.crossOrigin) throw new WebAuthnError("cross-origin ceremony");
  if (credential.type !== "public-key") throw new WebAuthnError("unexpected credential type");

  const clientDataBytes = fromBase64url(credential.response.clientDataJSON);
  if (!clientDataBytes) throw new WebAuthnError("malformed client data");
  const rawAuthData = fromBase64url(credential.response.authenticatorData);
  if (!rawAuthData) throw new WebAuthnError("malformed authenticator data");
  let authData: AuthenticatorData;
  try {
    authData = parseAuthenticatorData(rawAuthData);
  } catch (error) {
    // CBOR appears here only as the extensions block.
    if (error instanceof CborError) throw new WebAuthnError("invalid CBOR");
    throw error;
  }

  if (!equalBytes(authData.rpIdHash, await sha256(expected.rpId))) {
    throw new WebAuthnError("unexpected rpIdHash");
  }
  if (!(authData.flags & FLAG_UP)) throw new WebAuthnError("user presence required");
  if (!(authData.flags & FLAG_UV)) throw new WebAuthnError("user verification required");

  // The signature covers authenticatorData followed by the hash of the client data.
  const clientDataHash = await sha256(clientDataBytes);
  const signed = new Uint8Array(rawAuthData.length + clientDataHash.length);
  signed.set(rawAuthData);
  signed.set(clientDataHash, rawAuthData.length);
  const signature = fromBase64url(credential.response.signature);
  if (!signature || !(await verifySignature(passkey, signature, signed))) {
    throw new WebAuthnError("invalid signature");
  }
  return { signCount: authData.signCount };
}

// Once a passkey has reported a counter above 0, a counter that doesn't move forward
// suggests a cloned authenticator. Synced passkeys report 0 every time, so 0 after 0 is
// accepted (SPEC.md §3.4).
export function checkSignCount(stored: number, received: number): void {
  if (stored > 0 && received <= stored) throw new WebAuthnError("sign count regression");
}
