# Security guidance for this repository

<!-- Read by the security-guidance plugin's model-backed reviews. Combined cap
     across all locations is 8 KB. Keep it to rules specific to THIS repo — the
     plugin already carries a general vulnerability checklist. -->

## Data handling
- Never log request bodies, `email`, `password`, `token`, or any `*_secret` field at any
  level.
- Data classification is SPEC.md §4 (Data stored, Never stored, Redacted). Never logged:
  setup, invite and session tokens; WebAuthn challenges, credentials and client data;
  display names; request bodies, headers, cookies and query strings; error messages (V8
  copies input into parse errors). Log lines carry the route pattern only
  (`src/http/middleware.ts`).
- Browser-test artifacts are data: Playwright traces, videos and error-context
  snapshots record typed values, including the setup token. Turning one on in
  `test/browser/playwright.config.ts` is a finding.

## Forms and CSRF
- `Referrer-Policy` stays `same-origin`. Under `no-referrer` browsers send `Origin: null`
  with a plain form POST, and `originCheck` refuses every form. Changing it is a finding.
- A new `<form method="post">` without a case in `test/browser/smoke.spec.ts` is a
  finding: API tests set their own `Origin` and body encoding, so only a browser shows
  what the form sends.

## Queries
- A query that runs on every request, sign-in, setup or invite redemption and filters or
  deletes by a column must use an index, shown by an `EXPLAIN QUERY PLAN` test in
  `test/migrations.test.ts`. A full scan there lets anyone who can repeat the request
  make it cost more each time.

## Authorization
- Every route in `src/` is registered through the route table in `src/http/routes.ts`
  with an access level (`public`, `member`, `participant`, `submitter`, `admin`);
  `mountRoutes` refuses to start without one. A route added any other way is a finding.
- Participant, submitter and admin checks are repeated in the service layer, not only in
  the route guard or the UI.
- Responses from non-public routes carry `Cache-Control: private` and `Vary: Cookie`
  (set by the guard), so no shared cache replays one member's page to someone else.

## Authentication
- A new or changed check in `src/auth/**` that rejects a request needs a test that fails
  only that check and asserts which check fired (a specific error, or status plus error
  code). Missing one is a finding.

## Cryptography
- Token and signature comparison uses a constant-time function, never `===` or `==`.
- No homemade crypto. Use the platform library.

## Dependencies
- A new runtime dependency is a finding unless the diff includes a justification comment.
- Any package with a postinstall script is a finding.
