// derToRaw turns an ES256 signature from DER (a SEQUENCE of two INTEGERs, as WebAuthn
// sends it) into the raw r‖s that WebCrypto verifies. Every malformed shape is null, which
// sign-in reports as "invalid signature".
import { expect, it } from "vitest";
import { derToRaw } from "../src/auth/webauthn";
import { ecdsaToDer } from "./helpers/soft-authenticator";

function bytes(length: number, fill: number): number[] {
  return Array.from({ length }, () => fill);
}

// SEQUENCE { INTEGER r, INTEGER s }, with the lengths written out.
function der(r: number[], s: number[]): Uint8Array {
  const body = [0x02, r.length, ...r, 0x02, s.length, ...s];
  return Uint8Array.from([0x30, body.length, ...body]);
}

it("converts DER integers of every length to 32-byte halves", () => {
  // High bit set: DER puts a 0x00 in front, so 33 bytes.
  const high = Uint8Array.from([...bytes(32, 0x80), ...bytes(32, 0xff)]);
  expect(derToRaw(ecdsaToDer(high))).toEqual(high);
  // Leading zero bytes: DER drops them, so shorter than 32 bytes.
  const short = Uint8Array.from([0, 0, ...bytes(30, 0x11), 0, ...bytes(31, 0x22)]);
  expect(ecdsaToDer(short).length).toBe(2 + 2 + 30 + 2 + 31);
  expect(derToRaw(ecdsaToDer(short))).toEqual(short);
  // Non-minimal padding is tolerated: the signature check judges the value.
  expect(derToRaw(der([0, 0, ...bytes(32, 0x11)], bytes(32, 0x22)))).toEqual(
    Uint8Array.from([...bytes(32, 0x11), ...bytes(32, 0x22)]),
  );
});

it("rejects malformed DER signatures", () => {
  const r = bytes(32, 0x11);
  const s = bytes(32, 0x22);
  // Builds SEQUENCE { body } with its length byte written out.
  const sequence = (body: number[], length = body.length) =>
    Uint8Array.from([0x30, length, ...body]);
  const integers = [0x02, r.length, ...r, 0x02, s.length, ...s];
  expect(derToRaw(sequence(integers))).not.toBeNull();

  const cases: Record<string, Uint8Array> = {
    empty: new Uint8Array(),
    "not a SEQUENCE": Uint8Array.from([0x31, integers.length, ...integers]),
    "long-form length": Uint8Array.from([0x30, 0x81, integers.length, ...integers]),
    "length longer than the bytes": sequence(integers, integers.length + 1),
    "length shorter than the bytes": sequence(integers, integers.length - 1),
    "bytes after the SEQUENCE": Uint8Array.from([...sequence(integers), 0x00]),
    "bytes after the integers": sequence([...integers, 0x00]),
    "wrong INTEGER tag": sequence([0x04, r.length, ...r, 0x02, s.length, ...s]),
    "zero-length integer": sequence([0x02, 0, 0x02, s.length, ...s]),
    "long-form integer length": sequence([0x02, 0x81, r.length, ...r, 0x02, s.length, ...s]),
    "integer over 32 bytes": sequence([0x02, 33, 0x01, ...r, 0x02, s.length, ...s]),
    "integer running past the end": sequence([0x02, r.length, ...r, 0x02, s.length + 1, ...s]),
    "one integer only": sequence([0x02, r.length, ...r]),
    "three integers": sequence([...integers, 0x02, 1, 0x01]),
  };
  for (const [label, signature] of Object.entries(cases)) {
    expect(derToRaw(signature), label).toBeNull();
  }
});
