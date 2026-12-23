# Security guidance for this repository

<!-- Read by the security-guidance plugin's model-backed reviews and by the
     security-reviewer subagent. Combined cap across all locations is 8 KB. Keep it to
     rules specific to THIS repo — the plugin already carries a general vulnerability
     checklist. -->

## Data handling
- Data classification is SPEC.md §4 (Data stored, Never stored, Redacted). Never logged:
  setup, invite and session tokens; WebAuthn challenges, credentials and client data;
  display names; request bodies, headers, cookies and query strings; error messages (V8
  copies input into parse errors). Log lines carry the route pattern only
  (`src/http/middleware.ts`).
- Browser-test artifacts are data: Playwright traces, videos and error-context
  snapshots record typed values, including the setup token. Turning one on in
  `test/browser/playwright.config.ts` is a finding.
- Free text one person enters and other members see refuses bidi controls
  (`\p{Bidi_Control}`) when it is parsed: dispute and void reasons through `parseReason`
  (`src/games/validate.ts`). Display and season names go further and refuse all of
  Unicode category C (`HIDDEN`, `src/players.ts`). Showing a value
  inside `<bdi>` isn't enough on its own: a value that carries its own U+2069 closes the
  isolate early, and an override after it reorders the text that follows.

## Forms and CSRF
- `Referrer-Policy` stays `same-origin`. Under `no-referrer` browsers send `Origin: null`
  with a plain form POST, and `originCheck` refuses every form. Changing it is a finding.
- A new `<form method="post">` without a case in `test/browser/*.spec.ts` is a finding:
  API tests set their own `Origin` and body encoding, so only a browser shows what the
  form sends. Most cases go in `smoke.spec.ts`; `recovery.spec.ts` runs after the
  container restarts with a new `SETUP_TOKEN`.
- `originCheck` skips GET, and `SameSite=Lax` sends the session on another site's
  navigation. A GET that spends a count (the export) refuses `Sec-Fetch-Site` other than
  `same-origin`/`none`, and prefetches (`notFromAdmin`, `src/admin/routes.tsx`).

## Queries
- A query that runs on every request, sign-in, setup or invite redemption must cost what
  a bounded set of rows costs, not what one member can grow. An index alone isn't
  enough: a search through an index over a player's whole game history grows with every
  game any member records naming them. Start such a query from rows that are bounded
  (open games through `games_status`, capped per submitter), and make its
  `EXPLAIN QUERY PLAN` test in `test/migrations.test.ts` check the index its first step
  uses, not only that no step is a `SCAN`. Otherwise anyone who can repeat the request
  can make it cost more each time.
- A member page whose cost grows with league history (standings, pairs, player pages)
  reads a kept result (`stats_cache`, a row per period; `history_cache`, a row per
  player), not every confirmed game on each view. Keep it in SQLite, not DO memory
  (eviction drops memory). Triggers on the source tables clear it, not app code. It
  carries a code version (`TALLY_VERSION`) so a deploy never serves an old pass. It
  holds player ids, never names: anonymizing must not leave the old name behind. Its
  test counts `rowsRead` on a repeat view through the HTTP route and again after
  `evictDurableObject`, not only wall time. The check on reading a kept row accepts
  everything the pass writes from rows the schema allows (an imported player id can be
  0 or negative, a `played_at` past 2^53), and a test marks a kept row and sees the mark
  survive the next view: a stricter check silently passes over the games on every view.
- A trigger that guards rows against UPDATE or DELETE, or clears a cache on them, also
  needs a BEFORE INSERT counterpart and a test that `INSERT OR REPLACE` and
  `UPDATE OR REPLACE` are refused or caught. DO SQLite runs with `recursive_triggers`
  off, so the delete half of a REPLACE skips delete triggers. Setting `rowid`,
  `_rowid_` or `oid` doesn't fire `UPDATE OF id`: guard an id with `BEFORE UPDATE ON t
  WHEN NEW.id IS NOT OLD.id`, and where the key isn't the rowid (`game_players`), refuse
  rowid changes and REPLACE on a rowid too. Test all three aliases. A guard that freezes
  a row names the changes it allows (a void: `status` and `voided_*`) and refuses the
  rest, and its test tries a change to each other column in turn. Freezing also locks in
  a bad row, so check what must hold as a row enters the frozen state (a game becoming
  confirmed has two players a side), or, where a trigger can't see it yet (an import
  writes a game before its players), validate it in the same transaction.

## Write quotas
- The free plan stops every write in the league for the rest of the UTC day once 100,000
  rows are written. So a write any caller can repeat (anonymous, member or admin) needs
  a bound that holds per UTC day: a per-player daily count (`games:<id>` in
  `rate_limits`, counted only when the write succeeds, and failing closed if the clock
  goes back), a global limit (`setup`, `invite`, `seasons`, `voids`), or state that
  allows it once per row, but only when those rows are themselves bounded per day: a
  withdraw is once per open game, and open games are capped; a void is once per
  confirmed game, and confirmed history isn't, so voids have their own count (S12). A
  write that clears `stats_cache` or `history_cache` also makes the next view pass over
  the whole history; its bound must allow for that. Its test reaches the bound through
  real requests and shows the next one refused, before the costly work: a capped read's
  test counts `rowsRead` on the refusal. A new write path without one is a finding.
  Known and tracked in #18: `POST /signin/options`, `POST /invite/options`, and the
  admin rules change, promote and demote, and invite and re-enroll links.

## Authorization
- Every route in `src/` is registered through the route table in `src/http/routes.ts`
  with an access level (`public`, `member`, `participant`, `submitter`, `admin`);
  `mountRoutes` refuses to start without one. A route added any other way is a finding.
- Participant, submitter and admin checks are repeated in the service layer, not only in
  the route guard or the UI.
- Responses from non-public routes carry `Cache-Control: private` and `Vary: Cookie`
  (set by the guard), so no shared cache replays one member's page to someone else.
  The service worker keeps only pages marked `private` without `no-store`
  (`public/sw-policy.js`), so a GET page that shows a credential sets `no-store`. Any
  page rendered without a session clears kept pages, not only sign-out.
- An open link (invite or re-enroll) has the power of the account it reaches and of the
  admin who issued it, as they are when it is used. When either changes, revoke the
  affected links in the same transaction (`src/admin/access.ts`):
  - links **for** a player, when their account gains power (promote), their passkeys are
    replaced (re-enroll, recovery), or they are removed;
  - links **by** a player, when they stop being admin (demote, remove) or their passkeys
    are replaced (re-enroll, recovery).

  A path that skips this, or has no test that an open link stops working, is a finding.
  Sessions are exempt: the admin check reads the player's role and the session on every
  write.

## Authentication
- A new or changed check in `src/auth/**` that rejects a request needs a test that fails
  only that check and asserts which check fired (a specific error, or status plus error
  code). Missing one is a finding.

## Cryptography
- Tokens are stored and looked up as SHA-256 hashes, never raw. Secret or authenticator
  bytes compared in code (token hashes, `rpIdHash`, credential ids, user handles) go
  through `equalBytes` (`crypto.subtle.timingSafeEqual`), never `===` or a loop.
- Hashes, signatures and random values come from `crypto.subtle` and
  `crypto.getRandomValues`. WebAuthn and CBOR parsing is hand-written by decision
  (CLAUDE.md). A hand-written cryptographic primitive is a finding.

## Dependencies
- A runtime dependency other than `hono` is a finding, unless the same diff records it in
  SPEC.md §3.11 "Dependencies", with why and its transitive footprint.
- A new package with an install script (`hasInstallScript` in `package-lock.json`) is a
  finding. esbuild, workerd and fsevents (macOS only) already have one; npm 11 skips
  them and nothing needs them.
