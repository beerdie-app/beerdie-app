import { expect, it } from "vitest";
import { CborError, decodeCbor, decodeCborPrefix } from "../src/auth/cbor";

function hex(text: string): Uint8Array {
  return Uint8Array.from(text.replaceAll(" ", "").match(/../g) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  );
}

function rejects(input: string, message: RegExp): void {
  expect(() => decodeCbor(hex(input)), input).toThrow(CborError);
  expect(() => decodeCbor(hex(input)), input).toThrow(message);
}

it("decodes the RFC 8949 Appendix A examples it supports", () => {
  const examples: [string, unknown][] = [
    ["00", 0],
    ["01", 1],
    ["17", 23],
    ["1818", 24],
    ["1903e8", 1000],
    ["1a000f4240", 1000000],
    ["1b000000e8d4a51000", 1000000000000],
    ["1b001fffffffffffff", Number.MAX_SAFE_INTEGER],
    ["20", -1],
    ["3863", -100],
    ["3903e7", -1000],
    ["40", new Uint8Array()],
    ["4401020304", hex("01020304")],
    ["60", ""],
    ["6161", "a"],
    ["6449455446", "IETF"],
    ["62225c", '"\\'],
    ["62c3bc", "ü"],
    ["63e6b0b4", "水"],
    ["80", []],
    ["83010203", [1, 2, 3]],
    ["8301820203820405", [1, [2, 3], [4, 5]]],
    ["a0", new Map()],
    [
      "a201020304",
      new Map([
        [1, 2],
        [3, 4],
      ]),
    ],
    [
      "a26161016162820203",
      new Map<string, unknown>([
        ["a", 1],
        ["b", [2, 3]],
      ]),
    ],
    ["826161a161626163", ["a", new Map([["b", "c"]])]],
  ];
  for (const [input, expected] of examples) {
    expect(decodeCbor(hex(input)), input).toEqual(expected);
  }
});

it("decodes a prefix and reports where it ended", () => {
  expect(decodeCborPrefix(hex("ff 8201 02 ee"), 1)).toEqual({ value: [1, 2], end: 4 });
});

it("rejects truncated input", () => {
  for (const input of [
    "",
    "18",
    "1903",
    "1a000f42",
    "4401 02",
    "6449 45",
    "8201",
    "a101",
    "a2010203",
  ]) {
    rejects(input, /truncated/);
  }
});

it("rejects tags, floats and simple values", () => {
  for (const input of [
    "c000",
    "d818 40",
    "f4",
    "f5",
    "f6",
    "f7",
    "f93c00",
    "fa47c35000",
    "fb3ff199999999999a",
  ]) {
    rejects(input, /unsupported major type/);
  }
});

it("rejects indefinite lengths and reserved additional information", () => {
  for (const input of ["5f4101ff", "7f6161ff", "9fff", "bfff", "1c", "1d", "1e", "3f"]) {
    rejects(input, /unsupported length/);
  }
});

it("rejects trailing bytes", () => {
  rejects("0000", /trailing/);
  rejects("8101 01", /trailing/);
});

it("rejects nesting deeper than 16", () => {
  expect(decodeCbor(hex(`${"81".repeat(16)}00`))).toBeDefined();
  rejects(`${"81".repeat(17)}00`, /nested too deeply/);
  rejects(`${"a101".repeat(17)}00`, /nested too deeply/);
});

it("rejects integers beyond the safe range", () => {
  rejects("1b0020000000000000", /too large/);
  rejects("3b001fffffffffffff", /too large/);
  rejects("1bffffffffffffffff", /too large/);
});

it("rejects lengths larger than the remaining input", () => {
  for (const input of ["5b00000000ffffffff", "9a00ffffff", "ba00ffffff", "7a7fffffff"]) {
    rejects(input, /truncated/);
  }
});

it("rejects duplicate map keys", () => {
  rejects("a2 01 02 01 03", /duplicate map key/);
  rejects("a2 6161 01 6161 02", /duplicate map key/);
});

it("rejects map keys that are not integers or text", () => {
  rejects("a1 40 00", /map key/);
  rejects("a1 80 00", /map key/);
  rejects("a1 a0 00", /map key/);
});

it("rejects text that is not UTF-8", () => {
  rejects("61ff", /UTF-8/);
  rejects("62c328", /UTF-8/);
});
