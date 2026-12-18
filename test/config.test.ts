import { expect, it } from "vitest";
import capnp from "../docker/config.capnp?raw";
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
