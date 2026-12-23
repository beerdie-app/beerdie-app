// @ts-check
/// <reference lib="webworker" />
// The service worker (SPEC.md §3.8). Member pages and the shell are fetched network
// first; a good response is kept, and the kept copy answers when the network can't.
// public/app.js shows the "as of" banner on a page opened offline. Which requests it
// handles is the policy in public/sw-policy.js; the rest it leaves to the browser.
importScripts("/sw-policy.js");

const sw = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self));
const { SHELL, cachePolicy, cacheableResponse } = /** @type {any} */ (sw).swPolicy;

// Sign-out deletes every cache, and a page without a session deletes "pages" (app.js);
// they come back as pages are opened again.
const CACHES = { page: "pages", shell: "shell" };

// Fetches the whole shell afresh: on install, so a new version replaces the old copy.
async function cacheShell() {
  const cache = await caches.open(CACHES.shell);
  await cache.addAll(SHELL);
}

// Adds whatever the shell is missing, as after a sign-out deleted it.
async function refillShell() {
  const cache = await caches.open(CACHES.shell);
  const missing = [];
  for (const path of SHELL) if (!(await cache.match(path))) missing.push(path);
  await cache.addAll(missing);
}

/**
 * @param {FetchEvent} event
 * @param {"page" | "shell"} kind
 */
async function networkFirst(event, kind) {
  const { request } = event;
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const kept = await caches.match(request, { cacheName: CACHES[kind] });
    if (kept) return kept;
    const offline =
      kind === "page" && (await caches.match("/offline.html", { cacheName: CACHES.shell }));
    if (offline) return offline;
    throw error;
  }
  const { status, type, headers } = response;
  const contentType = headers.get("Content-Type");
  const cacheControl = headers.get("Cache-Control");
  if (cacheableResponse(kind, { status, type, contentType, cacheControl })) {
    // Kept before the page gets it, so nothing the page runs can race the write.
    const cache = await caches.open(CACHES[kind]);
    await cache.put(request, response.clone());
    if (kind === "page") event.waitUntil(refillShell().catch(() => {}));
  }
  return response;
}

sw.addEventListener("install", (event) => {
  event.waitUntil(cacheShell().then(() => sw.skipWaiting()));
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(sw.clients.claim());
});

sw.addEventListener("fetch", (event) => {
  const kind = cachePolicy(event.request, sw.location.origin);
  if (kind) event.respondWith(networkFirst(event, kind));
});
