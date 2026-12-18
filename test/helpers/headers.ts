// SPEC.md §4, written out here rather than imported, so the tests check the code
// against the spec and not against itself.
export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  // Not no-referrer: under it, browsers send `Origin: null` on a plain form POST, and the
  // CSRF check refuses it (changed in S3).
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "x-robots-tag": "noindex, nofollow",
};

export function securityHeaders(response: Response): Record<string, string | null> {
  return Object.fromEntries(
    Object.keys(SECURITY_HEADERS).map((name) => [name, response.headers.get(name)]),
  );
}
