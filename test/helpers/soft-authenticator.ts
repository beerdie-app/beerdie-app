// A software WebAuthn authenticator on WebCrypto: it makes "none" attestations and
// assertions the way a platform authenticator would. The tests use it, and so does
// scripts/e2e.mjs, which imports this file directly (Node strips the types). Keep it to
// erasable TypeScript and import nothing.
//
// Written independently of src/auth: it encodes what the server decodes, so a bug on one
// side is not mirrored on the other.

export type CoseAlg = -7 | -257 | -8;

export type CborInput =
  | number
  | string
  | Uint8Array
  | CborInput[]
  | Map<number | string, CborInput>;

// The JSON form of PublicKeyCredentialCreationOptions, as the server sends it.
export interface CreationOptionsJSON {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: string; alg: number }[];
  timeout?: number;
  attestation?: string;
  authenticatorSelection?: {
    residentKey?: string;
    requireResidentKey?: boolean;
    userVerification?: string;
  };
}

// The JSON form of a registration PublicKeyCredential, as public/app.js posts it.
export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string };
}

export interface RegisterOptions {
  // The page's origin, written into clientDataJSON.
  origin: string;
  // Each option below breaks one thing a relying party must check.
  type?: string;
  challenge?: string;
  crossOrigin?: boolean;
  // Hashed into authenticatorData instead of options.rp.id.
  rpId?: string;
  // Rewrites the flags byte; UP (0x01), UV (0x04) and AT (0x40) are set by default.
  flags?: (flags: number) => number;
  fmt?: string;
  attStmt?: Map<string, CborInput>;
  // 16 bytes by default; the spec allows up to 1023.
  credentialIdLength?: number;
  coseKey?: (key: Map<number, CborInput>) => Map<number, CborInput>;
  // Rewrites the finished authenticatorData.
  authData?: (authData: Uint8Array) => Uint8Array;
}

export interface StoredCredential {
  id: Uint8Array;
  alg: CoseAlg;
  rpId: string;
  userHandle: Uint8Array;
  privateKey: CryptoKey;
  signCount: number;
}

// The JSON form of PublicKeyCredentialRequestOptions, as the server sends it.
export interface RequestOptionsJSON {
  challenge: string;
  rpId: string;
  timeout?: number;
  userVerification?: string;
  allowCredentials?: { type: string; id: string }[];
}

// The JSON form of an authentication PublicKeyCredential, as public/app.js posts it.
export interface AuthenticationResponseJSON {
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

export interface AuthenticateOptions {
  // The page's origin, written into clientDataJSON.
  origin: string;
  // The passkey to use; by default the newest one registered for options.rpId.
  credential?: StoredCredential;
  // Each option below breaks one thing a relying party must check.
  type?: string;
  challenge?: string;
  crossOrigin?: boolean;
  // Hashed into authenticatorData instead of options.rpId.
  rpId?: string;
  // Rewrites the flags byte; UP (0x01) and UV (0x04) are set by default.
  flags?: (flags: number) => number;
  // The counter to report instead of the credential's own (0, as synced passkeys report).
  signCount?: number;
  // Rewrites authenticatorData before it is signed.
  authData?: (authData: Uint8Array) => Uint8Array;
  // Sends an ES256 signature as WebCrypto's raw r‖s instead of DER.
  rawEcdsa?: boolean;
  // Rewrites the finished signature.
  signature?: (signature: Uint8Array) => Uint8Array;
  userHandle?: Uint8Array;
}

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_AT = 0x40;
export const FLAG_ED = 0x80;

export function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "===".slice((base64.length + 3) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export async function sha256(bytes: Uint8Array | string): Promise<Uint8Array> {
  const input = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

function head(major: number, length: number): number[] {
  const type = major << 5;
  if (length < 24) return [type | length];
  if (length < 0x100) return [type | 24, length];
  if (length < 0x10000) return [type | 25, length >> 8, length & 0xff];
  if (length < 0x100000000) {
    return [type | 26, length >>> 24, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff];
  }
  throw new Error(`CBOR length ${length} is too large for this encoder`);
}

function encodeInto(out: number[], value: CborInput): void {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error("this encoder writes integers only");
    out.push(...(value >= 0 ? head(0, value) : head(1, -1 - value)));
  } else if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    out.push(...head(3, bytes.length));
    for (const byte of bytes) out.push(byte);
  } else if (value instanceof Uint8Array) {
    out.push(...head(2, value.length));
    for (const byte of value) out.push(byte);
  } else if (Array.isArray(value)) {
    out.push(...head(4, value.length));
    for (const item of value) encodeInto(out, item);
  } else {
    out.push(...head(5, value.size));
    for (const [key, item] of value) {
      encodeInto(out, key);
      encodeInto(out, item);
    }
  }
}

// Definite-length CBOR (RFC 8949) for integers, strings, arrays and maps.
export function encodeCbor(value: CborInput): Uint8Array {
  const out: number[] = [];
  encodeInto(out, value);
  return Uint8Array.from(out);
}

// A DER INTEGER: big-endian, no leading zero bytes, and a 0x00 in front when the high bit
// is set so it doesn't read as negative.
function derInteger(bytes: Uint8Array): number[] {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const body = [...bytes.subarray(start)];
  if ((body[0] ?? 0) & 0x80) body.unshift(0);
  return [0x02, body.length, ...body];
}

// WebCrypto signs ECDSA as raw r‖s; WebAuthn sends a DER SEQUENCE of the two INTEGERs.
export function ecdsaToDer(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2;
  const body = [...derInteger(raw.subarray(0, half)), ...derInteger(raw.subarray(half))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

async function sign(
  alg: CoseAlg,
  privateKey: CryptoKey,
  data: Uint8Array,
  rawEcdsa = false,
): Promise<Uint8Array> {
  if (alg === -7) {
    const signed = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data);
    const raw = new Uint8Array(signed as ArrayBuffer);
    return rawEcdsa ? raw : ecdsaToDer(raw);
  }
  const algorithm = alg === -257 ? "RSASSA-PKCS1-v1_5" : "Ed25519";
  return new Uint8Array((await crypto.subtle.sign(algorithm, privateKey, data)) as ArrayBuffer);
}

interface KeyPair {
  coseKey: Map<number, CborInput>;
  privateKey: CryptoKey;
}

async function makeKey(alg: CoseAlg, modulusLength: number): Promise<KeyPair> {
  if (alg === -7) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    const coseKey = new Map<number, CborInput>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, fromBase64url(jwk.x ?? "")],
      [-3, fromBase64url(jwk.y ?? "")],
    ]);
    return { coseKey, privateKey: pair.privateKey };
  }
  if (alg === -257) {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    const coseKey = new Map<number, CborInput>([
      [1, 3], // kty: RSA
      [3, -257], // alg: RS256
      [-1, fromBase64url(jwk.n ?? "")],
      [-2, fromBase64url(jwk.e ?? "")],
    ]);
    return { coseKey, privateKey: pair.privateKey };
  }
  // EdDSA: a real key, so the server can only refuse it for its algorithm.
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const coseKey = new Map<number, CborInput>([
    [1, 1], // kty: OKP
    [3, -8], // alg: EdDSA
    [-1, 6], // crv: Ed25519
    [-2, raw],
  ]);
  return { coseKey, privateKey: pair.privateKey };
}

export class SoftAuthenticator {
  readonly alg: CoseAlg;
  readonly modulusLength: number;
  readonly credentials: StoredCredential[] = [];

  constructor(alg: CoseAlg = -7, { modulusLength = 2048 }: { modulusLength?: number } = {}) {
    this.alg = alg;
    this.modulusLength = modulusLength;
  }

  // navigator.credentials.create() with attestation "none", already in JSON form.
  async register(
    options: CreationOptionsJSON,
    tamper: RegisterOptions,
  ): Promise<RegistrationResponseJSON> {
    const { coseKey, privateKey } = await makeKey(this.alg, this.modulusLength);
    const credentialId = crypto.getRandomValues(new Uint8Array(tamper.credentialIdLength ?? 16));
    const rpId = tamper.rpId ?? options.rp.id;
    const flags = (tamper.flags ?? ((value) => value))(FLAG_UP | FLAG_UV | FLAG_AT);
    const builtAuthData = concat(
      await sha256(rpId),
      [flags],
      [0, 0, 0, 0], // sign count: 0, as synced passkeys report
      new Uint8Array(16), // AAGUID: all zeros under "none"
      [credentialId.length >> 8, credentialId.length & 0xff],
      credentialId,
      encodeCbor((tamper.coseKey ?? ((key) => key))(coseKey)),
    );
    const authData = (tamper.authData ?? ((value) => value))(builtAuthData);
    const attestationObject = encodeCbor(
      new Map<string, CborInput>([
        ["fmt", tamper.fmt ?? "none"],
        ["attStmt", tamper.attStmt ?? new Map()],
        ["authData", authData],
      ]),
    );
    const clientData = {
      type: tamper.type ?? "webauthn.create",
      challenge: tamper.challenge ?? options.challenge,
      origin: tamper.origin,
      crossOrigin: tamper.crossOrigin ?? false,
    };
    this.credentials.push({
      id: credentialId,
      alg: this.alg,
      rpId,
      userHandle: fromBase64url(options.user.id),
      privateKey,
      signCount: 0,
    });
    const id = toBase64url(credentialId);
    return {
      id,
      rawId: id,
      type: "public-key",
      response: {
        clientDataJSON: toBase64url(new TextEncoder().encode(JSON.stringify(clientData))),
        attestationObject: toBase64url(attestationObject),
      },
    };
  }

  // navigator.credentials.get() for a discoverable credential, already in JSON form.
  async authenticate(
    options: RequestOptionsJSON,
    tamper: AuthenticateOptions,
  ): Promise<AuthenticationResponseJSON> {
    const credential =
      tamper.credential ?? this.credentials.findLast((stored) => stored.rpId === options.rpId);
    if (!credential) throw new Error(`no credential for ${options.rpId}`);
    const flags = (tamper.flags ?? ((value) => value))(FLAG_UP | FLAG_UV);
    const count = tamper.signCount ?? credential.signCount;
    const builtAuthData = concat(
      await sha256(tamper.rpId ?? options.rpId),
      [flags],
      [count >>> 24, (count >>> 16) & 0xff, (count >>> 8) & 0xff, count & 0xff],
    );
    const authData = (tamper.authData ?? ((value) => value))(builtAuthData);
    const clientDataJSON = new TextEncoder().encode(
      JSON.stringify({
        type: tamper.type ?? "webauthn.get",
        challenge: tamper.challenge ?? options.challenge,
        origin: tamper.origin,
        crossOrigin: tamper.crossOrigin ?? false,
      }),
    );
    // The signature covers authenticatorData followed by the hash of the client data.
    const signed = concat(authData, await sha256(clientDataJSON));
    const signature = (tamper.signature ?? ((value) => value))(
      await sign(credential.alg, credential.privateKey, signed, tamper.rawEcdsa),
    );
    const id = toBase64url(credential.id);
    return {
      id,
      rawId: id,
      type: "public-key",
      response: {
        clientDataJSON: toBase64url(clientDataJSON),
        authenticatorData: toBase64url(authData),
        signature: toBase64url(signature),
        userHandle: toBase64url(tamper.userHandle ?? credential.userHandle),
      },
    };
  }
}
