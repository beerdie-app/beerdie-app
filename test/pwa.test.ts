// SPEC.md §3.8 "Service worker" and §5 "PWA": the files that make the app installable and
// readable offline, the service worker's cache policy, and the markup public/app.js
// shows and hides. What only a browser does (the worker itself, going offline, the
// badge) is in test/browser/smoke.spec.ts.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import "../public/sw-policy.js";
import { SECURITY_HEADERS, securityHeaders } from "./helpers/headers";
import { adminLeague, freshLeague, randomToken, rotateSetupToken, T0 } from "./helpers/league";

// public/sw-policy.js is a classic script (sw.js loads it with importScripts), so it
// can't export: it leaves its functions on globalThis.
interface SwPolicy {
  SHELL: readonly string[];
  cachePolicy(
    request: { method: string; url: string; mode: string },
    origin: string,
  ): "page" | "shell" | null;
  cacheableResponse(
    kind: "page" | "shell",
    response: {
      status: number;
      type: string;
      contentType: string | null;
      cacheControl: string | null;
    },
  ): boolean;
}
const { SHELL, cachePolicy, cacheableResponse } = (globalThis as unknown as { swPolicy: SwPolicy })
  .swPolicy;

const SITE = "https://beerdie.test";

function asset(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(`${SITE}${path}`, init);
}

function navigation(path: string, method = "GET") {
  return { method, url: `${SITE}${path}`, mode: "navigate" };
}

// A PNG's width and height, from its IHDR chunk (always first, at byte 16).
function pngSize(bytes: Uint8Array): string {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  expect([...bytes.subarray(0, 8)]).toEqual(signature);
  expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe("IHDR");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return `${view.getUint32(16)}x${view.getUint32(20)}`;
}

it("sw.js is served no-cache", async () => {
  const response = await asset("/sw.js");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  // Revalidated on every update check, so a new deploy's worker is picked up at once.
  expect(response.headers.get("cache-control")).toBe("no-cache");
  expect(securityHeaders(response)).toEqual(SECURITY_HEADERS);
  // At the site's root, so its default scope is the whole site; it needs no
  // Service-Worker-Allowed header to widen it.
  expect(response.headers.get("service-worker-allowed")).toBeNull();
  const source = await response.text();
  expect(source).toMatch(/^\/\/ @ts-check\n/);
  expect(source).toContain('importScripts("/sw-policy.js")');

  const policy = await asset("/sw-policy.js");
  expect(policy.status).toBe(200);
  expect(policy.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(policy.headers.get("cache-control")).toBe("no-cache");
});

describe("the service worker's cache policy", () => {
  it("cache policy rejects setup, invite, signin, export and non-GET", () => {
    for (const path of [
      "/setup",
      "/setup/options",
      "/invite",
      "/signin",
      "/signin/verify",
      "/admin/export",
      "/admin/export/2026-12-23",
      "/health",
    ]) {
      expect(cachePolicy(navigation(path), SITE), path).toBeNull();
      expect(cachePolicy(navigation(`${path}?x=1`), SITE), `${path}?x=1`).toBeNull();
    }
    for (const method of ["POST", "HEAD", "PUT", "DELETE"]) {
      expect(cachePolicy(navigation("/", method), SITE), method).toBeNull();
      expect(cachePolicy(navigation("/app.js", method), SITE), method).toBeNull();
    }
    // Another site's pages and files, even at the same paths.
    expect(cachePolicy(navigation("/"), "https://other.test")).toBeNull();
    expect(cachePolicy(navigation("/app.js"), "https://other.test")).toBeNull();
    // Hono routes the decoded path, so these reach the refused pages; no route needs an
    // escaped path (S13's security review).
    for (const path of ["/%73ignin", "/%73etup", "/%69nvite", "/admin/%65xport", "/games/%31"]) {
      expect(cachePolicy(navigation(path), SITE), path).toBeNull();
    }
  });

  it("cache policy accepts member navigations", () => {
    for (const path of [
      "/",
      "/standings",
      "/standings?season=all",
      "/players",
      "/players/3?season=2",
      "/games/new",
      "/games/12",
      "/games/12/edit",
      "/admin",
      "/admin/audit",
      "/admin/players/3/remove",
      // A path that only starts like a refused one.
      "/signing",
    ]) {
      expect(cachePolicy(navigation(path), SITE), path).toBe("page");
    }
    // A script's fetch of a page isn't a navigation.
    expect(cachePolicy({ method: "GET", url: `${SITE}/standings`, mode: "cors" }, SITE)).toBeNull();
    for (const path of SHELL) {
      expect(cachePolicy({ method: "GET", url: `${SITE}${path}`, mode: "no-cors" }, SITE)).toBe(
        "shell",
      );
    }
  });

  it("cache policy keeps only member pages, as the server marks them", () => {
    // The access guard marks every member page private (src/http/routes.ts, tested by
    // walking the route table in test/routes.test.ts); public pages aren't.
    const page = {
      status: 200,
      type: "basic",
      contentType: "text/html; charset=UTF-8",
      cacheControl: "private",
    };
    expect(cacheableResponse("page", page)).toBe(true);
    // Public: whatever its path, it isn't a member page.
    expect(cacheableResponse("page", { ...page, cacheControl: null })).toBe(false);
    expect(cacheableResponse("page", { ...page, cacheControl: "public, max-age=60" })).toBe(false);
    // Only a field is private, not the page.
    expect(cacheableResponse("page", { ...page, cacheControl: 'private="set-cookie"' })).toBe(
      false,
    );
    // A page that carries a credential (the invite link page) says nothing may keep it.
    expect(cacheableResponse("page", { ...page, cacheControl: "private, no-store" })).toBe(false);
    expect(cacheableResponse("page", { ...page, cacheControl: "No-Store,Private" })).toBe(false);
    // The 303 to /signin a lapsed session gets, as a navigation's fetch sees it.
    expect(cacheableResponse("page", { ...page, status: 0, type: "opaqueredirect" })).toBe(false);
    expect(cacheableResponse("page", { ...page, status: 404 })).toBe(false);
    expect(cacheableResponse("page", { ...page, status: 503 })).toBe(false);
    expect(cacheableResponse("page", { ...page, contentType: "application/json" })).toBe(false);
    expect(cacheableResponse("page", { ...page, contentType: null })).toBe(false);

    const icon = { status: 200, type: "basic", contentType: "image/png", cacheControl: "no-cache" };
    expect(cacheableResponse("shell", icon)).toBe(true);
    expect(cacheableResponse("shell", { ...icon, cacheControl: "no-store" })).toBe(false);
    expect(cacheableResponse("shell", { ...icon, status: 304 })).toBe(false);
    expect(cacheableResponse("shell", { ...icon, type: "opaque", status: 0 })).toBe(false);
  });

  it("public pages aren't marked private, so the worker never keeps them", async () => {
    const fresh = await freshLeague({ SETUP_TOKEN: randomToken() });
    const setup = await fresh.fetch("/setup");
    expect(setup.status).toBe(200);
    expect(setup.headers.get("cache-control")).toBeNull();
    const { league, admin } = await adminLeague();
    for (const path of ["/signin", "/invite"]) {
      const response = await league.fetch(path, { headers: { Cookie: admin.cookie } });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("cache-control"), path).toBeNull();
    }
    const home = await league.fetch("/", { headers: { Cookie: admin.cookie } });
    expect(home.headers.get("cache-control")).toBe("private");
  });
});

it("the shell the service worker precaches is all served", async () => {
  expect(SHELL).toEqual(
    expect.arrayContaining(["/app.js", "/offline.html", "/manifest.webmanifest"]),
  );
  for (const path of SHELL) {
    expect((await asset(path)).status, path).toBe(200);
  }
  const offline = await (await asset("/offline.html")).text();
  expect(offline).toContain("<h1>You're offline</h1>");
  // A static page: the CSP allows no inline script, and it needs none.
  expect(offline).not.toMatch(/<script|\son[a-z]+=/i);
});

it("manifest has the required fields", async () => {
  const response = await asset("/manifest.webmanifest");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/manifest+json");
  const manifest = await response.json<Record<string, unknown>>();
  expect(manifest).toMatchObject({
    id: "/",
    name: "beerdie",
    short_name: "beerdie",
    start_url: "/",
    scope: "/",
    display: "standalone",
  });
  expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/);
  expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/);

  const icons = manifest.icons as { src: string; sizes: string; type: string; purpose: string }[];
  expect(icons.map(({ sizes, purpose }) => `${sizes} ${purpose}`)).toEqual([
    "192x192 any",
    "512x512 any",
    "512x512 maskable",
  ]);
  for (const { src, sizes, type } of icons) {
    expect(type, src).toBe("image/png");
    const icon = await asset(src);
    expect(icon.status, src).toBe(200);
    expect(icon.headers.get("content-type"), src).toBe("image/png");
    expect(pngSize(new Uint8Array(await icon.arrayBuffer())), src).toBe(sizes);
    expect(SHELL, src).toContain(src);
  }
  const touch = await asset("/icons/apple-touch-icon.png");
  expect(pngSize(new Uint8Array(await touch.arrayBuffer()))).toBe("180x180");

  // Every page links it, public ones included: a browser offers to install from any.
  const { league, admin } = await adminLeague();
  for (const [path, cookie] of [
    ["/signin", undefined],
    ["/", admin.cookie],
  ] as const) {
    const html = await (
      await league.fetch(path, { headers: cookie ? { Cookie: cookie } : {} })
    ).text();
    expect(html, path).toContain('<link rel="manifest" href="/manifest.webmanifest"/>');
    expect(html, path).toContain('<link rel="icon" href="/icons/icon-192.png" type="image/png"/>');
    expect(html, path).toContain(
      '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png"/>',
    );
    expect(html, path).toContain(`<meta name="theme-color" content="${manifest.theme_color}"/>`);
  }
});

it("member pages carry the offline banner with the time they were rendered", async () => {
  const { league, admin } = await adminLeague();
  league.clock.now = T0 + 90_061_000;
  const banner =
    '<p id="offline" role="status" hidden="">Offline — showing data as of ' +
    '<time datetime="2026-12-18T21:01:01.000Z">2026-12-18 21:01 UTC</time></p>';
  for (const path of ["/", "/standings", "/players", "/games/new", "/admin", "/admin/audit"]) {
    const html = await (await league.fetch(path, { headers: { Cookie: admin.cookie } })).text();
    expect(html, path).toContain(banner);
  }
  // Public pages are never cached, so they have no copy to date.
  const signin = await (await league.fetch("/signin")).text();
  expect(signin).not.toContain('id="offline"');
});

describe("passkeys need HTTPS", () => {
  // Shown by public/app.js when the page isn't a secure context, which only a browser
  // knows; the browser test overrides isSecureContext to see it shown. Hono JSX escapes
  // the apostrophe.
  const NOTICE =
    '<section data-needs-https="" hidden=""><h2>Passkeys need HTTPS</h2><p>This browser only ' +
    "creates and uses passkeys on a page served over HTTPS (or from localhost), so you " +
    "can&#39;t set up, join or sign in from this address. Ask whoever runs this league to put " +
    'it behind HTTPS: see <a href="https://github.com/beerdie-app/beerdie-app/blob/main/docs/self-hosting.md#https">' +
    "the HTTPS recipes</a>.</p></section>";

  it("auth pages carry the passkeys-need-HTTPS notice, hidden", async () => {
    const token = randomToken();
    const fresh = await freshLeague({ SETUP_TOKEN: token });
    const setup = await (await fresh.fetch("/setup")).text();
    expect(setup).toContain("<h1>Set up your league</h1>");
    expect(setup).toContain(NOTICE);

    const { league, admin } = await adminLeague();
    for (const path of ["/signin", "/invite"]) {
      expect(await (await league.fetch(path)).text(), path).toContain(NOTICE);
    }
    await rotateSetupToken(league, randomToken());
    const recovery = await (await league.fetch("/setup")).text();
    expect(recovery).toContain("<h1>Recover admin access</h1>");
    expect(recovery).toContain(NOTICE);

    // Member pages have no passkey ceremony, so no notice.
    const home = await (await league.fetch("/", { headers: { Cookie: admin.cookie } })).text();
    expect(home).not.toContain("data-needs-https");
  });
});
