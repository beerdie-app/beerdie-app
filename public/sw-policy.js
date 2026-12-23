// @ts-check
// The service worker's cache policy (SPEC.md §3.8): pure functions of a request or a
// response, so test/pwa.test.ts checks them without a browser. A classic script, as
// public/sw.js is: sw.js loads it with importScripts, and the test imports it for its
// side effect. A classic script can't export, so it leaves the policy on globalThis as
// swPolicy, and nothing else: classic scripts share one global scope, so its own names
// would clash with sw.js's.

(() => {
  // The shell the worker keeps for offline use. sw.js and sw-policy.js aren't in it: the
  // browser keeps a service worker's own scripts itself.
  const SHELL = Object.freeze([
    "/app.js",
    "/offline.html",
    "/manifest.webmanifest",
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/icons/apple-touch-icon.png",
  ]);

  // Never cached, nor anything under them: the pages that set up, join or sign in, the
  // export (personal data, sent as an attachment), and the health check.
  const NEVER = Object.freeze(["/setup", "/invite", "/signin", "/admin/export", "/health"]);

  /**
   * How the worker treats a request: "page" (a member page: network first, kept for
   * offline), "shell" (one of SHELL: network first, kept), or null (left to the browser).
   * @param {{ method: string, url: string, mode: string }} request
   * @param {string} origin the worker's own origin
   * @returns {"page" | "shell" | null}
   */
  function cachePolicy({ method, url, mode }, origin) {
    if (method !== "GET") return null;
    const target = new URL(url);
    if (target.origin !== origin) return null;
    const path = target.pathname;
    // Hono routes the decoded path, so /%73ignin is /signin to it. No route needs an
    // escape, so a path with one is left alone rather than decoded here.
    if (path.includes("%")) return null;
    if (NEVER.some((never) => path === never || path.startsWith(`${never}/`))) return null;
    if (SHELL.includes(path)) return "shell";
    return mode === "navigate" ? "page" : null;
  }

  /**
   * Whether a response is worth keeping: a whole same-origin 200 that doesn't forbid it
   * (no-store), and for a page, an HTML member page. The server decides which pages are
   * members': the access guard marks every one `Cache-Control: private`, and public pages
   * aren't marked. A redirect (a lapsed session's 303 to /signin), an error page or a 304
   * is not kept.
   * @param {"page" | "shell"} kind
   * @param {{ status: number, type: string, contentType: string | null,
   *   cacheControl: string | null }} response
   */
  function cacheableResponse(kind, { status, type, contentType, cacheControl }) {
    if (status !== 200 || type !== "basic") return false;
    const directives = (cacheControl ?? "").split(",").map((d) => d.trim().toLowerCase());
    if (directives.includes("no-store")) return false;
    if (kind === "shell") return true;
    return directives.includes("private") && (contentType ?? "").startsWith("text/html");
  }

  Object.assign(globalThis, { swPolicy: { SHELL, cachePolicy, cacheableResponse } });
})();
