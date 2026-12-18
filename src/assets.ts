import { ASSETS } from "./generated/assets";
import { elapsedMs, logRequest, withSecurityHeaders } from "./http/middleware";

// One file from public/, embedded by scripts/build-assets.mjs.
export interface Asset {
  type: string;
  // A strong validator: the quoted base64url SHA-256 of the bytes.
  etag: string;
  // base64
  body: string;
}

const decoded = new Map<string, Uint8Array>();

function bytes(path: string, asset: Asset): Uint8Array {
  let body = decoded.get(path);
  if (!body) {
    body = Uint8Array.from(atob(asset.body), (char) => char.charCodeAt(0));
    decoded.set(path, body);
  }
  return body;
}

// If-None-Match uses weak comparison (RFC 9110 §13.1.2), and `*` matches any current
// representation.
function notModified(ifNoneMatch: string, etag: string): boolean {
  return ifNoneMatch.split(",").some((candidate) => {
    const tag = candidate.trim();
    return tag === "*" || (tag.startsWith("W/") ? tag.slice(2) : tag) === etag;
  });
}

// Serves an embedded asset for GET/HEAD on its exact path, or returns null so the request
// goes to the League DO. Cheap enough for the Worker entry's CPU budget.
export function serveAsset(request: Request, runtime: string): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const path = new URL(request.url).pathname;
  const asset = ASSETS.get(path);
  if (!asset) return null;

  const start = performance.now();
  const headers = withSecurityHeaders(
    new Headers({ "Content-Type": asset.type, ETag: asset.etag, "Cache-Control": "no-cache" }),
  );
  const ifNoneMatch = request.headers.get("If-None-Match");
  const response =
    ifNoneMatch !== null && notModified(ifNoneMatch, asset.etag)
      ? new Response(null, { status: 304, headers })
      : new Response(request.method === "HEAD" ? null : bytes(path, asset), { headers });
  // `path` is a key of ASSETS here, so it is one of our own fixed routes.
  logRequest({
    method: request.method,
    route: path,
    status: response.status,
    ms: elapsedMs(start),
    runtime,
  });
  return response;
}
