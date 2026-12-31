import { expect, it } from "vitest";
import capnp from "../docker/config.capnp?raw";
import { readConfig } from "../src/config";
import wrangler from "../wrangler.jsonc?raw";

function onlyDate(text: string, pattern: RegExp): string | undefined {
  const matches = [...text.matchAll(pattern)];
  expect(matches).toHaveLength(1);
  return matches[0]?.[1];
}

it("docker config and wrangler config share a compatibility date", () => {
  const docker = onlyDate(capnp, /compatibilityDate\s*=\s*"(\d{4}-\d{2}-\d{2})"/g);
  const cloudflare = onlyDate(wrangler, /"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/g);

  expect(docker).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(docker).toBe(cloudflare);
});

// SPEC.md §3.10: both set, so deploys don't warn that they're unset. workers.dev stays on
// (host pinning redirects it), and Preview URLs stay off.
it("wrangler.jsonc keeps workers.dev on and turns preview URLs off", () => {
  const json = wrangler
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const config = JSON.parse(json);
  expect(config.workers_dev).toBe(true);
  expect(config.preview_urls).toBe(false);
});

// workerd gives null for a missing variable, and docker-compose.yml passes "" for an
// unset one (SPEC.md §3.4).
it("reads a null or empty setting as unset", () => {
  for (const value of [null, undefined, ""]) {
    expect(
      readConfig({ RUNTIME: "cloudflare", SETUP_TOKEN: value, PUBLIC_ORIGIN: value }),
      String(value),
    ).toEqual({ runtime: "cloudflare", setupToken: null, publicOrigin: null, error: null });
  }
  expect(
    readConfig({ RUNTIME: "cloudflare", SETUP_TOKEN: "x".repeat(24), PUBLIC_ORIGIN: null }),
  ).toEqual({ runtime: "cloudflare", setupToken: "x".repeat(24), publicOrigin: null, error: null });
});

// A secret stored with `echo "$TOKEN" | wrangler secret put`, or read from a CRLF .env,
// carries a trailing newline or CR. It is still the same token (SPEC.md §3.4).
it("reads SETUP_TOKEN without the whitespace around it", () => {
  const token = "x".repeat(24);
  for (const value of [`${token}\n`, `${token}\r\n`, `\t${token} `]) {
    expect(
      readConfig({ RUNTIME: "cloudflare", SETUP_TOKEN: value, PUBLIC_ORIGIN: null }).setupToken,
      JSON.stringify(value),
    ).toBe(token);
  }
  expect(
    readConfig({ RUNTIME: "cloudflare", SETUP_TOKEN: " \n", PUBLIC_ORIGIN: null }).setupToken,
  ).toBeNull();
});

it("docker mode requires PUBLIC_ORIGIN", () => {
  for (const value of [null, undefined, ""]) {
    expect(
      readConfig({ RUNTIME: "docker", SETUP_TOKEN: null, PUBLIC_ORIGIN: value }),
      String(value),
    ).toEqual({
      runtime: "docker",
      setupToken: null,
      publicOrigin: null,
      error: "PUBLIC_ORIGIN is not set",
    });
  }
});

it("PUBLIC_ORIGIN is normalized to a bare origin", () => {
  for (const [value, origin] of [
    ["https://league.example", "https://league.example"],
    ["https://league.example/", "https://league.example"],
    ["https://League.Example:443/", "https://league.example"],
    ["http://localhost:8080", "http://localhost:8080"],
  ]) {
    expect(
      readConfig({ RUNTIME: "docker", SETUP_TOKEN: null, PUBLIC_ORIGIN: value }),
      value,
    ).toEqual({
      runtime: "docker",
      setupToken: null,
      publicOrigin: origin,
      error: null,
    });
  }
});

it("a PUBLIC_ORIGIN that is not a bare http(s) origin is a configuration error", () => {
  for (const runtime of ["docker", "cloudflare"]) {
    for (const value of [
      "league.example",
      "ftp://league.example",
      "https://league.example/league",
      "https://user:pass@league.example",
      "https://league.example/?x=1",
      "https://league.example/#top",
    ]) {
      expect(
        readConfig({ RUNTIME: runtime, SETUP_TOKEN: null, PUBLIC_ORIGIN: value }),
        value,
      ).toEqual({
        runtime,
        setupToken: null,
        publicOrigin: null,
        error: "PUBLIC_ORIGIN must be an origin such as https://league.example",
      });
    }
  }
});
