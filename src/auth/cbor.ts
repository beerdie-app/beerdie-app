// A minimal CBOR (RFC 8949) decoder for WebAuthn: attestation objects and COSE keys.
// It reads definite-length integers, byte strings, text strings, arrays and maps, and
// rejects everything else (tags, floats, simple values, indefinite lengths) rather than
// guessing. Hand-written so the runtime has no dependency besides hono (CLAUDE.md).

export type CborKey = number | string;
export type CborValue = number | string | Uint8Array | CborValue[] | Map<CborKey, CborValue>;

export class CborError extends Error {
  override name = "CborError";
}

// Far deeper than any COSE key or attestation object; bounds the recursion.
const MAX_DEPTH = 16;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Reader {
  readonly bytes: Uint8Array;
  offset: number;

  constructor(bytes: Uint8Array, offset: number) {
    this.bytes = bytes;
    this.offset = offset;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  take(length: number): Uint8Array {
    if (length > this.remaining) throw new CborError("truncated");
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  uint(size: number): number {
    const bytes = this.take(size);
    let value = 0;
    for (const byte of bytes) value = value * 256 + byte;
    // Past 2^53 the multiplication above has already lost precision.
    if (value > Number.MAX_SAFE_INTEGER) throw new CborError("integer too large");
    return value;
  }
}

// The argument of a data item head: a value, a length or a count.
function argument(reader: Reader, info: number): number {
  if (info < 24) return info;
  if (info === 24) return reader.uint(1);
  if (info === 25) return reader.uint(2);
  if (info === 26) return reader.uint(4);
  if (info === 27) return reader.uint(8);
  // 28-30 are reserved; 31 is an indefinite length.
  throw new CborError(`unsupported length encoding ${info}`);
}

function item(reader: Reader, depth: number): CborValue {
  const [initial] = reader.take(1);
  const major = (initial ?? 0) >> 5;
  const info = (initial ?? 0) & 0x1f;
  if (major > 5) throw new CborError(`unsupported major type ${major}`);
  const n = argument(reader, info);

  switch (major) {
    case 0:
      return n;
    case 1:
      // -1 - n must stay a safe integer too.
      if (n >= Number.MAX_SAFE_INTEGER) throw new CborError("integer too large");
      return -1 - n;
    case 2:
      return reader.take(n).slice();
    case 3:
      try {
        return utf8.decode(reader.take(n));
      } catch (error) {
        if (error instanceof CborError) throw error;
        throw new CborError("text is not UTF-8");
      }
    default: {
      if (depth >= MAX_DEPTH) throw new CborError("nested too deeply");
      // Each item takes at least one byte, so a count beyond what's left is a lie, and
      // checking first keeps a huge count from looping.
      const items = major === 4 ? n : n * 2;
      if (items > reader.remaining) throw new CborError("truncated");
      if (major === 4) {
        const array: CborValue[] = [];
        for (let index = 0; index < n; index++) array.push(item(reader, depth + 1));
        return array;
      }
      const map = new Map<CborKey, CborValue>();
      for (let index = 0; index < n; index++) {
        const key = item(reader, depth + 1);
        if (typeof key !== "number" && typeof key !== "string") {
          throw new CborError("map key is not an integer or text");
        }
        if (map.has(key)) throw new CborError("duplicate map key");
        map.set(key, item(reader, depth + 1));
      }
      return map;
    }
  }
}

// Decodes one data item starting at `offset`, and returns where it ended.
export function decodeCborPrefix(bytes: Uint8Array, offset = 0): { value: CborValue; end: number } {
  const reader = new Reader(bytes, offset);
  const value = item(reader, 0);
  return { value, end: reader.offset };
}

// Decodes exactly one data item: trailing bytes are an error.
export function decodeCbor(bytes: Uint8Array): CborValue {
  const { value, end } = decodeCborPrefix(bytes);
  if (end !== bytes.length) throw new CborError("trailing bytes");
  return value;
}
