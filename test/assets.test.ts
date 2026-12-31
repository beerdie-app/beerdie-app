import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

// Any embedded file will do; app.js is one the app always ships.
const ASSET = "https://beerdie.test/app.js";

it("serves embedded assets with ETag and 304", async () => {
  const response = await exports.default.fetch(ASSET);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-cache");
  const etag = response.headers.get("etag") ?? "";
  expect(etag).toMatch(/^"[A-Za-z0-9_-]{16,}"$/);
  expect(await response.text()).toMatch(/^\/\/ @ts-check\n/);

  for (const ifNoneMatch of [etag, `W/${etag}`, `"stale", ${etag}`, "*"]) {
    const notModified = await exports.default.fetch(ASSET, {
      headers: { "If-None-Match": ifNoneMatch },
    });
    expect(notModified.status, ifNoneMatch).toBe(304);
    expect(notModified.headers.get("etag"), ifNoneMatch).toBe(etag);
    expect(await notModified.text(), ifNoneMatch).toBe("");
  }

  const changed = await exports.default.fetch(ASSET, { headers: { "If-None-Match": '"stale"' } });
  expect(changed.status).toBe(200);
  expect(await changed.text()).toMatch(/^\/\/ @ts-check\n/);

  const head = await exports.default.fetch(ASSET, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("etag")).toBe(etag);
  expect(await head.text()).toBe("");
});

// SPEC.md §4 "Privacy": nothing is for search engines, and X-Robots-Tag on every response
// says so. A crawler sees that header only on a page it may fetch, so robots.txt allows
// every path. Served as a static asset, so a crawler's fetch never reaches the League.
it("robots.txt lets crawlers fetch every page, so they read its noindex", async () => {
  const response = await exports.default.fetch("https://beerdie.test/robots.txt");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("User-agent: *\nDisallow:\n");
});
