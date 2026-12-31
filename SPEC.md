# SPEC: beerdie-app v1 — confirmed 2v2 results, standings, one-click self-hosting

Status: implemented and verified (Final, 2026-12-25; see the Verification report). §6's manual checks ran from 2026-12-27 to 2026-12-31. Only the fast-forward to v0.1.1 remains before archiving. Spec written 2026-12-17.

## 1. Problem

A 2v2 beer die league keeps its results in a group chat, a spreadsheet, or someone's
memory. Anyone can claim a score, nobody can check it, and the standings are whatever
the person holding the spreadsheet says. There is nothing small, free and private that a
league can run on its own: hosted apps want accounts, ads, or a subscription, and they
publish players' names next to a drinking game.

Who it hurts: the players, who argue about results that were never agreed, and the
organiser, who ends up as the unpaid referee of a shared spreadsheet.

What v1 fixes: a league deploys its own copy (one click on Cloudflare's free plan, or a
Docker container). A result counts only once all four players have confirmed it, and
standings and stats follow from confirmed results alone.

## 2. Scope

### In

- One deployment = one league, stored in one SQLite-backed Durable Object.
- The same Worker bundle runs on Cloudflare Workers (free plan) and in Docker on the
  `cloudflare/workerd` image, with data persisted to a volume.
- First-admin bootstrap with a `SETUP_TOKEN` secret, plus admin recovery by rotating it.
- Passkey (WebAuthn) sign-in. Players join through single-use invite links. No email,
  no passwords.
- Roles: player and admin. Multiple admins; the last admin can't be demoted or removed.
- Admin: invite players, re-enroll a player (lost device), promote/demote admins, remove
  a player (with optional anonymization, then or later; "later" added in S5,
  2026-12-19), league rules, seasons, void a confirmed game, audit log, export.
- Recording a game: four distinct active players in two teams, the final score, and each
  player's points and sinks.
- League rules: target score, win by 1 or 2, sink rule (tally only / worth N points / ends
  the game). Scores are validated against the rules in effect.
- Game lifecycle: pending → confirmed when all four confirm. Any confirmer can reject
  (→ disputed). The submitter can edit, which clears all confirmations, or withdraw.
  Open games expire 7 days after their last submit or edit. Admins can void confirmed
  games.
- An in-app badge and a "waiting for you" list on the home screen (no push).
- Standings per season and all-time: Elo, recomputed from scratch, with W–L, win %,
  points for/against, +/-, points per game and sinks.
- Pair standings for any two players with at least 3 confirmed games together.
- Player page: stats row, Elo history (a table), partners, opponents (head-to-head),
  recent games.
- Admin-defined seasons. Each season resets standings and Elo; "All time" is always
  available.
- Members only: every page except sign-in, setup, invite acceptance, `/health` and
  static assets needs a session.
- PWA: installable, service worker caches the shell and the last fetched pages (shown
  "as of <time>" when offline). Writes need a connection. App-badge count where
  supported.
- JSON export (admins) and import (only during `/setup` on a fresh instance).
- Distribution: a "Deploy to Cloudflare" button, a published multi-arch image on GHCR
  (release workflow at `.github/workflows/release.yml`, drafted under `docs/ci/` and
  moved in by a person), and documented update and HTTPS recipes.

### Out (explicitly)

- Push notifications, email, SMS, or any third-party messaging service.
- Public or read-only standings, share links, search-engine indexing.
- Recording games offline (no offline submit queue, no Background Sync).
- Registered fixed teams, team management, tournaments, brackets, scheduling.
- More than one league per deployment.
- Detailed stat events (catches, drops, self-sinks, tinks…) or configurable counters.
- Backdating games: `played_at` is the server time of the first submission.
- Admin force-confirm, and editing a confirmed game (only void and re-enter).
- Self-service "add another device" (synced passkeys and cross-device QR sign-in cover
  this; otherwise the admin issues a re-enroll invite).
- Moving a league to a new domain and keeping its passkeys (the RP ID is fixed; players
  re-enroll).
- Charts and graphs (Elo history is a table).
- A TLS proxy or `cloudflared` inside the Docker setup (bring your own HTTPS; recipes
  documented).
- workerd cluster mode, or more than one container sharing a volume.
- Scheduled or automatic backups, and tooling for Cloudflare's point-in-time recovery.
- WebAuthn attestation formats other than `none`; algorithms other than ES256 and RS256.
- A full browser-automation suite: one Chromium smoke test covers what only a browser
  does (§5 "Browser"). A PR CI workflow (only the release workflow is drafted).
- IP-based rate limiting, and storing IP addresses or user agents.
- Internationalisation.

## 3. Design

### 3.1 Runtime architecture

```
browser ──HTTPS──▶ Worker entry (src/index.ts)
                     ├─ GET static assets (embedded in the bundle) ─▶ respond
                     └─ everything else ─▶ env.LEAGUE.get(idFromName("league")).fetch(req)
                                              └─ League Durable Object (src/league.ts)
                                                  Hono app + SQLite (ctx.storage.sql)
```

- **One Durable Object holds the whole league.** Every read and write is serialized
  and strongly consistent, so counting confirmations has no race.
- **The Worker entry stays thin.** The free plan allows 10 ms CPU per Worker
  invocation; Durable Object requests get 30 s. All logic, rendering included, runs
  inside the DO.
- **Static assets are embedded in the bundle.** Standalone workerd has no Workers
  Static Assets binding. A `build.command` in `wrangler.jsonc` runs
  `scripts/build-assets.mjs`, which writes `src/generated/assets.ts` (path → bytes,
  content type, hash for the ETag; gitignored). The result is one self-contained
  `dist/index.js`.
- **One build, two hosts.** `wrangler deploy --dry-run --outdir dist` produces the
  bundle the Docker image runs. Cloudflare Workers Builds runs `wrangler deploy` from
  the same source and config. No `nodejs_compat`, so both runtimes expose the same API
  surface.
- **Docker.** `Dockerfile` is `FROM cloudflare/workerd:<version>@sha256:<digest>`. It
  copies in `dist/index.js` and `docker/config.capnp`, whose settings are:
  - `enableSql = true`;
  - `durableObjectStorage = (localDisk = "data")`, a disk service on the `/data` volume;
  - an HTTP socket on 8080;
  - `SETUP_TOKEN` and `PUBLIC_ORIGIN` read with `fromEnvironment`;
  - `RUNTIME = "docker"`.

  A test asserts that `config.capnp` and `wrangler.jsonc` use the same compatibility
  date.
- **No alarms or cron.** Expiry is applied lazily: before any query that reads games,
  `UPDATE games SET status='expired' WHERE status IN ('pending','disputed') AND
  expires_at <= now`. The clock is injected (`now()` on the DO) so tests control it.

### 3.2 Storage and migrations

- Migrations live in `src/db/migrations.ts` as an ordered array of `{ version, sql }`.
  The DO constructor applies them inside `ctx.blockConcurrencyWhile`, each one in a
  transaction together with its row in `schema_migrations`, a table the runner creates
  itself. The current version is `MAX(version)`. (Durable Object SQLite refuses
  `PRAGMA user_version` with `SQLITE_AUTH`, so the version can't live there; found in S1.)
- Forward-only. If the database's version is higher than the code's latest migration
  (a downgrade), every DO route gets `503 schema newer than code`, never a silent run.
  Static assets are still served: the Worker entry serves them without touching the
  database.
- A new image or redeploy migrates the database on first request, with no manual step.

### 3.3 Data model (SQLite)

| Table | Columns (all timestamps are integer ms) |
| --- | --- |
| `schema_migrations` | `version` PK — one row per applied migration, written by the runner (§3.2) |
| `meta` | `key` PK, `value` — `instance_id`, `origin`, `setup_token_hash`, `created_at` |
| `players` | `id` PK, `display_name` UNIQUE COLLATE NOCASE, `display_name_key` UNIQUE (added in S4; see §3.13 #11), `webauthn_user_id` BLOB (16 random bytes), `is_admin`, `status` (`active`/`removed`), `anonymized`, `created_at`, `removed_at` |
| `passkeys` | `id` PK, `player_id` FK, `credential_id` BLOB UNIQUE, `public_key_jwk`, `alg` (-7/-257), `sign_count`, `created_at`, `last_used_at` |
| `sessions` | `token_hash` BLOB PK, `player_id` FK, `created_at`, `expires_at`, `last_seen_at` |
| `invites` | `id` PK, `token_hash` BLOB UNIQUE (`id` added in S4: the revoke form names an invite by it, never by its hash), `kind` (`new`/`reenroll`), `display_name` (new), `player_id` (reenroll), `created_by`, `created_at`, `expires_at`, `used_at`, `revoked_at` |
| `challenges` | `id` PK, `challenge` BLOB, `purpose` (`setup`/`invite`/`signin`), `context` (invite hash, etc.), `expires_at` |
| `rules` | `id` PK, `target`, `win_by` (1/2), `sink_rule` (`tally`/`points`/`ends_game`), `sink_points`, `created_by`, `created_at` — rows are immutable; the current rules are the latest row |
| `seasons` | `id` PK, `name`, `started_at`, `started_by` — "Season 1" is created at setup |
| `games` | `id` PK, `status` (`pending`/`disputed`/`confirmed`/`expired`/`withdrawn`/`voided`), `revision`, `submitted_by`, `season_id`, `rules_id`, `played_at`, `updated_at`, `expires_at`, `score_a`, `score_b`, `winner` (`A`/`B`), `dispute_by`, `dispute_reason`, `confirmed_at`, `voided_by`, `voided_at`, `void_reason` |
| `game_players` | (`game_id`, `player_id`) PK, `team` (`A`/`B`), `points`, `sinks` |
| `confirmations` | (`game_id`, `player_id`) PK, `revision`, `confirmed_at` |
| `audit_log` | `id` PK, `at`, `actor_id`, `action`, `target`, `detail` (JSON, no secrets) — added in S5: `actor_id` is NULL for a recovery (the setup-token holder, not a player); `target` is `player:<id>` or `invite:<id>` (or `rules:<id>` for a rules change, added in S7, 2026-12-19; `season:<id>` for a season started, added in S11, 2026-12-22); `detail` holds no names, which are looked up when the log is shown, so an anonymized player's never returns |
| `rate_limits` | `bucket` PK, `window_start`, `count` — the global failure limits (`setup`, `invite`) and, added after S10 (2026-12-22), each player's games recorded or edited today (`games:<id>`, `window_start` at midnight UTC; §3.5 "Daily cap") |
| `stats_cache` | `period` PK (`all`, or a season's id in decimal: one row per season, empty ones included, from S11), `tally` (JSON) — added in S9 (2026-12-21): the standings' last pass over the confirmed games, by player id, with no names, tagged with the version of the code that made it. Triggers clear the table whenever the confirmed games change, and when a season starts (migration 11, S11) (§3.7). Derived data: not exported |
| `history_cache` | `player_id` PK, `history` (JSON) — added in S10 (2026-12-21): each player's Elo after each confirmed game, from the same pass as `stats_cache` and tagged with the same version, one row per player. From S11 (2026-12-22) the row holds every period, by `stats_cache` key: two entries a game, one for all time and one for its season. The same triggers clear it with `stats_cache` (migrations 10 and 11). Derived data: not exported or imported |
| `setup_tokens` | `token_hash` BLOB PK — added in S5 (2026-12-19): the hash of every `SETUP_TOKEN` that setup or a recovery has used, so a used token never reopens `/setup` (§3.4). Migration 7 copies in an existing league's `meta.setup_token_hash` |

`season_id` and `rules_id` are fixed when a game is submitted. Edits update `rules_id`
to the current rules. `winner` is stored because under "ends the game" the winner can be
behind on points.

### 3.4 Identity, sessions and roles

**Origin pinning.** If `PUBLIC_ORIGIN` is set (required in Docker), that is the
league's origin. Otherwise the origin of the first successful `/setup` request is stored
in `meta.origin` (Cloudflare). The RP ID is that origin's hostname.

- On a request to a different host, GETs get a 308 to the pinned origin and other
  methods get a 403.
- In Docker, `RUNTIME=docker` with `PUBLIC_ORIGIN` unset or empty serves a
  configuration-error page. `docker-compose.yml` passes `""` for an unset variable, and
  workerd gives `null` when one is missing, so both count as unset (likewise for
  `SETUP_TOKEN`).

**Setup (`/setup`).**

- If `SETUP_TOKEN` is unset, shorter than 32 characters, or has fewer than 8 different
  characters, the page explains this, suggests `openssl rand -base64 32`, and refuses.
- Otherwise the user enters the token. The server compares SHA-256 hashes in constant
  time.
- The correct token is always accepted. Wrong tokens are counted globally
  (`rate_limits`), and after 5 in 15 minutes they get 429 instead of 403.
  - The count is only a signal to clients, not a brute-force defence: anyone can fill a
    global count, so refusing the correct token as well would let them lock the owner
    out of setup and recovery indefinitely.
  - Guessing is stopped by the token's strength instead (changed after S2, 2026-12-18).
- On success: the user enters a display name (or picks an imported player, see §3.9)
  and registers a passkey. That player becomes admin, "Season 1" and the default rules
  are created, and the token's hash is stored in `meta.setup_token_hash`.
  - With an import, setup creates neither Season 1 nor the default rules. The file's
    seasons and rules are used, keeping their ids (§3.9), so the current season is the
    file's latest (clarified after S11, 2026-12-22).
- After that, `/setup` returns 404 while `hash(SETUP_TOKEN)` equals the stored hash.

**Recovery.** If the hosting-account holder changes `SETUP_TOKEN`, `/setup` opens once
more. The holder enters the new token, picks an active player, and registers a passkey
for them. That player becomes admin and their old passkeys and sessions are revoked.
This is audited.

- The holder picks the player by typing their display name, matched on
  `display_name_key` among active players, and only after the token check. The page is
  public, so it never lists players (S5, 2026-12-19).
- The new passkey keeps the player's WebAuthn user handle, so their device replaces any
  passkey it still holds for them.
- A token unset after setup, or unchanged, keeps `/setup` at 404. One rotated to a weak
  value gets the "too weak" page.
- Added after review (S5, 2026-12-19):
  - Any token setup or a recovery has used keeps `/setup` at 404, not only the latest
    (`setup_tokens`). Rotating back to an older token doesn't reopen it.
  - `SETUP_TOKEN` is read without surrounding whitespace, so the same token stored with
    a trailing newline (`echo … | wrangler secret put`, a CRLF `.env`) is still the used
    one, not a new one.
  - The transaction that finishes a recovery checks again that recovery is open and the
    player is active, so of two recoveries in flight only the first finishes.
  - A recovery also revokes the open re-enroll link for the player and every open link
    the player created, so nothing issued before it can undo it.
  - Removing a player drops a recovery started for them.
  - The audit log shows a recovery's actor as "setup token" in italics, which a player's
    name never renders as.

**Invites.**

- An admin creates an invite: `new` (with a display name) or `reenroll` (for an
  existing active player).
- The token is 32 random bytes, base64url. Only its SHA-256 is stored. It expires after
  7 days and works once.
- The link is `<origin>/invite#<token>`. The token is in the fragment, so it never
  reaches the server in a URL, a log line, or a `Referer`. `public/app.js` reads the
  fragment and POSTs it.
  - Added in Final (2026-12-25), from the whole-feature security review: once it has read
    the token, `app.js` takes it out of the address bar and the tab's back/forward history
    (`history.replaceState`), so it can't be read or copied from there. The browser's own
    history list still keeps the link as it was opened, so a link opened on a shared
    device and not finished should be revoked. Retrying in the form still works; a reload
    needs the link again.
- A successful `reenroll` revokes the player's existing passkeys and sessions.
  - Added in S5 (2026-12-19): the new passkey keeps the player's WebAuthn user handle,
    so an old passkey fails as an unknown credential.
  - A player has at most one open re-enroll invite; removing the player revokes it.
  - Using one is audited (`player.reenrolled`, the player as actor), since it replaces
    credentials.
  - Using one also revokes every open link the player created, as a recovery does
    (added after review, S5, 2026-12-19).
- Demoting or removing an admin revokes every open link they created, so their invites
  stop working with their admin rights (added after review, S5, 2026-12-19).
- Promoting a player revokes their open re-enroll link, which would otherwise take over
  an admin account it was issued for a member's (added after review, S5, 2026-12-19).
- A valid invite (unused, unexpired, not revoked) is always accepted. Failed
  redemptions are counted globally, and after 20 in 15 minutes they get 429.
  - As with setup, the count is only a signal to clients. The token's 256 bits defeat
    guessing.
  - Refusing valid invites once the count is full would let anyone stop new players
    from joining (changed after S2, 2026-12-18).
- Admins can list and revoke unused invites.

**WebAuthn (`src/auth/webauthn.ts`, `src/auth/cbor.ts`) — hand-written, no
dependency.**

- Registration: `attestation: "none"`, `residentKey: "required"`,
  `userVerification: "required"`, `pubKeyCredParams` ES256 (-7) and RS256 (-257).
- Sign-in uses discoverable credentials, so there is no username field. The
  `userHandle` maps to `players.webauthn_user_id`.
- Verification:
  - `clientDataJSON` has the right `type`, a `challenge` that exists, is unexpired and
    is used once, and an `origin` equal to the pinned origin;
  - `authenticatorData` has an `rpIdHash` equal to SHA-256(RP ID), and the UP and UV
    flags are set;
  - the COSE key is parsed by a minimal CBOR decoder (maps, ints, byte/text strings,
    arrays; anything else is rejected) and converted to a JWK, then imported with
    WebCrypto;
  - ES256 signatures are converted from DER to raw r‖s before `verify`;
  - sign-count regression is rejected when the stored count is above 0;
  - credentials of removed players are rejected;
  - added in Final (2026-12-25), from the whole-feature security review: the transaction
    that finishes a sign-in finds the passkey again by its credential id as well as its
    row id. A re-enrollment or recovery during the signature check deletes it and inserts
    the new device's passkey, which SQLite can give the same row id.
- Challenges expire after 5 minutes and are deleted when used.

**Sessions.** On successful registration or sign-in the server issues a 32-byte random
token. It is stored as SHA-256 and sent as the cookie `__Host-bd_session`: `HttpOnly`,
`Secure`, `SameSite=Lax`, `Path=/`. The session lasts 90 days and slides: `expires_at`
is extended when more than a day has passed since `last_seen_at`. Sign-out deletes the
row and the cookie. Creating a session deletes the expired ones.

**CSRF.** Every non-GET/HEAD request must carry an `Origin` header equal to the pinned
origin, or it gets 403. Together with `SameSite=Lax`, that is the CSRF defence. There
are no CSRF tokens.

**Authorization.** Every route is registered with an explicit access level: `public`,
`member`, `participant` (resolved per game), `submitter`, or `admin`. A route without
one fails at startup. A test walks the route table and checks each level against an
anonymous, a member, and an admin request.

- The service layer's admin check, inside the transaction that writes, is on the
  session as well as the player: a request whose session was revoked while it waited
  (a recovery, a re-enroll, sign-out) changes nothing (added after review, S5,
  2026-12-19).
- Added in S8 (2026-12-20): the guard resolves `participant` and `submitter` from the
  path's `:id`, answering 404 for no such game and 403 otherwise; being an admin gives no
  rights over a game. Each game action checks again inside its transaction, since an edit
  can change who plays while a request's body is still arriving.

### 3.5 Game lifecycle

```
submit ──▶ pending ──(4/4 confirmations at current revision)──▶ confirmed ──(admin void)──▶ voided
             │  ▲
   reject    │  │ edit (submitter; revision+1, confirmations cleared, submitter auto-confirms)
             ▼  │
           disputed
pending|disputed ──(submitter withdraw)──▶ withdrawn
pending|disputed ──(now ≥ expires_at)──▶ expired
```

- **Submitting.**
  - The submitter must be one of the four players. All four must be distinct and
    active, two per team.
  - The submitter's confirmation is recorded automatically.
  - `played_at = updated_at = now`, `expires_at = now + 7 days`. The current season and
    rules are attached.
- **Open-game cap.** A submitter can have at most 10 open (`pending` + `disputed`)
  games. The 11th submission gets 429 with a message.
- **Daily cap** (added after S10, 2026-12-22, at the user's request). A player can record
  or edit at most 50 games in a UTC day. The 51st submission or edit gets 429, and the
  form comes back with "You have recorded or edited 50 games today, the most allowed in a
  day. Try again after midnight UTC."
  - Why: a game recorded writes 19 rows and an edit 23 (measured after S10). A
    record-and-withdraw loop could use up the free plan's 100,000 rows written a day,
    which stops every write in the league until midnight UTC. 50 a day is at most about
    1,150 rows per player.
  - Only a write that succeeds counts. A refusal (a stale revision, a closed game, the
    open-game cap) or a form the rules refuse writes no game and no count, only the
    expiry every request runs, which writes each game at most once.
  - The window starts at midnight UTC, when Cloudflare's daily quotas reset. A window
    from first use could allow 100 in one quota day. The count lives in `rate_limits`,
    one bucket per player (`games:<id>`).
  - If the clock ever goes back across midnight, the count carries on rather than
    restarting: a window that starts after today still counts as today's. The cap fails
    closed: the player's writes share that window's count until the clock catches up
    with it, a day for a step back across midnight, longer if the clock ran days ahead.
  - Withdrawing, confirming and rejecting aren't counted, because those caps bound them:
    a game is withdrawn once, a repeated confirmation writes nothing, and a reject needs
    a revision, which only recording or editing a game makes.
- **Confirming.**
  - Only participants who haven't confirmed yet, and only while the game is `pending`.
  - The request carries `revision`. If it doesn't match, the response is 409 "this game
    changed — review it again".
  - Confirming twice is idempotent: 200, no change. (S8, 2026-12-20: the forms use
    POST-redirect-GET, so a repeat gets the same 303 to the game's page as the first.)
  - When the fourth confirmation is recorded, in the same transaction, the game becomes
    `confirmed` and `confirmed_at` is set.
- **Rejecting.** Any participant except the submitter can reject a `pending` game, with
  an optional reason (≤ 200 characters). The game becomes `disputed`. `expires_at` is
  not extended.
  - Added in S8 (2026-12-20): a reject carries `revision` too, with the same 409, so a
    reject from a page that is out of date can't dispute a corrected score that its
    sender never saw.
  - The reason is trimmed, with whitespace runs collapsed to one space. It is counted in
    code points, as SQLite's `length()` counts them. Control characters are refused, and
    so are bidi controls. The page shows it inside `<bdi>`, which gives right-to-left text
    its direction.
  - Changed after review (S8, 2026-12-20): bidi controls are refused because a reason
    carrying its own U+2069 closes the `<bdi>` isolate early. An override after it would
    then reorder the text that follows.
  - The confirmations stand until an edit clears them.
- **Editing.**
  - Submitter only, while `pending` or `disputed`. The edit can change players, teams,
    scores, points and sinks.
  - It is validated against the current rules.
  - `revision` goes up by 1, every confirmation row is deleted, and the submitter
    auto-confirms the new revision.
  - The status becomes `pending`, the dispute fields are cleared,
    `expires_at = now + 7 days`, and `played_at` is unchanged.
  - Added in S8 (2026-12-20): an edit carries `revision` too, with the same 409, so an
    edit from an older tab can't undo a newer one. It also sets `updated_at`, which
    orders the open games; a reject or withdrawal doesn't.
- **Withdrawing.** Submitter only, while `pending` or `disputed`.
- **Voiding.** Admin only, on `confirmed` games, with a required reason (≤ 200
  characters). Voided games are excluded from all stats and still show as voided.
  Audited.
  - Added in S12 (2026-12-22): the void form is on a confirmed game's page, shown to
    admins only, and posts to `/games/:id/void` (access `admin`: any active admin, not
    only one who played). The reason is read as a dispute reason is, but a blank one is
    refused ("Enter a reason."), as is one of only characters that show nothing (a
    zero-width space, say). Voiding any other status gets 409, an already voided game
    included, so a game is voided once. The page then reads "Voided <time> by <admin>:
    <reason>", the reason inside `<bdi>`, and the audit log "voided game <id>".
  - **Daily bound** (added after S12's security review, 2026-12-22). The league can void
    at most 10 games in a UTC day. The 11th gets 429, and the page shows "10 games have
    been voided today, the most allowed in a day. Void this one after midnight UTC."
    with the reason kept.
    - Why: each void clears the kept pass and every player's history, and the next view
      passes over every confirmed game again. A game is voided once, but that bounds
      voids by the league's whole history, not by the day.
    - League-wide, as season starts are, since an admin can promote others. Counted in
      `rate_limits` (`voids`) only when a void succeeds, from midnight UTC, failing
      closed if the clock goes back, as the daily game cap does.
- **Removed players.** A removed player can't confirm, so their open games expire. No
  special case.

### 3.6 League rules and score validation (`src/games/validate.ts`, pure)

**Rules settings (admin).**

| Setting | Range | Default |
| --- | --- | --- |
| `target` | 1–21 | 7 |
| `win_by` | 1 or 2 | 2 |
| `sink_rule` | `tally`, `points` (with `sink_points` 1–5), `ends_game` | `tally` |

Changing the rules inserts a new immutable row and writes an audit entry. Confirmed and
open games keep their own `rules_id`. Added in S7 (2026-12-19): the form lives on
`/admin` and posts to `/admin/rules`. A submission identical to the current rules is
refused with 409 rather than adding a row. `sink_points` is stored only under `points`,
whatever the form's box held.

**Common checks.**

- Exactly 4 distinct active players, 2 per team, and the submitter is one of them.
- Scores and per-player points are integers 0–99. Sinks are integers 0–9.
- Each team's per-player points add up to its score.

**Definitions.** With T = `target` and M = `win_by`:

```
finished(x, y) := x ≥ T  and  x − y ≥ M
in_play(x, y)  := max(x, y) < T  or  (M = 2 and |x − y| ≤ 1)
```

`in_play` is the set of scores a game can reach and still be going. `open` (merely "not
finished") isn't enough. Under win-by-1, 7–7 is "not finished" but can never occur,
because 7–6 already ended the game.

**Rule by sink setting.** W and L are the winning and losing scores.

- **`tally`:** the winner has the higher score (a tie is invalid). Valid iff
  `finished(W, L)` and `in_play(W − 1, L)`. Sinks have no effect on the score.
- **`points` (N):** every player has `points ≥ N × sinks`. The winner has the higher
  score. Valid iff `finished(W, L)` and either `in_play(W − 1, L)`, or the winning team
  has at least one sink, `W ≥ N`, and `in_play(W − N, L)`.
  - Tightened after S7's security review (2026-12-19): that formula looks only at the
    score before the last. Because a sink jumps by N, it accepted scores no game can
    reach. Example: N = 4, a 16–14 win where all 16 points are sinks. The last one came
    from 12–14, when the other team had already won.
  - So each team's score now splits into plain points (1 each) and sinks (N each).
    The game is valid iff some order of them keeps every score before the last
    `in_play`, and the last finishes it.
  - The formula, with the winner's last score being a plain point or a sink they
    actually made, runs first as a quick filter. Then a search over the states in play
    settles the rest.
  - A 1-point sink counts as a plain point. Every case in §5 gives the same result as
    before.
- **`ends_game`:**
  - With no sinks, the `tally` rule applies.
  - Otherwise there must be exactly one sink in the game, and the team that made it is
    the winner. Valid iff `in_play(score_winner, score_loser)`: the game was still going
    when the sink happened. The winner may be behind on points.

The validator returns `{ ok: true, winner } | { ok: false, errors: [{ field, message }] }`,
and the form re-renders with the errors next to the fields.

### 3.7 Standings and stats (`src/stats/`)

- **Period.** A season (games whose `season_id` matches) or all-time. Only `confirmed`
  games count.
- **Elo.**
  - Every player starts the period at 1000, with K = 32.
  - Games are processed in `(played_at, id)` order. A team's rating is the mean of its
    two players. `E_A = 1 / (1 + 10^((R_B − R_A)/400))` and
    `Δ = K × (S_A − E_A)`; each A player gains Δ and each B player loses Δ.
  - Ratings are computed from scratch on every read, so the order in which games were
    confirmed never matters. This is computed on read, with no cache; a test bounds
    5,000 games.
  - Changed after S9's security review (2026-12-21), at the user's request: computed from
    scratch whenever the confirmed games have changed, not on every read.
    - The pass reads about 10 rows per confirmed game (50,000 at 5,000 games). The free
      plan caps a Durable Object's rows read per day (5 million when S9 was built), so
      about 100 views a day, or one member reloading in a loop, would stop every query in
      the league until midnight UTC.
    - So the last pass's ratings and records are kept in `stats_cache` (§3.3), by player
      id. A view reads the kept pass, and passes over the games again only if there is
      none.
    - Triggers clear `stats_cache` in the same transaction as any change to the confirmed
      games, so no write path (confirm, S12's void, S15's import) has to remember to. That
      means a confirmed game or a confirmed game's player inserted, or a game becoming or
      ceasing to be confirmed. Clearing an empty table writes nothing, so an import pays
      nothing for it. Starting a season clears it too (added in S11, 2026-12-22), so the
      next view writes the new season's row.
    - Other triggers refuse to change a confirmed or voided game's id or players, or to
      delete it, and let its row change only by a void (`status` and the `voided_*`
      columns), so the database keeps the invariant the cache relies on: a counted game
      never changes. Durable Object SQLite runs with `recursive_triggers` off, so
      REPLACE deletes rows without firing delete triggers. Inserts are guarded too: a
      closed game takes at most its four players, two a side, once each. Setting
      `rowid`, `_rowid_` or `oid` is guarded as setting `id` is (widened after S9's
      fourth review, 2026-12-21). A game becomes confirmed only with two players a
      side, and no `game_players` row has a rowid below 1 (fifth review, 2026-12-21).
      No insert replaces a game, open or closed: a REPLACE could write a confirmed row
      the lineup check never sees (sixth review, 2026-12-21).
    - Open games never clear it: submitting, confirming short of four, rejecting,
      withdrawing and expiry leave the kept pass as it is.
    - Names are not kept. They are read on every view, so an anonymized name is gone from
      the next one.
    - Added in S10 (2026-12-21): the same pass keeps pairs and opponents in the `all`
      row, which grows with the players, never the games. Each player's Elo history
      grows with their games, so it is kept in `history_cache`, one row per player: a
      pass writes one row per player, and `/players/:id` reads the kept pass and that one
      row. The triggers clear both tables. The last 20 games are a bounded query
      (`game_players_player`, LIMIT 20), not part of the pass.
    - In the database, not the DO's memory: a DO evicted between views (a quiet league,
      or a member viewing once every few minutes) doesn't pass over the games again, and
      a rolled-back transaction takes back what it kept or cleared.
    - A kept pass carries `TALLY_VERSION` (`src/stats/standings.ts`). Code that computes
      the pass differently bumps it, so an upgrade doesn't serve numbers the old code
      kept, nor a rollback numbers the newer code kept. A test pins the pass's exact
      output for a fixed history next to it. A kept pass that isn't what the pass writes
      is passed over again too, rather than shown as `NaN` or a 500.
    - Still possible: members who confirm games force one pass per game they confirm.
      That needs all four players of each game and leaves the games in the record, so it
      is accepted.
- **Standings row:** rank (by Elo), player, Elo (rounded), GP, W, L, win %, PF, PA, +/-,
  individual points per game, sinks. Players with no games in the period are left out.
  Removed players appear as "(removed)"; anonymized ones as "Former player N".
  - Settled in S9 (2026-12-21):
    - A removed player keeps their name with the mark, as in "Bo (removed)". An anonymized
      one shows the name anonymizing gave them, without it.
    - The rank is on the Elo as shown (rounded). Players level on it share a rank
      (1, 1, 3), and are listed by name within it. Teammates move together, so ties are
      common.
    - PF and PA are the team's score and the other team's. Win % is a whole percent,
      points per game has one decimal, and +/- is signed, with a minus sign (`+2`, `0`,
      `−2`).
- **Pairs table:** unordered pairs with at least 3 confirmed games together in the
  period, showing GP, W, L, win % and +/-.
- **Player page:** the standings row, Elo after each game (a table), partners (GP/W/L
  with each), opponents (W/L against each), and the last 20 games, all statuses
  visible to members.
  - Settled in S10 (2026-12-21):
    - The pairs table is on `/standings`, below the standings (it is left out with them
      when nothing has counted). Each pair is named in name order ("Ada & Bo"). Pairs are
      ranked by win % compared exactly, then +/-, then games, then name. When no pair has
      3 games it says "No pair has played 3 games together yet."
    - The kept pass holds every pair, however few games. The table shows pairs with 3 or
      more, and a player's partners are the pairs they are in.
    - Partners are listed by games together, then name. Opponents are listed by games
      against, then name.
    - The Elo history is newest first. Each row has the game (linked, with its time), W or
      L, the change and the Elo after. The change is the difference of the rounded Elos,
      so the column adds up to the Elo less 1000.
    - The last 20 games are newest first by id, each with its status. Any player has a
      page, removed ones included, named as in standings. An unknown id is a 404, "There
      is no such player." `/players` links each name to the player's page.
- **Seasons.** An admin starts a new season (name, 1–40 characters). It begins now, and
  new submissions take its id. Pending games keep the season they were submitted in.
  The season picker lists every season plus "All time"; the current season is the
  default.
  - Settled in S11 (2026-12-22):
    - `?season=` takes a season's id or `all`; none is the current season. Anything else,
      an unknown id, `01` or an empty value included, is a 404, "There is no such
      season.", on `/standings` and `/players/:id` alike, decided before the kept pass is
      read.
    - The picker is a plain GET form (a select and a "Show" button), on `/standings` and
      on each player page: seasons newest first, then "All time". The standings page says
      which period it shows.
    - One pass keeps every period: a `stats_cache` row for all time and for each season,
      empty ones included, and each player's history row holds every period. A view
      reads its period's row, and its player's row, whichever period it shows.
    - A name is normalized as a display name is (trimmed, NFC, inner spaces collapsed),
      and refused if it holds a control, zero-width or bidi character (§3.13 #11's
      rule), or if its key is empty: names show in the picker's options, where nothing
      isolates them. 1–40 characters, counted in code points. "All time", in any case or
      width, is refused: it is the picker's own option (added after S11's review).
    - A name a season already has is refused with 409, compared as display names are
      (case, width and composed form folded): each season in the picker needs its own,
      and a form posted twice must not start two seasons, the first left empty.
    - Starting a season is audited (`season.start`, target `season:<id>`); the log shows
      the season's name.
    - One season can start per UTC day, league-wide (`seasons` in `rate_limits`, counted
      only when a start succeeds, failing closed if the clock goes back, as the daily
      game cap does). The next start that day gets 429, "A season has started today
      already. Start the next after midnight UTC." Added after S11's security review: a
      season can't be undone, and each one adds a row to every pass and an option to
      every picker for good.
    - The admin page lists the seasons, newest first, with when each started, and the
      form. A season can't be renamed or undone.

### 3.8 UI and PWA

- Server-rendered HTML from Hono JSX, which escapes everything. `dangerouslySetInnerHTML`
  and raw HTML are banned.
- Plain forms with POST-redirect-GET. One small script, `public/app.js` (`// @ts-check`),
  handles the WebAuthn ceremonies, the invite fragment, the offline banner, and
  `navigator.setAppBadge`. There is no inline script.
- **Pages:**
  - public: `/setup`, `/signin`, `/invite`;
  - members: `/` (home: "Waiting for you" list, your open games, recent results, a
    "Record a game" button), `/games/new`, `/games/:id` (detail with
    confirm/reject/edit/withdraw/void as permitted), `/games/:id/edit`,
    - Added in S8 (2026-12-20): recent results are the league's last 10 confirmed games,
      newest first by id. Ids follow the order games were recorded, so `games_status`
      serves them without a sort. Every line in the home page's lists links to
      `/games/:id`, and a disputed open game says who disputed it.
    `/standings?season=`, `/players` (the player list; added in S4),
    `/players/:id?season=`;
    - Added in S11 (2026-12-22): every player name in the standings and pairs tables, and
      in a player page's partners and opponents, links to that player's page in the
      period shown (`/players/:id?season=<id or all>`). The current season is linked by
      its id, so a link keeps its season once a newer one starts.
  - admins: `/admin` (players & invites, rules, seasons, audit log, export). Added in S5:
    `/admin/audit` (the audit log, 50 entries a page, newest first) and
    `/admin/players/:id/remove` (a confirmation page with the anonymize box, since
    removal can't be undone). Also in S5 (2026-12-19): `/admin` lists removed players
    who still have their names, and `/admin/players/:id/anonymize` confirms anonymizing
    one of them, which can't be undone either.
- The nav bar on every member page shows the count of games waiting for you. The app
  sets the app badge to the same number.
- **Service worker (`public/sw.js`):**
  - It precaches the shell (CSS, JS, icons, offline page).
  - Member GET navigations are network-first. The response is cached, and the cached
    copy is served offline with an "Offline — showing data as of <time>" banner.
  - It never caches `/setup`, `/invite`, `/signin`, `/admin/export` or non-GET
    requests.
  - Forms with a write action are disabled with "Needs a connection" while
    `navigator.onLine` is false.
  - Sign-out clears every cache (`caches.delete`) before redirecting.
- If the page is not a secure context (`!window.isSecureContext`), auth pages show
  "Passkeys need HTTPS" and link to the Docker HTTPS recipes.

### 3.9 Export and import (`src/export/`)

- **Export.** `GET /admin/export` (admin) returns
  `beerdie-export-<date>.json` with `Content-Disposition: attachment`:
  `{ format: "beerdie-export", version: 1, exported_at, players, rules, seasons, games,
  game_players, confirmations, audit_log }`.
  - Players are exported without `webauthn_user_id`.
  - Passkeys, sessions, invites, challenges, rate limits, `meta`, `setup_tokens` (added
    in S5, 2026-12-19), `stats_cache` (added in S9, 2026-12-21: derived from the games),
    `history_cache` (added after S10, 2026-12-22: derived the same way) and
    `schema_migrations` are never exported.
  - Settled in S14 (2026-12-23):
    - Each table's columns are named one by one in `src/export/export.ts`
      (`EXPORTED_TABLES`): every column but `players.webauthn_user_id`. A column a later
      migration adds stays out of the file until it is named there.
    - Rows go out as stored, ordered by key. `audit_log.detail` stays its JSON text, and
      `exported_at` is the DO clock's ms. The date in the file name is UTC.
    - Expiry runs first, as on every read of games, so the file shows the games as any
      page would.
    - The response is `Cache-Control: private, no-store`: the file holds every player's
      name and results.
    - At most 3 exports per UTC day, league-wide (§3.13 #21; decided with the user,
      2026-12-23). Each one reads the whole history. The 4th gets 429 on the admin page.
    - An export writes no audit row (decided with the user, 2026-12-23).
    - A request that another site opened, or a prefetch, gets 403 "Open the export from
      the admin page." (added after S14's security review). That means `Sec-Fetch-Site`
      other than `same-origin` or `none`, or `prefetch` in `Sec-Purpose` or `Purpose`.
      The session cookie is `SameSite=Lax`, so another site's navigation would carry it.
      Each one would download the league and use up one of the day's exports. A client
      that sends no fetch metadata is let through.
- **Import.** Allowed only during `/setup` on an instance with no players, after the
  `SETUP_TOKEN` check.
  - The upload must be ≤ 5 MB with `format` and `version` exactly as expected (a newer
    version is refused).
  - Every row is validated: types, enums, ranges, and referential integrity (every FK
    resolves, game players are 4 distinct with 2 per team, confirmation revisions are
    ≤ the game's revision).
    - Added after S6 (2026-12-19): also the game lifecycle that migration 8 enforces. A
      game has `confirmed_at` exactly when it is confirmed or voided. A voided game has
      who voided it, when, and a reason. A disputed game has who disputed it. Reasons
      are at most 200 characters. Each confirmation is by one of the game's players.
    - Added after S10 (2026-12-22): every timestamp is a whole number of ms from 0 to
      the import time, except a game's `expires_at`, which is its `updated_at` + 7 days
      as the app writes it. A JS `Date` holds no time past 8.64e15 ms, and a page that
      formats one gets a 500 (S15's note).
    - Added after S11 (2026-12-22): seasons as `startSeason` writes them. Each name is
      as `parseSeasonName` would store it, so never "All time", and no two names share
      a `displayNameKey`. The file has at least one season: the latest is the current
      one, and with none every stats page is a 500. Each `season:<id>` audit target
      names a season in the file (S15's note).
  - Everything is inserted in one transaction, keeping the original ids.
  - The importer then picks which imported active player they are. That player is made
    admin and registers a passkey. Every other player has no passkey until an admin
    sends them a `reenroll` invite.
  - Pending games keep their timestamps and may expire immediately. This is expected.
  - Settled in S15 (2026-12-23):
    - The setup page has a second form, "Start from an export": the token, the file, and
      the importer's display name. They name themselves as in recovery (§3.4), matched on
      `display_name_key` among the file's active players.
    - Two steps, as for setup: `POST /setup/import/options` (`{ token, displayName,
      file }`) and `POST /setup/import/register` (`{ credential, file }`). `public/app.js`
      reads the file on the device and posts it parsed, with both steps. The server keeps
      nothing between them (a DO SQLite row holds about 2 MB). So the challenge holds the
      SHA-256 of the file the first step checked, and the second step must send the same
      file ("the export changed since the first step") and is checked again. Neither
      setup form takes a challenge the other started. The second step weighs and hashes
      the file, then finds its challenge and compares the hash, and only then checks the
      file again, so only the token's holder can have the server check one.
    - The 5 MB is the file as the export wrote it: the parsed file, serialized again,
      gives the same bytes. Those two routes take a request of 5 MB + 16 KB; every other
      route keeps 16 KB (each route applies its own limit, `mountRoutes`).
    - Setup's states hold: closed is 404, a weak token 503, and recovery 409 ("This
      league already has players"). The transaction that writes checks again that setup
      is open (404) and that there are no players (409).
    - At most 90,000 rows written (§3.13 #22; decided with the user). The import counts
      the rows it would write before writing any, and refuses a file over that, with a
      message. A confirmed game writes 23 (the game 3, its four players 3 each, its four
      confirmations 2 each), so the limit falls at about 3,900 confirmed games, about
      3.4 MB. Without it, a larger import would fail partway on the free plan, take the
      rest of the day's writes with it, and fail again the next day.
      - The count includes what the first reads after the import write (added after
        S15's security review): 3 per open game, which a member page expires once its
        week is up, and the first pass over the games, 2 per period (all time and each
        season) and 1 per player with a confirmed game.
    - At most 100 seasons (§3.13 #23; added after S15's security review). Each season
      adds a row to every pass over the games and an option to every picker, for good,
      which is why the app starts at most one a day. A file's times can be anything up to
      the import, so that daily limit can't bound it.
    - Beyond the checks above, a file is refused unless it is as the app writes it, so
      nothing a page or a query relies on is broken:
      - display names as `parseDisplayName` stores them, but an anonymized player's
        exactly as anonymizing writes it: "Former player N", N the player's id, with or
        without a " (k)" suffix, k from 2 and a safe integer. That can run past 24
        characters, but not far. Keys as `displayNameKey` gives them and distinct,
        `removed_at` set exactly when removed, no removed admin, and only removed players
        anonymized. At least one active player.
      - rules as `validateRules` accepts and the app stores them; at least one row.
      - dispute columns only on disputed, withdrawn or expired games, a dispute reason
        only with `dispute_by`, the submitter among the game's players, and at most 10
        open games per submitter (`OPEN_GAME_CAP`, which bounds what every member page
        reads).
      - none of an anonymized player's own words, since anonymizing can't run on them
        again: no dispute reason where they are `dispute_by`, and the placeholder void
        reason where they are `voided_by`.
      - audit actions the app records, each target of the kind its action names, an
        actor exactly when the action isn't `admin.recover`, and `detail` byte for byte
        as `recordAudit` writes it: `{"anonymized":true}` or `{"anonymized":false}` for
        `player.remove`, `{}` for every other action.
    - Every player gets a new random user handle; the importer gets the one their
      passkey was made with. Setup writes no audit row for an import, so an export of
      the result is the file again. Nothing records who became admin by importing; the
      user accepted that after S15's security review raised it (2026-12-23).
    - Invites aren't exported, so the imported league's first new invite takes id 1
      again. The audit page names an invite only for an entry no older than the invite.
      That holds for every entry the app writes (an `invite.create` row is written with
      its invite, at the same time), so the file's `invite:<id>` entries show as they
      are.

### 3.10 Distribution and updates

- **Cloudflare.**
  - The README has a "Deploy to Cloudflare" button. The Deploy flow clones the repo
    into the league's own Git account as a new repo, not a fork, and provisions the DO
    from `wrangler.jsonc`, whose `migrations` include `new_sqlite_classes: ["League"]`.
  - It prompts for the secret named in `.dev.vars.example` (`SETUP_TOKEN=`; name only).
  - To update, follow `docs/self-hosting.md`, which moves the copy from release tag to
    release tag (the same `vX.Y.Z` the Docker image carries), never to `main` as it is.
    The steps are `git remote add upstream …` once, then for each update
    `git fetch upstream --tags`, `git merge --ff-only vX.Y.Z` and `git push`, after an
    export. Workers Builds then redeploys. A fast-forward can't go back, so naming an older
    release changes nothing. Changed at the user's request, 2026-12-23: S16 had first
    written the steps with `main`.
  - The Deploy flow's copy shares no history with this repo, so the first update resets
    it once (`git reset --hard vX.Y.Z`, `git push --force-with-lease origin main`, after
    an export). Confirmed on the manual Deploy run (2026-12-27 to 2026-12-28; the
    Verification report's §6 Manual).
    - The copy is `main` as it was that day, so the reset goes to a release published
      after it. An older one could find the database newer than itself and refuse to
      serve; if none is newer yet, the league waits.
    - The reset is safe, as Cloudflare documents. Confirmed 2026-12-28: every build
      warns "Failed to match Worker name… Overriding using the CI provided Worker name"
      and deploys to the connected Worker, and `--phase health` gave the same
      `instanceId` and `schemaVersion` before and after. The log says Cloudflare "will
      attempt to open a pull request" to rename the Worker in the copy. None had opened
      by 2026-12-31. `docs/self-hosting.md` says to close one unmerged, since a merged
      one stops the next `--ff-only`: then the league resets again.
    - Decided with the user in S16 (2026-12-23).
  - Found on the manual Deploy run, and handled in `docs/self-hosting.md` (2026-12-31,
    with the user):
    - The copy has the rest of `.github/` but not `.github/workflows/`, so the first
      reset adds `release.yml`. Its jobs run only in this repository (the release
      workflow, below). GitHub refuses that push without the `workflow` scope. The docs
      give `gh auth refresh -s workflow`, then `-r workflow` to drop the scope once the
      push is done. They also say to turn off Actions in the copy.
    - Dependabot's config comes with the copy, and it opens pull requests there. The
      reset's force push closed the first ones. The docs say to close them unmerged.
      Whether more come with Actions off is open until 2027-01-04.
    - The Deploy flow turns on **Enable Preview Builds**. The docs say to clear it right
      after the deploy, before setup (§4, trust boundary 7).
    - The workers.dev address stays on after a custom domain is added, and redirects to
      it. A deploy turns it back on if it was turned off in the dashboard.
    - Workers Builds runs Node 24 and npm 10, not the Node 26 and npm 11 the repo uses.
      The build works, with an `EBADENGINE` warning the docs call expected. A trial of
      `NODE_VERSION=26` runs with the v0.1.1 upgrade and decides on a `.node-version`.
    - `wrangler.jsonc` sets `workers_dev: true` and `preview_urls: false`, so deploys
      don't warn that they're unset. Neither changes behaviour. workers.dev was on by
      default. A Worker with a Durable Object never gets Version URLs, and workers.dev
      Preview URLs are now off.
    - Open question: Cloudflare doesn't document whether a deploy with no `routes` keeps
      a custom domain added in the dashboard. It wasn't tried, as the test account has
      no zone. The docs say to check the domain after each update and add it again if
      it's gone. Data and passkeys are kept either way.
- **Docker.**
  - `docker-compose.yml` runs `ghcr.io/<owner>/beerdie-app:<version>` with the `/data`
    volume and the `SETUP_TOKEN` and `PUBLIC_ORIGIN` env vars.
  - To update, bump the tag and run `docker compose up -d`.
  - The image runs workerd as a non-root user (verified in S1 against the upstream
    image). Since S16 the Dockerfile states it (`USER 65532:65532`), and `verify.sh`
    checks it in the running container.
- **HTTPS for Docker** is brought by the league, never bundled. `docs/self-hosting.md`
  has tested recipes for Cloudflare Tunnel, Caddy, and Tailscale Serve.
  - Each recipe forwards the original `Host` header, and says how that proxy does it.
  - Host pinning (§3.4) redirects any other host to `PUBLIC_ORIGIN`. So a proxy that
    rewrites `Host` (nginx's `proxy_pass` does by default) sends every request into a
    redirect loop.
- **Release workflow.** It lives at `.github/workflows/release.yml`. Claude cannot write
  `.github/workflows/`, so it was drafted at `docs/ci/release.yml`; the user reviewed it
  and moved it in on 2026-12-23. Later changes go the same way: a draft in `docs/ci/`, or
  a person's edit.
  - Trigger: a `v*` tag push. Each job carries
    `if: github.repository == 'beerdie-app/beerdie-app'`, so a tag in a league's copy or
    a fork runs nothing (added 2026-12-31, from the manual Deploy run; drafted in
    `docs/ci/` and moved in by the user).
  - The GHCR package must be public, so leagues pull without signing in. GHCR created
    it private, and the organization didn't allow public packages. The user allowed them
    and made the package public by hand once, on 2026-12-27, after the first release.
    The workflow's header says so.
  - Steps: `npm ci`, the tests, the bundle build, then a buildx multi-arch
    (amd64/arm64) image pushed to GHCR. Last, the image's SLSA build provenance is signed
    (added 2026-12-23, at the user's request).
  - It follows `.claude/rules/ci.md`: actions pinned by SHA, `permissions: {}` at the
    top level, `packages: write` only on the publish job, `persist-credentials: false`,
    the base image pinned by digest, and `zizmor` clean.
  - Signing:
    - A third job, `attest`, signs the pushed digest with `actions/attest`, keyless,
      through Sigstore's public-good instance. The attestation is stored with the
      repository, not in the registry, so the job needs no `packages: write`.
    - Its `id-token: write` gets the signing certificate in the workflow's name. The rule
      in `ci.md` was amended (2026-12-23, at the user's request) to allow that, on a job
      whose only step is `actions/attest`. So the token never reaches a job that runs
      `docker buildx` on a downloaded artifact.
    - A Docker league checks an image with `gh attestation verify` before pinning its
      digest (`docs/self-hosting.md`). The check covers this repository, the release
      workflow, the release tag, and GitHub's own runners.
    - It proves where an image came from, not that the tag was meant: the tag ruleset in
      the workflow's header still matters. Cloudflare leagues build from the tag
      themselves, so it doesn't apply to them.
  - Drafted in S16 with GitHub's own actions only. The publish job runs no npm code: it
    takes the bundle as an artifact, then plain `docker buildx` with BuildKit pinned by
    digest. It needs no QEMU, since the Dockerfile runs nothing.
- **Dependabot.** Add the `npm` and `docker` ecosystems with `cooldown: default-days: 7`.

### 3.11 Files and interfaces

```
package.json, package-lock.json, tsconfig.json, biome.json, vitest.config.ts
wrangler.jsonc                 # DO binding LEAGUE → class League, sqlite migration, build.command
.dev.vars.example              # SETUP_TOKEN=   (name only)
Dockerfile, docker/config.capnp, docker-compose.yml
docker/compose.scratch.yml     # throwaway test instances: own image name, no restart
src/index.ts                   # Worker entry: assets + forward to DO
src/league.ts                  # League DO: migrations, clock, Hono app
src/config.ts                  # SETUP_TOKEN, PUBLIC_ORIGIN and RUNTIME, read once
src/db/{migrations,migrate,meta}.ts
src/http/routes.ts             # route table with access levels; its guard checks the session
src/http/middleware.ts         # host pinning, Origin check, config error, body limit, headers, logs
src/http/{context,form}.ts
src/assets.ts                  # serves src/generated/assets.ts
src/auth/{cbor,webauthn,session,setup,signin,invites,rate-limit}.ts, src/auth/routes.tsx
src/players.ts                 # display names
src/seasons.ts                 # the current season, the picker's periods, season names
src/games/{validate,service}.ts, src/games/routes.tsx
src/stats/{elo,standings,player}.ts   # standings.ts keeps the pass (stats_cache, history_cache)
src/admin/{access,audit,games,players,rules,seasons}.ts, src/admin/routes.tsx   # games.ts: the void (S12)
src/views/*.tsx, src/views/time.ts
src/export/export.ts           # the export (S14)
src/export/import.ts           # the import's checks and writes (S15)
src/generated/assets.ts        # build output, gitignored
public/app.js                  # the passkey ceremonies, offline banner and forms, badge (no inline script)
public/{sw.js,sw-policy.js}    # the service worker and its cache policy (pure; added in S13)
public/{manifest.webmanifest,offline.html,icons/}
public/styles.css              # planned; no slice names it yet
scripts/{build-assets.mjs,e2e.mjs,browser-test.sh}
scripts/build-icons.mjs        # draws public/icons/, run by hand (added in S13)
scripts/verify.sh              # npm run verify (§6)
test/helpers/soft-authenticator.ts   # WebCrypto authenticator: makes "none" attestations and assertions
test/helpers/{league,games,headers,schema,import}.ts
test/**/*.test.ts
test/browser/{smoke,recovery,import}.spec.ts, device.ts, playwright.config.ts, tsconfig.json   # Chromium smoke test (Node); recovery.spec.ts added in S5, import.spec.ts in S15
docs/self-hosting.md           # Cloudflare and Docker: setup, updates, recovery, HTTPS recipes, PWA checklist
.github/workflows/release.yml  # release workflow (drafted in docs/ci/, moved in by the user, 2026-12-23)
README.md                      # the Deploy button
```

A file marked "planned" doesn't exist yet (map brought up to date in S16, 2026-12-23).

**Dependencies.**

- Runtime: `hono` only, which has 0 dependencies of its own.
- `hono` stays on 4.x for now. Dependabot ignores 5.x (set with a comment on #7,
  2026-12-18, so it isn't in `.github/dependabot.yml`); 4.x releases still come as PRs.
  Upstream gives v4 security fixes only, until the end of April 2027
  ([honojs/hono#5707](https://github.com/honojs/hono/issues/5707)), so the move to 5.x
  has to land before then.
- Dev: `typescript`, `wrangler`, `vitest`, `@cloudflare/vitest-plugin`,
  `@biomejs/biome`, `@playwright/test`.
- `@playwright/test` was added in S3 (2026-12-18) for the browser smoke test.
  - It brings `playwright` and `playwright-core`: three packages, no install scripts.
  - It is pinned exactly, to the release of the `mcr.microsoft.com/playwright` image
    that `scripts/browser-test.sh` pins by digest. The browsers come from that image,
    never from `npx playwright install`, so no unpinned download sits outside npm's
    cooldown and audit.
  - The script refuses to run when the two versions differ; bump them together.
- `@cloudflare/vitest-plugin` replaced `@cloudflare/vitest-pool-workers` at kickoff
  (2026-12-17): npm marks the old name deprecated ("renamed … will not receive future
  updates"), and its 0.23.0 pins transitive dependencies with 7 high-severity advisories.
  The plugin comes from the same `cloudflare/workers-sdk` repo and audits clean.
- `vitest` is on 5.x (moved from 4.x on 2026-12-17, after the suite passed on 5.1.2).
  The plugin accepts `vitest ^4.1.0 || ^5.0.0`.
- The toolchain is Node 26 LTS with its bundled npm 11. CI's setup-node uses the same
  major, so local and CI lockfiles agree.
- Each is checked with the dependency rules (registry name, age, maintainers,
  `npm audit`) before it is added.

### 3.12 Alternatives rejected

| Alternative | Why rejected |
| --- | --- |
| D1 | Not available in standalone workerd; we'd need a shim, so not the same bundle. |
| Workers KV | Eventually consistent; 1k writes/day on the free plan. |
| Magic-link email | Needs a third-party mail API key per league; not one click. |
| Invite-link-as-session, PINs | A forwarded link or a watched PIN lets someone confirm for another player. |
| First visitor claims admin | Takeover race on a guessable `workers.dev` URL. |
| Logging a setup code | Clunky to find in Cloudflare's dashboard logs. |
| `@simplewebauthn/server` | 10 transitive packages (ASN.1/X.509) we don't need with `none` attestation. |
| Web Push | Hand-written RFC 8291 or a dependency; iOS only delivers to installed PWAs. Deferred. |
| QR handoff at the table | Not chosen. |
| Admin force-confirm | Breaks "all four confirmed". |
| Reject voids the game | The reject → edit flow was chosen for friendlier fixes. |
| Win % ranking | Rewards whoever partners the strongest player. |
| Per-league ranking choice | Two ranking systems to build and test. |
| Fixed registered teams | Pairs are inferred instead. |
| Offline submission queue | Duplicate and conflict handling; no Background Sync on iOS. |
| Bundled Caddy / cloudflared | Doesn't help LAN/CGNAT setups (Caddy); ties Docker leagues back to Cloudflare (cloudflared). |
| Build-from-source-only Docker | Not chosen: the published image is easier to update. |
| Tarball + stock image | Not chosen: the published image is easier to update. |
| A full Playwright suite | The soft authenticator covers the API flows faster. Kept to a Chromium smoke test instead (changed in S3, 2026-12-18): S3's sign-out form failed in browsers while every API test passed, because the tests add the `Origin` header themselves. The npm cost turned out to be three packages; the browsers come from a pinned image. |
| ESLint + Prettier | Hundreds of transitive packages; Biome instead. |

### 3.13 Defaults chosen without asking (review these)

1. The submitter must be one of the four players.
2. At most 10 open games per submitter.
3. Open games expire 7 days after their last submit or edit. A reject doesn't extend
   that.
4. The submitter can withdraw their own open game.
5. A confirm must match the game's current `revision`, or it gets 409.
6. Sessions last 90 days, sliding, and the cookie is `SameSite=Lax` (`Strict` would
   drop the cookie when someone taps a link from a chat app). A player's live sessions
   have no cap (S3, 2026-12-18):
   - A cap would sign real players out of their oldest devices.
   - A member who scripts sign-ins only grows storage: the expiry index keeps other
     sign-ins fast, and every row carries their player ID.
   - Removing that member revokes their sessions.
   - Revisit if the league ever admits strangers.
7. Elo starts at 1000 with K = 32. A team's rating is the mean of its two players, and
   both players gain or lose the same amount.
8. Pairs appear in the pairs table after 3 games together.
9. Default rules: target 7, win by 2, sinks are tally only.
10. `played_at` is the time of the first submission; edits keep it.
11. Display names (tightened in S4, 2026-12-18):
    - **Normalized:** trimmed, NFC, and runs of whitespace inside collapsed to one space.
    - **Length:** 1–24 characters after that.
    - **Rejected characters:** anything in Unicode category C: control, format
      (zero-width and bidi marks), surrogate, private use, unassigned. This also
      rejects emoji joined with a zero-width joiner; single emoji are fine.
      - Also rejected since S4, because they show nothing either: the other
        default-ignorable code points (Hangul fillers, the combining grapheme joiner,
        variation selectors), except the emoji variation selectors U+FE0E and U+FE0F,
        and the blank braille pattern U+2800.
    - **Uniqueness:** checked on `display_name_key`: the name NFKC-normalized, emoji
      variation selectors removed, lowercased, NFKC-normalized again, then whitespace
      collapsed and trimmed. Names that differ only in case (non-ASCII too), width,
      composed form or an emoji variation selector are duplicates. A name whose key is
      empty is rejected. An open invite reserves its name.
      - The first NFKC was added in S4: lowercasing first missed compatibility capitals
        that have no lowercase form, so `𝐀da` and `Ada` got different keys.
    - **Not caught:** look-alikes across scripts, such as Cyrillic "А" and Latin "A".
12. Using a `reenroll` invite revokes the player's old passkeys and sessions.
13. User verification is required on every passkey ceremony.
14. The origin is pinned from `PUBLIC_ORIGIN`, otherwise from the first successful
    `/setup`.
15. `SETUP_TOKEN` must be at least 32 characters, at least 8 of them different. Wrong
    tokens: 429 after 5 in 15 minutes globally, but the correct token is always
    accepted. Failed invite redemptions: 429 after 20 in 15 minutes globally, but a
    valid invite is always accepted.
16. Invites last 7 days; WebAuthn challenges 5 minutes.
17. Imports are capped at 5 MB and allowed only on a fresh instance.
18. Removed players stay in history. Anonymizing renames them to "Former player N",
    where N is the player's id.
    - Names of that form (a `display_name_key` of `former player ` and then ASCII
      digits) are reserved: setup and invites reject them, so an anonymized name can't
      collide with a player's or an open invite's (added after S4, 2026-12-19).
    - A player or open invite that took such a name before the rule doesn't make
      anonymizing fail: it adds the first free suffix, as in "Former player 3 (2)".
    - Anonymizing also rewrites the old name in the new-player invites that carried it
      (matched by key; none can be open), so it survives nowhere (S5, 2026-12-19).
    - Removal, anonymized or not, also clears `is_admin`; passkeys stay, and sign-in
      rejects them by the player's status.
    - A player removed without anonymizing can be anonymized later, with the same
      effect (audited as `player.anonymize`). An active player can't: removing them is
      how they are anonymized (S5, 2026-12-19).
19. The last admin can't be demoted or removed.
20. At most 10 games voided per UTC day, league-wide (S12, 2026-12-22; §3.5). Enough to
    clear a batch of duplicates in a day; each void costs about one pass over the
    games.
21. At most 3 exports per UTC day, league-wide (S14, 2026-12-23, decided with the user;
    §3.9). Each export reads every player, game, game player, confirmation and audit row.
    Without a cap, a scripted admin session could use up the free plan's daily rows read
    and stop every query in the league until midnight UTC. It's counted in `rate_limits`
    (`exports`), and only when an export succeeds.
22. An import writes at most 90,000 rows (S15, 2026-12-23, decided with the user; §3.9).
    The free plan stops every write for the rest of the UTC day at 100,000, so a larger
    import would fail partway, and fail again each day. The count includes the first
    reads' writes (§3.9); the rest is for setup's own rows and the day's games. That's
    about 3,900 confirmed games, which comes before the 5 MB cap (#17).
23. An import takes at most 100 seasons (S15, 2026-12-23, from its security review; §3.9;
    confirmed by the user the same day). At 100, a pass over the games keeps
    101 periods, about 200 rows written, or ten games' worth. A league that starts a
    season a term would take decades to reach it.

## 4. Security & privacy

**Data stored.**

- Display names (nicknames recommended in the UI).
- Game results, with per-player points and sinks.
- Passkey credential IDs, public keys and sign counts.
- Random WebAuthn user handles.
- SHA-256 hashes of session, invite and setup tokens.
- Session timestamps.
- The audit log: actor, action, target, time.

**Never stored:** email, phone, IP address, user agent, biometrics (they never leave the
device), plaintext tokens.

**Trust boundaries.**

1. **Browser → Worker.** All input is untrusted. Each route validates its body with
   explicit parsers. Body limits: 16 KB for forms and JSON, 5 MB for imports.
2. **Worker → League DO.** An internal binding the internet can't reach directly. The
   DO performs every auth check itself; the Worker entry enforces nothing beyond
   serving assets.
3. **Hosting account → app.** `SETUP_TOKEN` and `PUBLIC_ORIGIN` come from secrets or
   env. Whoever controls the hosting account can always recover admin by rotating the
   token. This is the documented root of trust.
4. **Reverse proxy → workerd (Docker).** TLS ends outside the container. The app trusts
   the configured `PUBLIC_ORIGIN`, never `Host` or `X-Forwarded-*`.
5. **Export leaving the system.** The file holds names and results; admins only, sent as
   an attachment. It holds no credentials. The README warns that it's personal data.
6. **Import entering the system.** Untrusted JSON. Only after the `SETUP_TOKEN` check,
   only on an empty instance, with a strict schema and integrity validation, all in one
   transaction.
7. **Supply chain.**
   - The only runtime dependency is `hono`.
   - The `cloudflare/workerd` base image is pinned by digest.
   - npm uses `min-release-age=7`, with a 7-day Dependabot cooldown.
   - Actions are pinned by SHA in the drafted workflow.
   - Each released image's build provenance is signed (Sigstore, through
     `actions/attest`), and `docs/self-hosting.md` shows how to verify it before pinning
     the digest (§3.10; added 2026-12-23).
   - A Cloudflare league's own builds (added 2026-12-31, from the manual Deploy run):
     - The Deploy flow turns on Workers Builds' **Enable Preview Builds**, which builds
       every branch of the copy that isn't its production branch. Dependabot's branches
       are such branches.
     - Each build runs `npm ci` and the build command on the branch's code, in the
       container where the deploy and preview commands get the build's API token. The
       token Workers Builds makes has Workers Scripts, Workers KV and R2 edit for the
       whole account, and Workers Routes edit on every zone. On npm 10 the install
       scripts run (esbuild, workerd). So a bad dependency update on a branch could run
       next to a token that can change every Worker, KV namespace and R2 bucket in the
       account, not only the league's. The 7-day cooldown lowers this, but doesn't
       remove it. Cloudflare doesn't say whether the token reaches the install step. It's
       the same container, so assume it does.
     - A Preview itself exposes nothing. Previews "do not inherit production settings",
       and each is "configured with its own variables, secrets, and bindings", so it
       doesn't get `SETUP_TOKEN`. A Durable Object class in the same Worker gets "its own
       namespace and storage" in each Preview. The default preview command is
       `npx wrangler preview`, not `wrangler versions upload`. (Cloudflare's Worker
       Previews, Previews resources and Workers Builds configuration pages, read
       2026-12-31.)
     - Mitigation: `docs/self-hosting.md` tells a league, right after the deploy and
       before setup, to clear **Enable Preview Builds**, turn off Actions in the copy and
       close any Dependabot pull requests unmerged. A `.node-version` of 26 (npm 11 skips
       install scripts) wouldn't be enough on its own, because the branch's wrangler
       still runs.

**New attack surface and mitigations.**

| Surface | Mitigation |
| --- | --- |
| `/setup` | Needs a token of ≥ 32 characters with ≥ 8 different ones, compared as hashes in constant time; its strength, not a rate limit, defeats guessing. Wrong tokens are counted (429 after 5 in 15 minutes), but the correct token always works, so nobody can lock the owner out. Disabled once used; reopens only when the token is rotated. Refuses if the token is unset or weak. |
| Invite links | 256-bit tokens, hashed at rest, single-use, 7-day expiry, revocable. Carried in the URL fragment, which no `Referer` ever includes, and `Referrer-Policy: same-origin` keeps any `Referer` from leaving the site. Failed redemptions are counted (429 after 20 in 15 minutes), but a valid invite always works, so nobody can block new players. |
| Hand-written WebAuthn | Full checks as in §3.4. A negative test for every check. `security-reviewer` runs on S2 and S3. |
| Sessions | 256-bit tokens, hashed at rest, `__Host-` cookie with `HttpOnly`, `Secure` and `SameSite=Lax`. Revoked on removal, re-enroll and sign-out. |
| CSRF | The `Origin` header must equal the pinned origin on every unsafe method. |
| XSS | Hono JSX escaping, no raw HTML, and the CSP `default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`. |
| Clickjacking | `frame-ancestors 'none'`. |
| Other headers | `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, and a `Permissions-Policy` that disables camera, mic and geolocation. `same-origin`, not `no-referrer`: under `no-referrer` browsers send `Origin: null` with a plain form POST, so the CSRF check refused every form (sign-out first); changed in S3, 2026-12-18. |
| Authorization | Each route declares its access level, enforced and tested by walking the route table (§3.4). Participant, submitter and admin checks happen in the service layer, not only in the UI. |
| Host confusion | Requests to other hosts get a 308 redirect (GET) or a 403. |
| Abuse by a member | Open-game cap, a daily cap of 50 games recorded or edited per player (added after S10, 2026-12-22; §3.5), one season started per UTC day, league-wide (added in S11, 2026-12-22; §3.7), ten games voided per UTC day, league-wide (added in S12, 2026-12-22; §3.5), three exports per UTC day, league-wide (added in S14, 2026-12-23; §3.9), body limits, rate limits on setup and invites. Standings read the game history only after the confirmed games change, not on every view, so reloading them doesn't use up the daily rows-read quota; confirming games still costs one pass each (added in S9, §3.7). |
| Shared device | The service-worker cache holds member pages; sign-out clears every cache. Any page rendered without a session (sign-in, invite, setup, and the `/signin` a lapsed or revoked session lands on) clears the kept pages, and only pages the server marks `Cache-Control: private`, without `no-store`, are kept (added after S13's security review, 2026-12-23). |
| Downgrade | A database newer than the code gets 503, never a write. |

**Privacy.**

- Members only.
- `X-Robots-Tag: noindex, nofollow` on every response, and `robots.txt` allows every
  path, so a crawler fetches a page and reads that header.
  - Changed in Final (2026-12-26), decided with the user: `robots.txt` disallowed
    everything. A crawler that obeys that never fetches a page, so it never reads
    `noindex`, and Google can still list a blocked URL that a public page links to.
    Crawlers that obey `robots.txt` but not the header (archives, AI training) may now
    fetch the public pages, which name no league or player.
- Removing a player can anonymize their display name, at removal or later (S5,
  2026-12-19). Their results stay, so other players' standings stay correct.
  - Added in S14 (2026-12-23): anonymizing also removes the player's own words.
    - Their dispute reasons are cleared.
    - A void reason they wrote becomes "Removed when its author was anonymized.", since
      a voided game must keep one.
    - A name inside someone else's reason can't be found reliably, so it stays. The app
      doesn't promise to remove it.

**Logged.** One JSON line per request:
`{ method, route (pattern, e.g. /games/:id), status, ms, runtime }`.

Errors log `{ route, name }`. A Hono `HTTPException` returns its own response and is not
logged as an error.

**Redacted (never logged):** request bodies, headers, cookies, query strings, setup,
invite and session tokens, WebAuthn challenges, credentials and client data, display
names, error messages. V8 copies part of the input into parse errors (`JSON.parse`,
`new URL`), so a message can carry a body or a token.

Admin actions go to `audit_log` in the database, not to the console. Decided after S6
(2026-12-19):
- Only two other entries go there: a recovery and the use of a re-enroll link. Both
  replace a player's credentials, and no admin makes either.
- Players' own game actions (submit, confirm, reject, edit, withdraw) and expiry are not
  audited. The `games`, `game_players` and `confirmations` rows are their record.
- A void is an admin action, so it is audited.

## 5. Test plan

Tests run in the Workers runtime with `@cloudflare/vitest-plugin` against a real
DO SQLite database. The clock is injected. Passkeys use `test/helpers/soft-authenticator.ts`.
Nothing is mocked except the clock. The browser smoke test (below) runs Chromium against a
real container instead.

**Runtime and storage**

- Migrations apply in order to an empty database and record each version in
  `schema_migrations`.
- Re-running migrations on an up-to-date database changes nothing.
- A database with a newer version in `schema_migrations` gets 503 on every DO route;
  static assets are still served.
- `/health` returns `ok`, `schemaVersion` and `instanceId`.
- `docker/config.capnp` and `wrangler.jsonc` declare the same compatibility date.
- Static assets are served with the correct content type and an ETag, and a matching
  `If-None-Match` gets 304.
- Every response carries the CSP, `nosniff`, `Referrer-Policy: same-origin` and `noindex`
  headers.
- A request log line contains the route pattern, not the raw path, query or body.
- Added in Final (2026-12-25): `robots.txt` is served as a static asset. Since 2026-12-26
  it allows every path rather than disallowing every crawler (§4 "Privacy").
- Added 2026-12-31, from the §6 manual run (§3.10):
  - `wrangler.jsonc` sets `workers_dev` to `true` and `preview_urls` to `false`
    (`test/config.test.ts`);
  - every job of the release workflow carries the repository guard;
  - `docs/self-hosting.md`'s Cloudflare steps tell a league to clear **Enable Preview
    Builds** before setup, say the build token can change every Worker in the account, say
    to turn off Actions, and call `EBADENGINE` expected. Its updating steps add
    `release.yml`, give `gh auth refresh -s workflow` and then `-r workflow`. They expect
    the "Failed to match Worker name" warning, say a merged pull request stops
    `--ff-only`, and say to check a custom domain after each update
    (`test/distribution.test.ts`).

**Setup and recovery**

- Setup refuses when `SETUP_TOKEN` is unset, shorter than 32 characters, or has fewer
  than 8 different characters.
- A wrong token gets 403. The sixth failure within 15 minutes gets 429. The window
  resets after 15 minutes.
- The correct token still completes setup while the failure limit holds.
- The correct token plus passkey registration creates an admin, Season 1, default rules,
  and a session.
- `/setup` gets 404 after setup while the token is unchanged.
- A rotated token reopens setup once. The chosen player becomes admin and their old
  passkeys and sessions stop working.
- Without `PUBLIC_ORIGIN`, the origin is pinned from the setup request. A request to
  another host gets 308 (GET) or 403 (POST).
- Docker mode with `PUBLIC_ORIGIN` unset, and with it set to `""`, serves the
  configuration-error page.

**WebAuthn (each case is a separate test)**

- Registration and authentication succeed with ES256 and with RS256.
- Rejected:
  - wrong origin;
  - wrong `rpIdHash`;
  - wrong `type`;
  - unknown, expired or reused challenge;
  - UP flag missing;
  - UV flag missing;
  - unsupported alg (e.g. -8);
  - malformed CBOR (truncated, unsupported major type);
  - a bad signature;
  - an unknown credential;
  - a removed player's credential;
  - a sign-count regression when the stored count is above 0;
  - added in Final (2026-12-25): a passkey a re-enrollment replaced while its assertion
    was checked, though the new passkey took its row id.
- A zero sign count on both sides is accepted (synced passkeys).

**Sessions and authorization**

- An expired session redirects to `/signin`.
- Sign-out deletes the session server-side.
- A new session deletes the expired ones.
- Removing a player revokes their sessions immediately.
- A POST without `Origin`, or with a foreign `Origin`, gets 403.
- The route-table walk: anonymous requests reach only public routes, members get 403 on
  admin routes, and every route declares an access level.
- A display name containing `<script>` renders escaped.

**Invites and admin**

- A new-player invite enrolls a player and signs them in.
- Using the same invite twice fails the second time. An expired invite fails. A revoked
  invite fails.
- The 21st failed redemption within 15 minutes gets 429. A valid invite still works
  while the limit holds.
- The invite token appears in no log line (logs captured).
- A re-enroll invite revokes old passkeys and sessions; the old passkey can't sign in.
- Promote and demote work. Demoting or removing the last admin is refused.
- Remove with anonymize shows "Former player N" in standings; the history stays intact.
  Anonymizing a removed player later does the same (S5, 2026-12-19).
  A display name of that form is rejected, and anonymizing never collides with an
  existing or invited name.
- Added in S14 (2026-12-23): anonymizing clears the dispute reasons the player wrote, and
  puts the placeholder in place of their void reasons. Everyone else's reasons stay. The
  database allows that change to a voided game only once its author is anonymized, and
  still refuses any other change to a voided row, each column tried in turn.
- A display name that differs from an existing one only in case (non-ASCII too),
  width or composed form is rejected. So is one containing zero-width or bidi
  characters.
- Every admin action writes an audit row, including S4's invite create and revoke.

**Validation (table-driven, `validate.ts`)**

- Win by 2, target 7:
  - valid: 7–5, 7–0, 8–6, 12–10;
  - invalid: 7–6, 9–6, 6–4, 7–7, 100–5.
- Win by 1, target 7: 7–6 is valid; 8–6 is invalid; 8–7 is invalid (7–7 is
  unreachable).
- Win by 2, target 1: 2–0 is valid.
- Points mode, N = 3, win by 2, target 7:
  - a player with 2 points and 1 sink is invalid;
  - 9–5 with a sink on the winning team is valid;
  - 9–5 without a sink is invalid;
  - 10–5 with a sink is invalid.
- Ends-game mode:
  - 3–6 with one sink by team A is valid, and A is the winner;
  - 6–6 with one sink (win by 2) is valid;
  - 7–5 with a sink by the leader is invalid (already over);
  - one sink by each team is invalid;
  - two sinks by the same team are invalid;
  - no sinks falls back to the tally rule.
- Tally mode: sinks never affect validity.
- Per-player points that don't add up to the team score are invalid.
- These are invalid: a duplicate player, fewer than 4 players, a submitter who isn't a
  participant, a removed player.

**Lifecycle**

- Submit creates a pending game with the submitter confirmed.
- Confirmations 2 and 3 leave the game pending and out of standings. The 4th makes it
  confirmed and it appears in standings.
- Confirming twice is idempotent.
- A non-participant who tries to confirm gets 403.
- A confirm with a stale revision gets 409.
- Reject → disputed. A submitter edit clears every confirmation, increments the
  revision, and the others must confirm again.
- Only the submitter can edit or withdraw.
- A game is still pending at exactly `expires_at − 1 ms` and expired at `expires_at`.
- Confirming an expired game gets 409. So does confirming a withdrawn one.
- An 11th open game for the same submitter gets 429.
- Added after S10 (2026-12-22): the 51st game a player records or edits in a UTC day gets
  429 and writes nothing. A refused request (a form the rules refuse, a stale edit, the
  open-game cap) doesn't count, the cap is per player, it lifts at midnight UTC and not
  a millisecond before, and a clock turned back across midnight doesn't restart it.
- A rules change leaves a pending game with its old `rules_id`. Editing that game
  revalidates it against the new rules.
- An admin void needs a reason, removes the game from standings, and writes an audit
  row. Voiding a non-confirmed game gets 409.
  - Added in S12 (2026-12-22): a reason that shows nothing counts as none; members can't
    void (the route and the service); a voided game's page shows who voided it, when and
    why; the void form shows only to admins, on a confirmed game; the 11th void in a UTC
    day gets 429, refusals don't count, it lifts at midnight UTC and not a millisecond
    before, and a clock turned back across midnight doesn't restart it.

**Standings and stats**

- Elo is zero-sum per game. Between equal teams the ratings move by exactly ±16.
- Confirming game 2 before game 1 gives the same ratings as the reverse order.
- Voided, expired, withdrawn and pending games are excluded.
- The pairs table shows a pair only once it has 3 games, and treats (A,B) and (B,A) as
  the same pair.
- Partner and opponent tables are correct on a fixture.
- A season reset starts everyone at 1000 again.
- A game submitted in Season 1 and confirmed after Season 2 starts counts in Season 1.
- "All time" covers every season.
- Added in S11 (2026-12-22):
  - an edit after a new season starts keeps the game's season;
  - members can't start a season (the route and the service), and starting one inserts
    a row and an audit entry;
  - a name that is blank, over 40 characters, holds a control, zero-width or bidi
    character, or has an empty key gets 400, as does "All time", and one a season
    already has gets 409, the form keeping what was typed;
  - a second season in one UTC day gets 429 and writes nothing; a refused start doesn't
    count, the bound lifts at midnight UTC and not a millisecond before, and a clock
    turned back across midnight doesn't restart it;
  - the picker lists every season and "All time", the current season by default;
  - every player name links to the player's page in the period shown;
  - an unknown or malformed `?season=` is a 404 that reads no kept pass and writes
    nothing;
  - starting a season clears both caches (migration 11), by `INSERT OR REPLACE` too. The
    rows-read test switches
    between periods with no pass, and a new season costs one pass, which writes its
    empty row, then its views are kept;
  - the pinned pass spreads its games over two seasons.
- Standings for 5,000 confirmed games render within a fixed CPU budget (asserted
  timing, run with the injected clock).
- Added after S9's review (2026-12-21): a repeat view reads a bounded number of rows
  (counted with `rowsRead`), however long the history, and gives what a pass from scratch
  gives; so does a view after the DO is evicted. A confirmation, a void or a confirmed
  game written by an import makes the next page pass over the games again. Open-game
  changes don't.
- Added after S9's review (2026-12-21): the page shows the kept pass, and passes over the
  games again when the kept one carries another `TALLY_VERSION`, older or newer, or
  isn't what the pass writes. The pass's exact output for a fixed history, played out
  of id and confirmation order, is pinned to `TALLY_VERSION`.
- Added after S9's review (2026-12-21): the database refuses to change a confirmed or
  voided game's id or players, to change its row other than by a void, or to delete it,
  `INSERT OR REPLACE`, `UPDATE OR REPLACE` and the rowid aliases included. A closed game
  takes two players a side, a game becomes confirmed only with two a side (each side
  counted), no insert replaces a game, and a void that changes any other column is
  refused, each column tried in turn, as is any change to a voided game's void.
- Added in S10 (2026-12-21): a repeat view of every member and admin GET route reads a
  bounded number of rows, `/players/:id` included, and gives what a pass from scratch
  gives. A pass writes one row per player, and so does the clear a confirmation makes. A
  player's kept history that isn't what the pass writes for them is passed over again,
  and one the pass wrote from a time JS reads imprecisely is reused. A player's last 20
  games are read through `game_players_player`, with no scan or sort.

**PWA**

- `sw.js` is served with `Cache-Control: no-cache` and the right scope.
- The service worker's cache policy (a pure function) rejects `/setup`, `/invite`,
  `/signin`, `/admin/export` and non-GET requests, and accepts member navigations.
- The manifest is valid JSON with the required fields.
- Every member page shows the pending-count badge. Since Final (2026-12-25) the test walks
  every member GET in the route table, so a new page joins it.
- Browser cases (in `test/browser/`, see "Browser" below):
  - offline, a cached member page shows the "as of" banner;
  - write forms are disabled offline;
  - sign-out clears every cache;
  - Chrome reports the app installable.
- Added in S13 (2026-12-23):
  - The policy's tests, and those of the manifest and `sw.js`, are in `test/pwa.test.ts`.
    So are "the shell the service worker precaches is all served" and "member pages carry
    the offline banner with the time they were rendered".
  - "insecure context shows the passkeys-need-HTTPS page" is a browser case, with
    `isSecureContext` overridden by an init script. workerd has no DOM, and `localhost`
    is always secure. `test/pwa.test.ts` checks the hidden notice on the setup,
    recovery, sign-in and invite pages.
  - Another browser case, "the app badge shows the waiting count", records what `app.js`
    asks of the Badging API.
  - Added after S13's security review:
    - the browser case "a page without a session clears the kept pages";
    - in `test/pwa.test.ts`, "cache policy keeps only member pages, as the server marks
      them" and "public pages aren't marked private, so the worker never keeps them".
- A manual checklist (in `docs/self-hosting.md`) for what a browser test can't do:
  setup and sign-in with a real platform passkey (iCloud Keychain on iOS, Google
  Password Manager on Android), installing on a phone, the app badge where a browser
  supports one, iOS Safari, and the HTTPS warning over plain HTTP on a LAN address
  (`localhost` counts as secure, so the browser test can't reach it). The checklist
  itself is in S16's notes until S16 writes the doc (moved from S13's Done-when,
  2026-12-23).

**Export and import**

- The export contains every listed table, and no passkey, session, invite, challenge,
  `meta`, `setup_tokens`, `stats_cache` (added in S9, 2026-12-21), `history_cache`
  (added after S10, 2026-12-22) or `schema_migrations` fields, and no `webauthn_user_id`.
- Added in S14 (2026-12-23): only admins can export, in the route and in the service. The
  4th export in a UTC day gets 429, from any admin, and a new day starts a new count.
  The download is an attachment named for its UTC date, marked `private, no-store`.
- Added in Final (2026-12-25): the README warns that an export is personal data (§4,
  trust boundary 5).
- An export → fresh import → export round trip is equal apart from `exported_at`.
- Imported standings are identical, for All time and each season (added after S11,
  2026-12-22).
- Import is rejected when:
  - the instance already has players;
  - the file is over 5 MB;
  - the format or version is wrong;
  - the version is newer than supported;
  - a foreign key dangles;
  - a game has 3 players;
  - a confirmation's revision is above the game's revision;
  - an enum value is invalid;
  - added after S6 (2026-12-19): a game's columns contradict its status (a confirmation
    time on a pending game, a void without a reason);
  - added after S6 (2026-12-19): a confirmation is by a player who isn't in the game;
  - added after S8 (2026-12-20): a confirmed game lacks a player's confirmation at its
    revision, or a pending game has every player's;
  - added after S8 (2026-12-20): a dispute or void reason holds a bidi control, or
    isn't as `parseReason` would store it;
  - added after S10 (2026-12-22): a timestamp is past the import time, such as a game's
    `played_at`;
  - added after S11 (2026-12-22): a season name holds a bidi control or is "All time",
    two season names share a key, the file has no season, or a `season:<id>` audit
    target names no season in the file;
  - added after S12 (2026-12-22): a void reason is only invisible characters, or a
    `game:<id>` audit target names no game in the file;
  - added in S15 (2026-12-23): the import would write more than 90,000 rows; a rules row
    the app can't apply (`('points', NULL)`); an id that isn't a positive safe integer,
    or repeats; dispute columns on a game that isn't disputed, withdrawn or expired; a
    display name, player status or audit row not as the app writes them; a submitter
    with more than 10 open games; the file changed between the two steps;
  - added after S15's security review (2026-12-23): more than 100 seasons; an
    anonymized name other than the player's own "Former player N"; an anonymized
    player's dispute or void reason; an audit `detail` not byte for byte as the app
    writes it.
- A rejected import leaves the database empty (transaction rollback).
- Added in S15 (2026-12-23): the import writes the rows it counts, table by table, as
  `rowsWritten` measures them, and counts what the first reads after it write (expiry
  and the first pass). The second step finds its challenge before it checks the file.
  After an import, the audit log's old `invite:<id>` entries don't name new invites.
  Every POST route but the import's two refuses a body over 16 KB. The database refuses a `rules` row with points per sink
  missing, and any change to a `rules` row (update, delete, `INSERT OR REPLACE`, the rowid
  aliases).

**Browser (Chromium smoke test, `npm run test:browser`)**

What the API tests can't see, because they choose the headers themselves.
- **How it runs.** `scripts/browser-test.sh` starts a fresh container on a scratch
  volume with a throwaway `SETUP_TOKEN`, then runs Chromium from the pinned Playwright
  image. Chrome's virtual authenticator stands in for the device.
  - Then a recovery pass (added in S5, 2026-12-19): the container is recreated on the
    same volume with a new throwaway token, and `recovery.spec.ts` runs against the
    league the first pass set up.
  - Then an import pass (added in S15, 2026-12-23): a fresh volume and token, since an
    import needs an instance where setup hasn't run.
- **What it can't touch.**
  - The scratch instance is built under its own image name
    (`docker/compose.scratch.yml`), never the release tag.
  - The Playwright container mounts the checkout read-only, with only `test-results/`
    writable.
  - Failure output holds no page snapshot (`PLAYWRIGHT_NO_COPY_PROMPT`), because the
    snapshot would copy the typed setup token.
- **Shared check.** Every step fails on a console error or an uncaught exception: a CSP
  violation, a failed request, or an error in `app.js`.
- **Cases** (one page, in order):
  - setup registers a passkey and lands signed in, with the session cookie stored as
    `HttpOnly`, `Secure` and `SameSite=Lax`;
  - sign-out, a plain form post, carries the page's `Origin` (not `null`) and ends the
    session;
  - the passkey signs back in with no username;
  - added in Final (2026-12-25): an invite link and a re-enroll link leave no fragment in
    the URL once the page has read the token, which is still posted;
  - added in S5 (2026-12-19): promote, demote, the re-enroll link (and the new device
    using it), remove with anonymize, and remove without it then anonymize later, each
    a plain form post carrying the page's `Origin`;
  - added in S7 (2026-12-19): changing the league rules, a plain form post carrying the
    page's `Origin`; the admin page and the audit log show the new rules;
  - the recovery pass (S5, 2026-12-19): a new device recovers admin through the
    recovery form, both of its requests carrying the page's `Origin`; the audit log
    shows it, and `/setup` is 404 again;
  - added in S11 (2026-12-22): starting a season, a plain form post carrying the page's
    `Origin`; the admin page and the audit log show it, and the season picker, a plain
    GET form, switches `/standings` to "All time";
  - added in S12 (2026-12-22): voiding the 8–6 from its game page, a plain form post
    carrying the page's `Origin`. The page then reads "Voided <time> by Ada: <reason>"
    with no void button, All time is empty, and the audit log shows "voided game <id>".
    A refused reason isn't posted: Chromium logs the 400 as a console error, which the
    shared check fails on. `test/void.test.ts` covers it;
  - from S13, the PWA cases listed under "PWA" above;
  - added in S14 (2026-12-23): the admin downloads the export from the admin page's link.
    The request carries `Sec-Fetch-Site: same-origin`, the download is named for its
    date, and the file holds the season and the voided game from the steps before.
  - the import pass (added in S15, 2026-12-23), last, on a fresh volume with a new
    throwaway token (`import.spec.ts`): a file that isn't JSON is refused on the device;
    a small export, chosen in the "Start from an export" form, is posted parsed with both
    steps, each carrying the page's `Origin`; Ada lands signed in as admin, the game is
    in the standings, and `/setup` is 404.

## 6. Verification

**One command:**

```bash
npm run verify        # runs scripts/verify.sh
```

`scripts/verify.sh` exits non-zero on the first failure. It:

1. Runs `npm run lint && npm run typecheck && npm test && npm run test:browser`. The
   browser test starts and removes its own container, so it runs before step 3 claims
   port 8080. Then it runs zizmor on each workflow in `.github/workflows/` and each draft
   in `docs/ci/`, by name, since zizmor given a directory looks only in
   `.github/workflows/`. Only those files are mounted. It uses a pinned image, offline,
   with the pedantic persona (added in S16, 2026-12-23).
2. Builds the bundle with `wrangler deploy --dry-run --outdir dist`, then the image
   through `docker/compose.scratch.yml` (`beerdie-app:scratch`). Every container step
   runs as compose project `beerdie-verify`, so they run `docker-compose.yml` itself
   (changed in S16, 2026-12-23, from `docker build -t beerdie-app:verify .`).
3. Generates a throwaway `SETUP_TOKEN` (random per run, never a real credential). It
   starts the container on a fresh volume with
   `PUBLIC_ORIGIN=http://localhost:8080`, and checks it runs as a non-root uid:gid.
4. Runs `node scripts/e2e.mjs --base http://localhost:8080 --phase full --state <file>`
   (the state file carries `instanceId` and Ada's credential ID to later phases; added
   in S5, 2026-12-19. Against a loopback `--base` it also carries the four players'
   sessions, for step 5; added in S16, 2026-12-23):
   - setup as Ada (soft authenticator), then 3 invites; Bo, Cy and Di enroll;
   - Ada submits A(Ada, Bo) 7–5 B(Cy, Di). Bo and Cy confirm, and standings are still
     empty;
   - Di rejects, so the game is disputed. Ada edits it to 8–6, and Bo, Cy and Di
     confirm, so it is confirmed;
   - standings: Ada and Bo are 1016, Cy and Di are 984, and the pairs table is empty;
   - a stale-revision confirm gets 409; a non-participant confirm gets 403; an
     anonymous `/standings` redirects to `/signin`;
   - Ada starts Season 2: the default table is Season 2's, and empty, while All time
     and Season 1 are unchanged (added in S11, 2026-12-22);
   - an admin export contains no credential fields, and is saved to a temp file. It is
     taken after Season 2 starts, so it carries both seasons.
5. Restarts the container, then runs `--phase after-restart`: the sessions still work,
   `instanceId` is unchanged, and the standings are identical. That means All time and
   Season 1 as `full` left them, and the default still Season 2's empty table (added
   after S11, 2026-12-22).
6. Recreates the container on the same volume with a new throwaway `SETUP_TOKEN`, then
   runs `--phase recover` with the same state file: `instanceId` is unchanged, Ada
   recovers admin access with a new passkey, Ada's old passkey is refused, and `/setup`
   is 404 again. It runs after step 5 because recovery ends Ada's sessions (added in
   S5, 2026-12-19).
7. Starts a second container on a fresh volume and runs `--phase import` with the saved
   export: setup with import, pick Ada, and the standings are identical, compared as in
   step 5.
8. Starts `wrangler dev` on port 8787 on a fresh store and runs `--phase full` against
   it. Its token comes from a file (`--env-file`, which wins over a `.dev.vars` in the
   checkout), never from a command line. It fails unless wrangler's log names that file,
   and only that file, as where its secrets came from (added 2026-12-23).
9. Stops everything it started.

**Manual (once, before archiving):**

Run from 2026-12-27 to 2026-12-31. The results are in the Verification report's §6 Manual
table. The fast-forward waits for v0.1.1.

- Click the Deploy button on a test Cloudflare account. Run
  `node scripts/e2e.mjs --base https://<worker>.<sub>.workers.dev --phase full`
  yourself, entering the setup token at its prompt. The same run checks:
  - that the Deploy page prompts for `SETUP_TOKEN`, with its description from
    `package.json`;
  - that the build passes on Workers Builds' default Node 24 and npm 10. If it doesn't,
    try `.node-version` (or `NODE_VERSION`) set to 26 first;
  - once a release is tagged, `docs/self-hosting.md`'s Cloudflare updates. The first one
    resets the copy to a release tag, and a later one fast-forwards it to the next. This
    confirms the copy shares no history, and that Workers Builds deploys after the reset
    brings back this repo's Worker name.

  Moved here from S16's Done-when on 2026-12-23, as were the prompt and update checks.
- Through Cloudflare Tunnel and Tailscale Serve, each set up as `docs/self-hosting.md`
  says, run `node scripts/e2e.mjs --base https://<the proxy's address> --phase health`.
  A rewritten `Host` fails it, because `/health` then answers 308. Both need accounts.
  Caddy was run this way in S16, with `tls internal`. Moved here from S16's Done-when on
  2026-12-23.
- After the first real release, verify its image as `docs/self-hosting.md` says: read the
  digest, then run `gh attestation verify` with `--signer-workflow`, `--source-ref` and
  `--deny-self-hosted-runners`. Signing only happens inside GitHub Actions, so nothing
  before that release can test it end to end (added 2026-12-23).
- Walk through the PWA checklist in `docs/self-hosting.md` on a phone, and its badge
  item where a browser supports one (desktop Chrome or Edge, at least). This run was
  S13's Done-when until 2026-12-23, when it moved here.

## 7. Slices

**Before S1, run `/kickoff` in a fresh session.** It builds the walking skeleton the
slices grow from:

- the npm toolchain named in §3.11 (`package.json`, `tsconfig.json`, Biome,
  `vitest.config.ts`, a minimal `wrangler.jsonc`);
- the 7-day cooldown: it gives you the `.npmrc` line to add yourself, and adds the
  `npm` entry to `.github/dependabot.yml`;
- one end-to-end path, a Worker answering a hardcoded `/health`, with one real test
  running in the Workers pool;
- test, lint, typecheck and build scripts;
- the CLAUDE.md Commands table, filled in.

It does not build S1.

- [x] **S1: Dual-runtime skeleton** — grows the kickoff `/health` path. `/health` and a
  static index page are served by one bundle from a migrated DO SQLite database, both
  under `wrangler dev` and in the workerd container, with data surviving a container
  restart. This slice includes:
  - the League DO binding and SQLite migration in `wrangler.jsonc`;
  - the migration runner and migration 0001 (`meta`);
  - the embedded-asset build (`scripts/build-assets.mjs`);
  - the security-headers and request-log middleware;
  - `Dockerfile`, `docker/config.capnp` and `docker-compose.yml`;
  - `scripts/e2e.mjs` with a `health` phase;
  - the Dependabot `docker` entry;
  - the Docker commands added to the CLAUDE.md Commands table.
  - Depends on: none (the `/kickoff` skeleton must exist)
  - Tests: "applies migrations to an empty database", "re-running migrations is a
    no-op", "refuses to serve when the database schema is newer than the code",
    "health reports ok, schema version and instance id", "docker config and wrangler
    config share a compatibility date", "serves embedded assets with ETag and 304",
    "every response carries the security headers", "request log contains the route
    pattern only"
  - Done when: `npm test` passes, and `node scripts/e2e.mjs --phase health` passes
    against `wrangler dev` and against the container. `instanceId` is unchanged after
    `docker compose restart`.

- [x] **S2: First admin via setup token and passkey registration** — a deployer with
  `SETUP_TOKEN` registers the first admin's passkey and lands signed in on a
  members-only home page. This slice includes:
  - hand-written CBOR and WebAuthn registration;
  - the soft authenticator (registration);
  - origin pinning and the Origin check;
  - sessions;
  - the route table with access levels and the walk test;
  - the Docker configuration-error page, treating a `null` or `""` `PUBLIC_ORIGIN` as
    unset (§3.4);
  - `--strict-vars=false` on `wrangler types` in the `types` and `typecheck` scripts,
    so `RUNTIME` is typed `string` and `env.RUNTIME === "docker"` typechecks;
  - deleting the S1 placeholder `public/index.html`, so `/` reaches the DO's
    members-only home page. The S1 asset and header tests and the e2e `health` phase use
    `/` as their embedded asset; point them at another file in `public/` first.
  - Depends on: S1
  - Tests: "setup refuses when the token is unset or weak", "wrong token is 403 and
    the sixth failure is 429", "the correct token works while the failure limit holds",
    "setup creates an admin, season 1, default rules and a
    session", "setup is 404 once used", "origin is pinned from the setup request",
    "foreign host is redirected or refused", every WebAuthn registration negative case
    in §5, "POST without matching Origin is 403", "every route declares an access
    level", "anonymous requests reach only public routes", "docker mode with an unset
    or empty PUBLIC_ORIGIN serves the configuration-error page"
  - Done when: the tests pass, `e2e.mjs --phase setup` passes against `wrangler dev`
    and the container, and `security-reviewer` findings on the WebAuthn code are
    resolved.

- [x] **S3: Passkey sign-in and sign-out** — a registered player signs in with a
  discoverable passkey (no username) and signs out; sessions slide and expire.
  - Depends on: S2
  - Tests: "signs in with ES256", "signs in with RS256", every WebAuthn authentication
    negative case in §5, "accepts zero sign counts", "rejects sign-count regression",
    "expired session redirects to sign-in", "session expiry slides after a day",
    "sign-out deletes the session server-side", "a new session deletes expired ones",
    and the browser smoke test in §5 (both added in S3, 2026-12-18)
  - Done when: the tests pass, `e2e.mjs` signs the admin out and back in against both
    runtimes, `npm run test:browser` passes, and `security-reviewer` findings are
    resolved.

- [x] **S4: Invite players** — an admin creates a new-player invite link (token in the
  fragment), and the invitee enrolls a passkey and is signed in. Members see the player
  list. Admins list and revoke unused invites.
  - It also tightens display names (§3.13 #11), wherever a name is entered, setup
    included.
    - A migration adds `display_name_key` and fills it in for existing players.
    - The migration runner only runs SQL today, and SQLite has no NFKC, so the backfill
      needs a code step.
  - Depends on: S3
  - Tests: "invite enrolls a new player and signs them in", "invite works once",
    "expired invite fails", "revoked invite fails", "21st failed redemption is 429",
    "a valid invite works while the failure limit holds",
    "invite token never appears in logs", "duplicate display name differing only in
    case, width or composed form is rejected", "display name with zero-width or bidi
    characters is rejected", "display name with markup renders escaped", "members
    cannot create invites"
  - Done when: the tests pass, and `e2e.mjs --phase full` enrolls Bo, Cy and Di
    against both runtimes.

- [x] **S5: Admin management and recovery** — admins promote/demote, issue re-enroll
  invites, remove players (anonymizing them then or later) and view the audit log. A
  rotated `SETUP_TOKEN` reopens setup once to recover admin.
  - Depends on: S4
  - Tests: "promote and demote admins", "cannot demote or remove the last admin",
    "re-enroll invite revokes old passkeys and sessions", "an old passkey can't sign in
    after re-enroll", "removing a player revokes their sessions", "anonymized player
    shows as Former player N", "a display name in the form Former player N is
    rejected", "anonymizing never collides with an existing or invited name", "rotated
    token reopens setup once and revokes the chosen player's old passkeys", "every
    admin action writes an audit row" (S4's invite create and revoke included), "a
    removed player can be anonymized later" (added 2026-12-19)
  - Note: "an old passkey can't sign in after re-enroll" reaches sign-in's "unknown
    credential" check. A revocation that lands during the signature check's await
    can't be staged deterministically. So sign-in's in-transaction re-check covers it
    with the same query and error as a removed player ("removed player or revoked
    passkey"), and the removed-player test pins that branch (S3, 2026-12-18).
  - Done when: the tests pass, and the recovery flow works in the container (restarted
    with a new `SETUP_TOKEN`).

- [x] **S6: Record a game** — a player submits a game (4 players, teams, score,
  per-player points and sinks) validated against the default rules (target 7, win by
  2, tally). The other three see it under "Waiting for you" with a nav badge count.
  - Depends on: S4
  - Tests: the win-by-2 and win-by-1 validation tables, "tally mode ignores sinks",
    "points must sum to team score", "rejects duplicate players, non-participant
    submitter and removed players", "submit records the submitter's confirmation",
    "11th open game is 429", "pending game appears in the other three's waiting list
    and badge"
  - Done when: the tests pass, and `e2e.mjs` submits the 7–5 game against both
    runtimes.

- [x] **S7: League rules settings** — admins set the target, win-by and sink rule
  (tally / worth N / ends game). New games snapshot the rules, and validation follows
  the rules.
  - Depends on: S6
  - Tests: the points-mode and ends-game validation tables in §5, "rules change
    inserts an immutable row and an audit entry", "pending game keeps its rules_id",
    "members cannot change rules", "out-of-range settings are rejected"
  - Done when: the tests pass, and a game invalid under the defaults is accepted once
    the matching rule is set.

- [x] **S8: Confirm, reject, edit, withdraw, expire** — the full lifecycle in §3.5: a
  game counts as confirmed only when all four confirm the current revision.
  - Depends on: S6
  - Tests: "fourth confirmation confirms the game", "three confirmations leave it
    pending", "confirming twice is idempotent", "non-participant confirm is 403",
    "stale revision is 409", "reject makes it disputed", "edit clears confirmations
    and bumps revision", "only the submitter edits or withdraws", "expires exactly at
    expires_at", "confirming an expired or withdrawn game is 409", "edit revalidates
    against current rules", "an expired game leaves the waiting list and the nav count"
    (added after S6, 2026-12-19)
  - Notes from S6 (2026-12-19):
    - It also builds `/games/:id` (§3.8), where a game is confirmed, rejected, edited or
      withdrawn, and links the home page's waiting list and open games to it. The
      home page's recent results arrive here too, with the first confirmed games.
    - Lazy expiry must also run before the nav bar's waiting count. The layout's
      renderer computes that count on every member page (`src/views/layout.tsx`), not
      a route handler.
    - An edit deletes the game's confirmations before it replaces its `game_players`
      rows. Migration 8's foreign key from `confirmations` to `game_players` refuses
      the other order.
    - Until S8, nothing frees a place under the open-game cap. The cap's message
      ("once some are confirmed") should then also name withdrawing and expiry.
  - Notes from S8 (2026-12-20):
    - The tests are in `test/lifecycle.test.ts`. Beyond the list above, they cover:
      - the edit form;
      - the game page's permitted actions;
      - a change of players by edit;
      - the reject reason;
      - withdrawing or expiry freeing a place under the cap;
      - recent results;
      - service-level refusals for an ended session.
    - The route-table walk now checks participant and submitter routes per game.
    - `e2e.mjs --phase full` also invites Fay, who didn't play, for §6's
      non-participant 403.
  - Done when: the tests pass, and `e2e.mjs` runs the reject → edit → confirm sequence
    against both runtimes.

- [x] **S9: Standings** — `/standings` shows all-time Elo standings with W–L, win %,
  PF/PA, +/-, points per game and sinks, from confirmed games only.
  - Depends on: S8
  - Tests: "elo is zero-sum", "equal teams move by exactly 16", "confirmation order
    does not change ratings", "only confirmed games count", "5,000 games render within
    budget", "removed and anonymized players are labelled", "standings are recomputed
    only when the confirmed games change" (added after S9's security review, 2026-12-21)
  - Notes from S9 (2026-12-21):
    - The security review found that every view read the whole history (§3.7). Migration
      9 adds `stats_cache` and its triggers; the pass is kept by `cachedTally` in
      `src/stats/standings.ts`. It took six reviews:
      - First, a version counter bumped by triggers, with the pass in the DO's memory. An
        evicted DO lost it, so a member viewing once every few minutes still forced a
        pass every time. The pass moved to `stats_cache`.
      - Then a third review found that `INSERT OR REPLACE` got past the guards, and that
        a code change to the pass would keep serving what the old code kept. Hence the
        insert and REPLACE guards, `TALLY_VERSION` with its pinned output, and clearing
        the table in place of the counter (nothing to keep in `meta`).
      - A fourth review found nothing reachable over HTTP, but gaps that SQL in a later
        slice could open: REPLACE through `rowid`; a confirmed game's row still
        editable, and back to pending round the lineup guards; a 3-v-1 lineup
        accepted, and a confirmed game without two a side making `/standings` a 500;
        and a kept pass checked only for its version. Hence the rowid guards,
        `games_closed_update` (a void is the only change), two a side, and `keptPass`.
        The rows-read test now counts the whole request to the page, and the pinned
        fixture is played out of id and confirmation order, with a tie.
      - A fifth review confirmed those and found what they left: a game could still
        become confirmed without two a side, a `game_players` row given rowid -1 would
        block every later insert, the void allowlist was tested for one column, and a
        kept pass with `played: 0`, negative counts or a NUL after its JSON still showed
        `Infinity%` or a 500. Hence `games_confirmed_lineup`,
        `game_players_rowid_positive`, a test per column, and a stricter `keptPass`. It
        also found that the S10 note's per-game table would use up the daily rows
        written, and that S14's anonymization default conflicted with frozen voided
        rows; both notes changed.
      - A sixth review found that `INSERT OR REPLACE` could still confirm a pending
        3-v-1 game, since the lineup check runs only on updates; that requiring player
        ids of 1 or more made a pass over imported ids 0 or below never reused; and
        that the team-A count and the status half of the void allowlist were untested.
        Hence `games_never_replaced` (no insert over any existing game), any whole id
        in `keptPass`, "a kept pass is reused whatever ids the players have", and the
        missing fixtures. What remains is SQL that S12, S14 and S15 will write
        themselves, under the guidance rules.
      - The 5,000-game budget test times a first view, so it still covers the full pass.
      - Also tested: "the page shows the kept pass", "the page passes again over a pass
        other code kept", "a malformed kept pass is passed over again", "the kept pass
        is pinned to TALLY_VERSION", and in `test/migrations.test.ts`, "a confirmed or
        voided game keeps its players and is never deleted".
      - Durable Object SQLite allows `CREATE TRIGGER` and `RAISE(ABORT)`, which S15's
        note on `rules` triggers asks about. S9 took migration 9, so S15's note now
        numbers that one 10.
    - The tests are in `test/standings.test.ts`. The confirm, reject and withdraw form
      posts moved from `test/lifecycle.test.ts` to `test/helpers/games.ts`, for both.
    - "Only confirmed games count" sets a game `voided` with SQL, since voiding is S12's.
      S12's "voided game leaves standings" does it through the admin's form.
    - The 5,000-game budget is 500 ms, timed from the test around the request: workerd's
      clock moves only at I/O, so the DO can't time itself. It took about 60 ms here, and
      four times the games took four times as long.
    - The ratings live in `src/stats/elo.ts` (pure) and the pass over the games in
      `src/stats/standings.ts`. S10's Elo history can take each game's rating change
      from `applyGame`.
    - The nav bar links to `/standings`.
  - Done when: the tests pass, and `e2e.mjs` sees 1016/984 against both runtimes.

- [x] **S10: Player pages and pair standings** — the player page (stats row, Elo
  history table, partners, opponents, recent games) and a pairs table for pairs with 3
  or more games.
  - Depends on: S9
  - Note from S9 (2026-12-21): the player page and the pairs table read the whole
    history too, so they must come from the kept pass (§3.7), not from a pass of their
    own on every view. Otherwise `/players/:id` reopens what S9's review closed.
    - Collect what they need in the same pass, `tally()` in `src/stats/standings.ts`:
      pair, partner and opponent records, and each game's rating change for the Elo
      history (`applyGame` returns it).
    - Keep the kept pass small enough to parse on every view. Every player's full Elo
      history in the `all` row would be four entries per game, parsed on every view.
    - Keep each player's Elo history, every period's, in one row per player: a table
      keyed by `player_id`, written by the pass and cleared by the same triggers as
      `stats_cache`. A rebuild then writes about twice as many rows as there are
      players (the clear deletes them, the pass writes them), and `/players/:id` reads
      one row (changed after S9's fifth and sixth reviews, 2026-12-21).
    - Each row grows with its player's games: with seasons, a player in every one of
      5,000 games has about 10,000 entries, a few hundred KB, under the 2 MB row limit
      Cloudflare documents (local workerd doesn't enforce it, so no test would catch a
      row over it).
    - Not a row per game: each rebuild would delete and rewrite the whole history, and
      a DELETE counts every row it removes as written. That is about 10,000 rows written
      per confirmation at 5,000 games, against the free plan's 100,000 a day
      (Cloudflare's pricing page, checked 2026-12-21): ten confirmations a day would
      stop every write in the league until midnight UTC.
    - Extend the rows-read test to the rows a rebuild writes.
    - The last 20 games (all statuses) are a bounded query, not part of the pass.
    - The pass's output changes, so bump `TALLY_VERSION` and update the pinned output in
      "the kept pass is pinned to TALLY_VERSION".
    - Extend the rows-read test ("standings are recomputed only when the confirmed games
      change") to `/players/:id` and the pairs table: a repeat view reads a bounded
      number of rows. Better, walk every member GET route that reads history, as
      `test/routes.test.ts` walks access levels.
  - Tests: "pairs appear only at 3 games", "pair order is irrelevant", "partner and
    opponent tables match the fixture", "elo history lists rating after each game"
  - Notes from S10 (2026-12-21):
    - Migration 10 adds `game_players_player (player_id, game_id)` for the last 20 games,
      and `history_cache`. It recreates migration 9's three clearing triggers, with their
      WHENs unchanged, so each one deletes from both tables.
    - `TALLY_VERSION` is 2. The `all` row is `{version, players, pairs, opponents}`, each
      list in id order. A history row is `{version, games: [{gameId, playedAt, won,
      rating}]}`, in the order played. The pinned output covers both. Its pairs,
      opponents and histories were worked out apart from `src/`.
    - A history row is used only if it agrees with the player's entry in the kept pass:
      as many games as they played, as many wins as they won, and their rating last.
      Otherwise the whole pass runs again, since only a pass writes histories.
    - Measured here with 1,000 games and 4 players:
      - a pass reads about 10,000 rows and writes 6;
      - a repeat `/standings` reads 14 rows, and a repeat `/players/1` reads 374 (its
        last 20 games);
      - the confirmation that clears the cache writes 12 rows, 5 of them the clear.
        A trigger's DELETE counts in its statement's `rowsWritten`.
      - The rows-read test now walks every non-public GET route.
    - With 5,000 games and 20 players, the first `/standings` took 77 ms and `/players/1`
      took 12 ms. The largest history row was 80 KB: 1,000 entries of 80 bytes. A test
      holds an entry under 100 bytes.
    - Found by S10's security review:
      - The history check took `playedAt` as a safe integer. `games.played_at` has no
        bound, and JS reads a value past 2^53 imprecisely, so an imported game could make
        its players' pages pass over the games on every view. It now takes any whole
        number. Tested by "a kept history is reused whatever times the games have".
      - Accepted, not fixed: one history row over Cloudflare's 2 MB row cap would fail
        `keep()`'s transaction. The kept pass would roll back with it, so every view
        would pass over the games and answer 500. At 80 bytes an entry, that is about
        26,000 games for one player, or 13,000 with S11's two entries a game. Compact
        entries (arrays) would roughly double that.
    - The index adds a row written per `game_players` row: 4 more per submission, about 8
      more per edit.
    - The middleware log test used `/players/<marker>` as a path no route matched. It now
      checks that the route's pattern is logged, not the value, and `/nowhere/<marker>`
      covers the unmatched path.
    - `seedConfirmedGames` moved to `test/helpers/games.ts`, with `tableRows` and
      `tableHeadings`, for `test/players.test.ts`.
  - Added after S10 (2026-12-22), at the user's request: the daily cap (§3.5).
    - S10's review found that nothing limited how often a member records and withdraws
      games, or edits their own open game. One scripted member could use up the day's
      rows written, and S10's index made each loop about a third dearer.
    - `usedToday` and `countToday` in `src/auth/rate-limit.ts` keep the count.
      `submitGame` and `editGame` check it before validation and count after their
      writes, in the same transaction.
    - Tested in `test/games.test.ts`, one behavior a test: the 51st recording and the
      51st edit are refused, refused requests don't count, the cap is per player, it
      lifts at midnight, and it carries on when the clock goes back. The edit form helper
      moved to `test/helpers/games.ts`.
    - The review found the first version failed open if the clock went back across
      midnight, restarting the count. `usedToday` now treats a window that starts after
      today as today's, and `countToday` keeps the later window.
    - Not covered, and both predate S10: `POST /signin/options` is public and writes a
      challenge row on every call, with no limit, so an anonymous script could use up the
      same quota. `POST /invite/options` does the same for anyone holding a valid invite
      link. Neither is fixed here: tracked in
      [#18](https://github.com/beerdie-app/beerdie-app/issues/18), which measured about 4
      rows written per sign-in call.
  - Done when: the tests pass, and the pages render for the e2e league.
    - Both pass (2026-12-21). `e2e.mjs --phase full` checked the empty pairs table and
      each player's page against `wrangler dev` and the scratch container.

- [x] **S11: Seasons** — admins start a named season. Games are tied to the season they
  were submitted in, and standings, pairs and player pages take a season picker with
  "All time".
  - Note from S6 (2026-12-19): there is no backfill. Setup has created Season 1 since
    S2, and since S6 a game takes the current season (the latest `seasons` row) when it
    is submitted. So every game already has its season, and the migration and its test
    were dropped.
  - Note from S9 (2026-12-21): seasons multiply the kept pass (§3.7, `stats_cache`).
    - Make one pass over the confirmed games tally every season and all time together,
      kept as one `stats_cache` row per period (`all`, and one per season). If a view
      passed over only the period it asked for, a member switching between `?season=`
      values would force a pass on every view.
    - Write a row for every season, empty ones included. A missing row means "pass
      again", so a new season with no games and no row would cost a pass on every view
      until its first game. An `AFTER INSERT ON seasons` trigger clears `stats_cache`,
      so the next view writes the new season's row: the database clears it, as for
      games, not app code (changed after S9's fourth review, 2026-12-21).
    - S10's Elo history rows hold every period for their player, so seasons don't
      multiply the rows a rebuild writes (added after S9's fifth review, 2026-12-21).
    - Refuse an unknown or malformed `season` before touching the cache, with a 404 or
      the default season. There is no index on `games.season_id`, and an unknown id must
      not cost a pass or write a row.
    - The pass's output changes, so bump `TALLY_VERSION` and update its pinned output.
    - The rows-read test covers each period, and switching between them.
  - Note from S10 (2026-12-22):
    - Link every player name to that player's page, keeping the season shown
      (`/players/:id?season=`). That covers the standings and pairs tables, and the
      partners and opponents on a player page. S10 left them as plain text so that the
      season is added to each link once, here. Until then, the only link to a player's
      page is on `/players`, so a removed player's page is reachable only by URL.
      - S9's standings tests and `e2e.mjs`'s `standings()` read the name cells as plain
        text. Move those matchers to the exact link markup, as S10 did for `/players`.
      - Add the links to §3.8.
    - The player page's Elo history has no bound: every game in the period. That was
      about 1,000 rows for a regular in the 5,000-game test, and 12 ms to render.
      - The current season is the default period (§3.7 "Seasons"), so the default table
        holds one season's games, and "All time" has to be chosen.
      - Leave it unpaginated. If it is ever needed, page it as the audit log does, 50 a
        page.
    - Have the `AFTER INSERT ON seasons` trigger (S9's note above) clear `history_cache`
      as well as `stats_cache`, as migration 10's triggers on games clear both.
      - It isn't needed for correctness: a new season changes no player's history, and
        `keptStats` reads `stats_cache` first, so the pass that refills it rewrites both.
      - It is for consistency, so no trigger leaves one cache cleared and the other
        standing. It costs no extra rows: the next pass's `keep()` would delete those
        history rows anyway.
  - Depends on: S10
  - Tests: "new season resets elo to 1000", "game submitted in season 1 and confirmed
    in season 2 counts in season 1", "all time spans seasons", "members cannot start
    seasons"
  - Notes from S11 (2026-12-22):
    - Migration 11 adds one trigger, `seasons_insert`, which clears `stats_cache` and
      `history_cache`. No index on `games.season_id`: a `?season=` is checked by the
      season's primary key (`resolvePeriod`, `src/seasons.ts`), and the pass reads every
      confirmed game anyway. `currentSeasonId` moved there from `src/games/service.ts`.
    - `TALLY_VERSION` is 3. A `stats_cache` row per period is S10's `{version, players,
      pairs, opponents}`. A history row is `{version, periods: {all: [...], "<id>":
      [...]}}`, each list S10's entries in the order played. A kept history is checked
      only for the period asked for, against that period's kept pass; `periods` must be
      an object, not an array.
    - The pinned pass now spreads its six games over two seasons. The all-time numbers
      are S10's, unchanged; the seasons' were worked out with a standalone script, apart
      from `src/`.
    - Season names are compared with `displayNameKey`, so "Ｓｐｒｉｎｇ" and "spring" are
      both "Spring". The name box has no `maxlength`: browsers count UTF-16 units, so
      it would refuse 40 emoji the server accepts.
    - Measured with 5,000 games, 20 players and two seasons of 2,500: the first
      `/standings`, a pass over every period, took 128 ms (77 ms with one period in
      S10). Repeat views took 3 to 7 ms, and `/players/1` for all time 13 ms. The largest
      history row was 160 KB: 2,000 entries of 80 bytes, for a player in 1,000 games,
      as S10's note on 13,000 games a player foresaw.
    - Tests are in `test/seasons.test.ts`, with `startSeason` (`test/helpers/league.ts`)
      and `playerLink` (`test/helpers/games.ts`). `seedConfirmedGames` takes a season per
      game. The standings, pairs, partners and opponents matchers in
      `test/standings.test.ts`, `test/players.test.ts` and `e2e.mjs` read the exact link
      markup, and `e2e.mjs`'s `standings()` checks the picker shows the period asked for.
    - `e2e.mjs --phase full` now ends by starting Season 2. S16's `after-restart` and
      `import` phases compare standings after it, so they should compare `?season=all`
      and `?season=1`: the default table is Season 2's, and empty.
    - An import (S15) inserts seasons rows: each fires `seasons_insert`, which deletes
      from empty tables and writes nothing. It writes them directly, not through
      `startSeason`, so it must check names with `parseSeasonName` itself, and its
      seasons don't count toward the day's bound.
    - Found by S11's security review (2026-12-22), and fixed here:
      - Nothing limited how many seasons an admin session could start. Each one, never
        undone, adds a row read to every view's picker and a row written to every pass,
        so a scripted run could make every view and confirmation dearer until the daily
        quotas ran out. One season can now start per UTC day (§3.7), tested through real
        requests as `.claude/claude-security-guidance.md` asks for every write path.
      - A name whose key is empty (U+FE0F alone) showed as a blank option, and a season
        called "All time" would label one season's table as all time's. Both are refused.
        `startSeason` parses the name itself, so no caller can skip the check.
      - The trigger's test covers `INSERT OR REPLACE`, which fires it too.
    - Found by the review, and not fixed here:
      - No total cap on seasons. The daily bound limits growth to one a day; a cap (say
        100) would be a product limit, for the user to decide.
      - Two history entries a game halve S10's headroom under the 2 MB row cap: about
        13,000 games for one player, which four members playing only each other at the
        daily cap reach in about 65 days. Over it, `keep()` fails and every view passes
        over the games and answers 500. S10 accepted this. Compact entries, or keeping the
        pass when a history row can't be written, would push it back; worth a slice.
      - Names in running text ("Showing …", "Current season: …") aren't wrapped in
        `<bdi>`. Control and bidi characters are refused, so only a right-to-left name's
        own direction affects the punctuation beside it; display names aren't wrapped
        either.
  - Done when: the tests pass, and starting a season in the e2e league empties the
    current table while "All time" is unchanged.
    - Both pass (2026-12-22). `e2e.mjs --phase full` started Season 2 and saw its table
      empty, and All time and Season 1 unchanged, against `wrangler dev` and the scratch
      container.

- [x] **S12: Void confirmed games** — admins void a confirmed game with a required
  reason. It leaves all stats, shows as voided, and is audited.
  - Note from S8 (2026-12-20): read the void reason with `parseReason`
    (`src/games/validate.ts`), the parser for a dispute reason.
    - It trims the reason, collapses whitespace runs, and counts code points, as the
      column's CHECK does (≤ 200).
    - It refuses control characters and bidi controls. A reason carrying its own U+2069
      would close the `<bdi>` it is shown in, and an override after it would reorder the
      text that follows (security review of S8).
    - A dispute reason is optional, so `parseReason` turns a blank one into null. A void
      reason is required: migration 8's CHECK refuses a void without one. So give
      `parseReason` a required mode, so that a blank void reason gets a message rather
      than a 500.
    - Show the reason inside `<bdi>` on the game page, as the dispute reason is shown.
  - Note from S9 (2026-12-21): migration 9's `games_closed_update` lets a confirmed
    game's row change only by a void: `status` to `voided`, and `voided_by`, `voided_at`
    and `void_reason` set, every other column as it was. If the void needs another
    column (say `updated_at`), widen the trigger in a new migration. The void clears
    `stats_cache` through `games_confirmed_update`, so S12 writes nothing for it.
  - Depends on: S9
  - Tests: "void requires a reason", "voided game leaves standings", "voiding a
    non-confirmed game is 409", "members cannot void", "void writes an audit row"
  - Notes from S12 (2026-12-22):
    - No migration. The void sets `status`, `voided_by`, `voided_at` and `void_reason`
      only, as migration 9's `games_closed_update` allows; `updated_at` stays. That
      migration's `games_confirmed_update` clears `stats_cache` and `history_cache` in the
      same transaction.
    - `voidGame` is in `src/admin/games.ts`, beside the other admin actions, not in
      `src/games/service.ts`: `src/admin/audit.ts` already imports that file. One
      transaction: `isAdmin`, expiry, the game (404), its status (409), the reason (400),
      the day's count (429), then the update, the count and the audit row. The status is
      checked before the reason, as a reject checks it.
    - `parseReason(value, { required: true })` refuses a blank reason; without the option
      it behaves as before. Its overloads type a required reason as a string, not null.
    - The audit row is `game.void`, target `game:<id>`, detail `{}`: the reason stays on
      the game's row, and `detail` takes no strings. The log reads "voided game <id>".
    - A void wrote 10 rows in the rows-read test (4 players, 2 periods): the game, its
      index, the audit row and the 6 cache rows it clears. The fourth confirmation wrote
      13. The test bounds what the void writes as it bounds a confirmation.
    - The reason box has `required` and no `maxlength`, as S11's season name box: browsers
      count UTF-16 units, so `maxlength="200"` would refuse 200 emoji the server takes.
      The reject form's box had `maxlength` from S8 until after S12 (2026-12-22), when it
      was removed with a test, "the reject reason box takes as long a reason as the
      server does".
    - S9's "only confirmed games count" and the rows-read test now void through the form.
      `test/players.test.ts` still writes a voided game with SQL, as seeded history. The
      daily-bound tests seed their confirmed games with `seedConfirmedGames`; the voids
      go through the form.
    - The browser case voids the 8–6 and sees All time empty. It doesn't post a refused
      reason: Chromium logs a 400 as a console error, which every step must leave empty.
    - `e2e.mjs` is unchanged. A void in `--phase full` would change the standings that
      §6's `after-restart` and `import` phases compare.
    - Found by S12's security review (2026-12-22), and fixed here:
      - Nothing bounded voids per day. S12 first took "once per game" as the bound, as
        for a withdraw, but open games are bounded per day and confirmed history isn't.
        A scripted admin session could void the history, each void clearing the caches
        and forcing a pass, until the daily quotas ran out. Now 10 a day, league-wide
        (§3.5 "Daily bound", §3.13 #20), tested through real requests.
      - A required reason of only invisible characters (U+200B, a tag character) was
        accepted and showed as nothing. The required check now ignores format and
        default-ignorable characters and U+2800. They aren't refused within a reason,
        since emoji sequences use U+200D.
    - Found by the review, and not fixed here (already on `main`, outside S12):
      `changeRules` and `promote`/`demote` have no daily bound either. Switching between
      two rule sets, or promoting and demoting a player back and forth, writes a row and
      an audit row each time. Neither clears the caches, so each costs less than a void.
      #18 doesn't track them.
  - Done when: the tests pass.
    - They pass (2026-12-22): `test/void.test.ts`, the full suite, and the browser tests.

- [x] **S13: PWA shell and offline reading** — installable manifest and icons, a
  service worker with network-first cached member pages and an "as of" banner, write
  forms disabled offline, sign-out clearing caches, the HTTPS-needed page, and the app
  badge.
  - Depends on: S8
  - Tests: "sw.js is served no-cache", "cache policy rejects setup, invite, signin,
    export and non-GET", "cache policy accepts member navigations", "manifest has the
    required fields", "insecure context shows the passkeys-need-HTTPS page", and the
    browser cases in §5 "PWA": "offline, a cached member page shows the 'as of'
    banner", "write forms are disabled offline", "sign-out clears every cache", "Chrome
    reports the app installable" (moved from the manual checklist in S3, 2026-12-18)
  - Done when: the tests pass, `npm run test:browser` passes, and the manual PWA
    checklist, now only what a browser test can't do, passes on a phone.
    - Changed 2026-12-23, at the user's request: the phone checklist moved to S16's
      notes. S16 writes `docs/self-hosting.md` and the HTTPS setups, and §6 "Manual"
      already walks through the checklist before archiving. Passkeys and service workers
      need a secure context, and a phone can't use `localhost`, so nothing before S16
      gives a phone the app over HTTPS.
    - The rest passes (2026-12-23): `test/pwa.test.ts`, the full suite, and
      `npm run test:browser`.
  - Notes from S13 (2026-12-23):
    - The cache policy is in `public/sw-policy.js`, a classic script.
      - `sw.js` loads it with `importScripts`. `test/pwa.test.ts` imports it for its side
        effect and reads `globalThis.swPolicy`, since a classic script can't export.
      - A module service worker would have let it export, but it would also leave out
        browsers without module workers.
      - Beyond §3.8's four paths, it never caches `/health`, or any path under one of the
        five. Nor does it cache a path with a percent-escape, since Hono routes the
        decoded path.
      - It keeps a page only from a 200 same-origin HTML response that the server marked
        `Cache-Control: private`. The access guard sets that on every member route, and
        public pages don't carry it. So a lapsed session's 303 to `/signin` isn't kept,
        and neither is a public page.
      - It never keeps a `no-store` response.
    - Pages and the shell are both fetched network first.
      - The shell is `app.js`, `offline.html`, the manifest and the icons. It's cached on
        install, and refilled whenever a page is cached, since sign-out deletes every
        cache.
      - A page never opened before gets `offline.html` when offline.
      - `app.js` registers the worker on every page, public ones included. It caches
        nothing from those.
    - The banner is in the layout on member pages only.
      - It's hidden, and holds the time the DO's clock rendered the page. `app.js` shows
        it while `navigator.onLine` is false.
      - If the server is down while the device is online, the kept copy is served with no
        banner. That's a known limit, and isn't tested.
    - Write forms: while offline, every `method="post"` form has its buttons disabled and
      reads "Needs a connection". That includes sign-out, which can't reach the server.
      GET forms, such as the season picker, stay usable.
    - Sign-out: `app.js` clears every cache, then lets the form post. It posts even if
      clearing fails, so the session still ends.
    - Any page rendered without a session deletes the kept member pages (the `pages`
      cache). That covers sign-in, invite and setup, and a lapsed or revoked session,
      whose next page lands on `/signin`.
    - Badge: `app.js` sets it from the nav's `data-waiting` count. It clears the badge
      when the count is 0, or when a page has no count because the player is signed out.
    - The HTTPS notice (`src/views/https-notice.tsx`):
      - It's rendered hidden on the setup, recovery, sign-in and invite pages.
      - `app.js` shows it, and hides the passkey form, when `!window.isSecureContext`.
      - It links to `docs/self-hosting.md#https` on GitHub. That file is S16's, so S16
        must keep the `#https` anchor.
    - In this Chromium (Playwright 1.66), `context.setOffline()` blocks every request,
      the service worker's included, but leaves `navigator.onLine` true. So the browser
      test also sends CDP's `Network.overrideNetworkState`.
    - Icons:
      - `scripts/build-icons.mjs` draws them with Node's `zlib` and no dependency. It's
        run by hand, and its output is committed.
      - One image serves as the "any" and "maskable" icon and as the Apple touch icon.
        The die stays inside the maskable safe zone.
    - Fixed here: `scripts/build-assets.mjs` dropped the `/` between a subfolder and its
      file, so `public/icons/a.png` was served at `/iconsa.png`. Nothing was in a
      subfolder before the icons. `test/pwa.test.ts` fetches the icons by their paths.
    - Found by S13's security review (2026-12-23), and fixed here:
      - Medium: kept pages outlived their session. Only a sign-out cleared them, so after
        a session lapsed or was revoked, or another player signed in on the device, the
        old player's pages stayed readable offline, admin pages included. `Vary: Cookie`
        doesn't separate players, since a worker's request carries no cookie. Now any
        page rendered without a session deletes the kept pages. Tested by the browser
        case "a page without a session clears the kept pages".
      - Low: the never-cached paths could be reached percent-encoded: `/%73ignin` routes
        to `/signin`, but the policy classed it as a page. Paths with an escape are now
        refused, and a page is kept only if the server marked it private.
      - Low: the worker ignored `Cache-Control: no-store`. Today only a POST response
        carries it (the invite link page), and POSTs are never intercepted. A `no-store`
        response is now never kept.
      - Low: a page write still in flight could survive the sign-out that deleted the
        caches. The page-without-a-session rule covers it, since `/signin` loads after
        the sign-out's 303 and clears again.
    - Found by the review, and not fixed in v1 (decided with the user, 2026-12-23):
      - Going offline while a passkey ceremony is running: the ceremony's `finally`
        re-enables its button while "Needs a connection" shows. Pressing it offline
        only shows the network error in the status line. No data is at stake, and a
        test would have to hold a request mid-flight.
      - A device that stays offline keeps its pages until it next loads a page online,
        a lost phone included. An age limit on kept pages would shorten that. It helps
        only in a narrow case: a session that's still valid shows the same data live,
        and a revoked one clears the pages the first time the app loads a page online.
        What's left is a revoked device that stays offline longer than the limit.
      - Nothing caps how many pages are kept: each distinct URL, query string included,
        is one entry. That fills only the device's own storage, which the browser
        evicts under storage pressure.

- [x] **S14: Export** — admins download a versioned JSON export with no credential
  material.
  - Depends on: S11, S12
  - Tests: "export includes every listed table", "export contains no passkey,
    session, invite, challenge, meta, setup_tokens, stats_cache, history_cache,
    schema_migrations or user-handle fields" (`setup_tokens` added in S5, 2026-12-19;
    `stats_cache` in S9, 2026-12-21; `history_cache` after S10, 2026-12-22), "members
    cannot export"
  - Note from S9 (2026-12-21): `stats_cache` (migration 9) is the standings' last pass,
    derived from the games, so it is never exported (§3.9). It would be useless anyway:
    the import's first confirmed game clears it, and the first view after the import
    passes over the games again. It holds only player ids and numbers, no names.
  - Note from S8 (2026-12-20): decide what happens to free-text reasons before they leave
    the system.
    - What exists today:
      - `games.dispute_reason` is free text a player wrote, and it outlives the dispute.
      - An edit clears it, but a withdrawal or expiry keeps it.
      - Anonymizing a player (§3.13 #18) doesn't touch it, even when the player wrote it
        or it names them.
      - S12's `void_reason` will behave the same way.
    - Two decisions to make:
      - Does the export carry the reasons as they are, or leave them out?
      - Does anonymizing a player clear the reasons they wrote (`dispute_by`, from S12
        `voided_by`)?
    - Suggested default:
      - Export them as they are. The export is personal data already: admins only, and
        the README warns about it (§4, trust boundary 5).
      - Have anonymizing clear the reasons the player wrote, since those are their own
        words.
      - A name inside someone else's reason can't be found reliably. Say so under §4
        "Privacy" rather than promise it.
  - Note from S9 (2026-12-21), decided with the user after S9's fifth review:
    anonymizing clears the reasons the player wrote, and a void reason becomes a
    placeholder.
    - Their dispute reasons (`dispute_by`) become NULL. Only open, withdrawn or expired
      games carry one: confirming needs a pending game and an edit clears the reason,
      so a confirmed or voided game the app wrote never has one. An imported one has
      none only because S15's validation refuses it; otherwise clearing it would hit
      `games_closed_update` and roll anonymizing back as a 500.
    - A void reason they wrote (`voided_by`) can't be NULL (migration 8's CHECK), and
      migration 9's `games_closed_update` freezes voided rows. So S14 adds a migration
      that recreates `games_closed_update` to allow one more change: on a voided row,
      `void_reason` to a fixed placeholder (say "Removed when its author was
      anonymized."), every other column as it was.
    - Voided games don't count, so nothing clears `stats_cache` for it.
    - Tests: anonymizing puts the placeholder in place of the reason, and any other
      change to a voided row is still refused.
  - Note from S11 (2026-12-22): `e2e.mjs --phase full` ends by starting Season 2. Add
    the export step after it, so the saved file carries both seasons. S15's
    `--phase import` can then compare All time and Season 1 (S15's note).
    - The export's `seasons` and `audit_log` then include Season 2 and its
      `season.start` row, with target `season:<id>`. As elsewhere in the log, `detail`
      holds no name: the season's name is in `seasons`.
  - Note from S13 (2026-12-23): the service worker never keeps the export.
    - `/admin/export`, and any path under it, is on the never-cached list in
      `public/sw-policy.js`.
    - The worker also keeps only HTML that the server marked `Cache-Control: private`,
      without `no-store`. So a JSON attachment wouldn't be kept even if it weren't on
      the list.
    - If the export is served at another path, add that path to the list, and to the
      "cache policy rejects setup, invite, signin, export and non-GET" case in
      `test/pwa.test.ts`.
    - Offline, `app.js` disables only POST forms. A download link or GET form for the
      export stays enabled. The worker leaves the request alone, so offline the browser
      shows its own network error.
  - Notes from S14 (2026-12-23):
    - The export is `exportLeague` in `src/export/export.ts`. It runs in one transaction:
      `isAdmin`, expiry, the day's count (429), the reads, then the count. The handler
      is `adminExport` in `src/admin/routes.tsx`, and the admin page links to it under
      "Export".
    - Decided with the user (2026-12-23):
      - At most 3 exports per UTC day, league-wide (§3.13 #21). Each export reads the
        whole history. `test/standings.test.ts`'s rows-read walk makes the day's 3, then
        walks the refused 4th, which must read no more than any other page. Moving the
        cap check after the reads fails it (tried: 5,037 rows read).
      - No audit row for an export.
    - The columns are an allow-list, `EXPORTED_TABLES`. "export includes every listed
      table" compares each table with `pragma_table_info`, so a column added to a listed
      table fails it until the export names the column or leaves it out on purpose.
    - Migration 12 recreates `games_closed_update` as S9's note asks. Anonymizing
      (`anonymizePlayer`, `src/admin/players.ts`) sets `anonymized = 1` first, then:
      - clears the player's dispute reasons;
      - puts `ANONYMIZED_VOID_REASON` in place of their void reasons, the literal the
        trigger allows.
      - The remove and anonymize pages say so.
    - `e2e.mjs --phase full` ends with `exportLeague` (§6 step 4).
      - A member gets 403. Ada's file has exactly the listed keys and columns, both
        seasons, Season 2's `season.start` row, the 8–6, Eve only as a former player,
        and no session token or passkey identifier.
      - It's saved under a new `mkdtemp` directory (0700) as a 0600 file. The path is
        printed and kept in the state file as `exportFile`.
    - For S15:
      - Size: an empty league's export is about 2.2 KB. Each confirmed game with its four
        players and four confirmations adds about 868 bytes (measured here with 2,000
        games). So the 5 MB import cap takes about 6,000 confirmed games, and an export
        past that can't be imported.
      - `players.display_name_key` is exported. The import should check that it equals
        `displayNameKey(display_name)`, or recompute it.
      - `audit_log.detail` is exported as stored: JSON text, not an object.
      - The placeholder void reason passes `parseReason(value, { required: true })`
        unchanged, so a league that anonymized a voiding admin round-trips.
      - An exported dispute reason may belong to a since-anonymized player only if it was
        written before migration 12, which clears those.
    - Found by S14's security review (2026-12-23), all Low, fixed here:
      - Another site could use up the day's exports: `SameSite=Lax` sends the session
        with a cross-site navigation, and each one downloaded the league to the admin's
        device. Now refused by fetch metadata (§3.9). Tested by "an export another site
        opens, or a prefetch, is refused and counts for nothing", and by the browser case
        that the admin page's link is let through.
      - The rows-read walk skipped `/admin/export` at first, so nothing checked that the
        refused request stays cheap. It now walks the refusal, as above.
      - Players anonymized before migration 12 kept their reasons, since a player is
        anonymized only once. Migration 12 now clears them too. Dispute reasons are
        cleared on open, withdrawn and expired games only, so a closed row holding one
        (which the app never writes) can't fail the migration. Tested by "migration 12
        takes out the reasons of players anonymized before it".
  - Done when: the tests pass, and `e2e.mjs` saves an export against both runtimes.
    - Both done (2026-12-23):
      - `test/export.test.ts` and the full suite pass (321 tests), as does
        `npm run test:browser` (26 cases).
      - `e2e.mjs --phase full` passes, saving an export, against `wrangler dev` and
        against a scratch Docker container.

- [x] **S15: Import during setup** — on a fresh instance, `/setup` accepts an export,
  validates and imports it in one transaction, and the importer picks which player
  they are. Others re-enroll through invites.
  - Note from S6 (2026-12-19): migration 8's CHECKs on `games` and its foreign key from
    `confirmations` to `game_players` are part of what the import validates (§3.9).
    Without that, a file that breaks them would still roll back, but as a 500 rather
    than a message saying what is wrong.
  - Note from S7 (2026-12-19): the import is the first writer of `rules` rows from
    untrusted input. Migration 2's CHECK on `rules` lets `('points', NULL)` through,
    since SQLite passes a CHECK that evaluates to NULL. If that row became the current
    rules, `/admin` and the game form would 500 with no fix in the app.
    - SQLite can't change a CHECK without rebuilding the table, so add a migration
      (the next free version: S9 took 9, S10 took 10 and S11 took 11, and S14 may add
      its own first; changed after S11, 2026-12-22) with three triggers on `rules`:
      - `BEFORE INSERT` refusing `sink_rule = 'points' AND sink_points IS NULL`;
      - `BEFORE UPDATE` and `BEFORE DELETE` refusing any change, so rows are immutable
        at the database level, not only because no code changes them.
    - Test each trigger. First check that Durable Object SQLite allows
      `CREATE TRIGGER`. (S9, 2026-12-21: it does, and `RAISE(ABORT)` too; migration 9
      uses both.)
  - Note from S7 (2026-12-19), on what the import validates beyond those triggers:
    - Check each `rules` row with `validateRules` (`src/games/validate.ts`), the check
      the app applies to rules it writes. A file with `('points', NULL)` is then refused
      with a message. Otherwise the trigger rolls it back as a 500.
    - `audit_log.target` is plain text with no foreign key, so nothing in the database
      checks it. Accept `rules:<id>` (added in S7) along with `player:<id>` and
      `invite:<id>`, or every export from a league that changed its rules is refused.
      Each `rules:<id>` and `player:<id>` must name a row in the file.
    - Invites are never exported (§3.9), so an `invite:<id>` target never resolves after
      an import. Accept it without a matching row. The audit page already shows the raw
      target when the invite is missing (`src/admin/audit.ts`).
  - Note from S8 (2026-12-20), on what the import validates beyond §3.9's list:
    - **Confirmations must agree with the status.** In the app, every player of a game
      has confirmed its current revision exactly when the game is `confirmed` or
      `voided`: the fourth confirmation confirms the game in the same transaction. The
      import must check this in both directions:
      - A `confirmed` or `voided` game without every player's confirmation at its
        revision would count in standings. That breaks the core invariant (CLAUDE.md).
      - A `pending` or `disputed` game that already has every confirmation could never
        be confirmed. A repeat confirm changes nothing (`confirmGame` in
        `src/games/service.ts`), so the game would sit pending until it expired, and a
        game everyone agreed on would never count.
      - `expired` and `withdrawn` games have fewer than all confirmations too: only open
        games can expire or be withdrawn.
    - **Reasons pass `parseReason`** (`src/games/validate.ts`), unchanged. That covers
      `dispute_reason` and, from S12, `void_reason`.
      - Refuse a reason that `parseReason` refuses or would change: control or bidi
        characters, untrimmed or uncollapsed whitespace, an empty string where the app
        stores NULL.
      - Otherwise a file could bring in the bidi controls the app refuses (security
        review of S8).
      - Reasons the app wrote come back unchanged, so the round trip still holds.
    - Tests: one import rejection case each for a confirmed game missing a confirmation,
      a pending game with every confirmation, and a reason with a bidi control.
  - Note from S9 (2026-12-21): migration 9's triggers on `games` and `game_players`
    (§3.7) shape how the import writes games.
    - Insert each confirmed or voided game's row before its players, give it four
      players, two a side, each once, and never `INSERT OR REPLACE` into `games` or
      `game_players` or set a `rowid`. The triggers refuse anything else.
    - Write each game and its four players in one transaction (`transactionSync`; one
      for the whole import is fine). A confirmed game left with three players makes
      `/standings` a 500 until its fourth is written (added after S9's fourth review,
      2026-12-21). Validation refuses a lineup that isn't two a side, with a message:
      `games_confirmed_lineup` checks a game becoming confirmed, not a confirmed row
      inserted before its players.
    - Also refuse, with rejection tests (added after S9's sixth review, 2026-12-21):
      - `dispute_by` or `dispute_reason` on a game that isn't disputed, withdrawn or
        expired, which the app never writes. S14's anonymization relies on it.
      - player or game ids that aren't positive safe integers. JS reads larger ones
        imprecisely, and S9's standings accept any whole id they are given.
    - Validation should refuse a file that would break them, with a message. As with
      migration 8's CHECKs (S6's note), a trigger would roll it back as a 500.
    - Don't import or write `stats_cache`, or S10's `history_cache` (added after S10,
      2026-12-22). Inserting confirmed games clears both, and on a fresh instance
      clearing an empty table writes nothing, so the import pays no rows written for
      them. The guards cost a few rows read per `game_players` row.
    - "Imported standings are identical" can compute standings inside the import's
      transaction: the kept row rolls back with a failed import.
  - Note from S10 (2026-12-22): the import is the only writer of a timestamp the app
    didn't take from its own clock, so it checks their range (§3.9).
    - `formatTime` (`src/views/time.ts`) throws a `RangeError` above 8.64e15 ms, the
      largest time a JS `Date` holds. A game with a `played_at` past that would make
      every page that shows it a 500: the game page, the home page lists, and each of
      its players' pages, whose Elo history shows when every game was played.
    - So refuse every timestamp outside 0 to the import time, with a message. The
      exception is `expires_at`, which must be `updated_at` + 7 days, as the app writes
      it.
    - Test: one rejection case for a `played_at` past the import time.
  - Note from S11 (2026-12-22): besides `startSeason` (`src/admin/seasons.ts`), the
    import is the only writer of `seasons` rows, so it checks what `startSeason` checks
    (§3.7 "Seasons"). It writes the rows directly, so nothing else does.
    - **Names pass `parseSeasonName`** (`src/seasons.ts`), unchanged, as reasons pass
      `parseReason` (S8's note). Refuse a name it refuses or would change: blank, over
      40 characters, a control, zero-width or bidi character, an empty key, untrimmed or
      uncollapsed whitespace, or "All time" in any case or width. Names the app wrote
      come back unchanged, so the round trip still holds.
    - **Names are distinct.** Refuse two seasons whose names have the same
      `displayNameKey`. `startSeason` refuses that with 409, and the picker would show
      two options alike.
    - **At least one season.** `currentSeasonId` and `resolvePeriod` throw on a league
      with no season. Recording a game, `/standings` and every player page would then
      500, with no fix in the app. Setup without an import creates Season 1; an import
      brings its own.
    - **Season ids are positive safe integers,** as player and game ids are (S9's note).
      A season's id is its `stats_cache` period and its `?season=` value, as a decimal
      string.
    - **The audit log.** Accept action `season.start` and target `season:<id>`, which
      must name a season in the file. Otherwise every export from a league that started
      a season is refused, as S7's note says of `rules:<id>`.
    - **No extra writes.** Each seasons row fires migration 11's `seasons_insert`. On a
      fresh instance it clears empty tables and writes nothing. Imported seasons don't
      count toward the day's bound (`seasons` in `rate_limits`, never exported), so an
      admin can start a season the day they import.
    - **`--phase import`** compares the imported standings at `?season=all` and
      `?season=1`, and checks the default is Season 2's empty table, as S16's note says
      of `after-restart`. That needs the export that `full` saves to be taken after its
      season step (the export is added to `full` in S14), so the file carries both
      seasons.
    - **Tests:** one rejection case each for a season name with a bidi control, a season
      called "All time", two seasons whose names share a key, a file with no seasons,
      and a `season:<id>` target that names no season in the file. The round-trip test
      covers a league with two seasons.
  - Note from S12 (2026-12-22): voided games add two checks.
    - **Void reasons pass `parseReason(value, { required: true })`**, not the optional
      mode that S8's note uses for `dispute_reason`. A reason of only U+200B passes
      migration 8's CHECK (1 to 200 characters) and the optional mode unchanged. The game
      page would then read "Voided <time> by <admin>: " with nothing after it. Required
      mode refuses a reason that is blank once format and default-ignorable characters
      are set aside, as the void form does (S12's security review). Refuse such a reason
      with a message. Reasons the app wrote come back unchanged, so the round trip still
      holds.
    - **The audit log.** Accept action `game.void` and target `game:<id>`, which must
      name a game in the file. Otherwise every export from a league that voided a game is
      refused, as S7's note says of `rules:<id>`.
    - **Tests:** one rejection case each for a void reason of only invisible characters
      and a `game:<id>` target that names no game in the file. The round-trip test
      covers a league with a voided game, so `game.void` rows are seen to pass.
  - Depends on: S14, S5
  - Tests: "export → import → export round-trips", "imported standings are
    identical", each import rejection case in §5, "a rejected import leaves the
    database empty"
  - Done when: the tests pass, and `e2e.mjs --phase import` passes in a fresh
    container.
    - Both done (2026-12-23):
      - `test/import.test.ts` and the full suite pass (365 tests), as does
        `npm run test:browser` (24 smoke, 2 recovery and 3 import cases).
      - `e2e.mjs --phase full --state <file>` passed against one scratch container.
        `--phase import` then passed against a second on a fresh volume, with the file
        `full` saved.
  - Notes from S15 (2026-12-23):
    - The import is `src/export/import.ts`. `parseImport` is pure: every check, no SQL.
      `readImport` adds the size and the file's hash. `writeImport` writes a checked
      file, synchronously, inside `finishImport`'s transaction (`src/auth/setup.ts`).
      The handlers are `setupImportOptions` and `setupImportRegister` in
      `src/auth/routes.tsx`. §3.9 "Settled in S15" has the flow and what is checked.
    - Decided with the user: an import writes at most 90,000 rows (§3.13 #22). Measured
      here: a player writes 4 rows, a rules or seasons or audit row 1, a game 3, a game
      player 3, a confirmation 2 (`IMPORT_ROW_COSTS`). So a confirmed game writes 23, as
      S10's count of 19 for a game recorded led us to expect. "the import writes the
      rows it counts" measures each table with `rowsWritten`.
    - Migration 13 adds the three triggers S7's note asks for, and a fourth,
      `rules_never_replaced`: a BEFORE INSERT refusing an existing id, since the delete
      half of an `INSERT OR REPLACE` skips delete triggers. Tested with each statement,
      the NULL case and the rowid aliases.
    - Each route now applies its own body limit (`Route.bodyLimit`, default
      `formBodyLimit`), in place of one middleware for every route, so the import routes
      can take 5 MB + 16 KB.
    - The tests' export is written out by hand (`validExport`, `test/helpers/import.ts`),
      not built from `src/export`, so the importer isn't checked against the exporter's
      own idea of a file. Each rejection test changes one thing in it and checks the
      message and that every table is still empty.
    - `e2e.mjs --phase import` needs `--state` with the `exportFile` and Ada's credential
      ID that `full` wrote. It checks the instance is a new one (another `instanceId`),
      compares All time and Season 1 with `full`'s and checks the default is Season 2's
      empty table. Ada's old passkey is then an unknown credential.
    - The setup page's two forms each take their name from their heading
      (`aria-labelledby`), so the browser tests can tell the two "Setup token" fields
      apart. `smoke.spec.ts`'s setup step now uses the "A new league" form.
    - S15's security review found a crafted file could leave a league that works but
      can't be afforded: unbounded seasons (each one more row in every pass), and
      anonymized names and audit details of any length. It also found that the row count
      missed what the first reads write, and that old invite entries in the audit log
      named new invites. Fixed here, each with a test that failed first. §3.9 and §3.13
      #23 record the rules.
    - For S16: `scripts/verify.sh` step 7 can run `--phase import` with the state file
      from step 4, on a second container with a fresh volume and its own token, as done
      here by hand.

- [x] **S16: Distribution and end-to-end verification** — `npm run verify` passes. This
  slice includes:
  - the README Deploy button;
  - `.dev.vars.example` (added early, 2026-12-22, so the secret rules could point at
    it; it names `SETUP_TOKEN` alone, as §3.10 needs). S16 checks the Deploy button
    prompts for it;
  - `docs/self-hosting.md` (update steps, HTTPS recipes for Cloudflare Tunnel, Caddy
    and Tailscale Serve, the PWA checklist). Each recipe forwards the original `Host`
    header and says how (§3.10);
  - `docs/ci/release.yml` drafted and `zizmor` clean, for a person to move into
    `.github/workflows/`;
  - the image running as non-root;
  - `scripts/verify.sh`.
  - Depends on: S1–S15
  - Tests: "e2e full phase passes in the container", "after-restart phase passes",
    "recover phase passes after a restart with a new token" (§6 step 6; added in S5,
    2026-12-19), "import phase passes in a fresh container", "full phase passes on
    wrangler dev", "browser smoke test passes" (§6 step 1), `zizmor docs/ci` reports
    nothing
  - Decide before building `after-restart` (noted in S5, 2026-12-19): checking that
    sessions survive a restart needs a session cookie from `full` in the state file,
    which is a working credential on disk. The S5 `recover` phase avoided the same
    problem for the passkey by saving only its credential ID and user handle. A session
    has no such stand-in. Suggested: save cookies only when `--base` is `localhost`, so
    `full` run against a real deployment never leaves a live session on disk.
  - Note from S11 (2026-12-22): `e2e.mjs --phase full` ends by starting Season 2. After
    it, the default `/standings` is Season 2's table, and it is empty.
    - Every later phase that checks "the standings are identical" (§6 step 5's
      `after-restart`, step 7's `import`) compares `?season=all` and `?season=1`. Ada
      and Bo are 1016 and Cy and Di 984 in both. The phase also checks that the default
      is Season 2's "No confirmed games yet." Comparing only the default would pass on
      an empty table and prove nothing.
    - Reuse `standings(request, cookie, season)` in `e2e.mjs`, as its `seasons` step
      does: it checks that the picker shows the period asked for.
    - §6 steps 4, 5 and 7 say the same (updated after S11, 2026-12-22): step 4 lists the
      season step before the export, and steps 5 and 7 say which periods they compare.
  - Note from S12 (2026-12-22): `e2e.mjs --phase full` has no void, on purpose, and §6
    step 4 lists none.
    - Voiding the 8–6, its one confirmed game, would empty All time and Season 1. The
      comparisons in `after-restart` and `import` would then pass on empty tables and
      prove nothing, as S11's note says of comparing only the default.
    - `test/void.test.ts` and the browser smoke case cover the void.
    - If a void is wanted in `full`, void an extra game confirmed for it, so the
      standings the later phases compare stay as they are. Then add it to §6 step 4.
  - Note from S13 (2026-12-23):
    - The "Passkeys need HTTPS" notice on the setup, sign-in and invite pages links to
      `https://github.com/beerdie-app/beerdie-app/blob/main/docs/self-hosting.md#https`.
      The link is `HTTPS_RECIPES` in `src/views/https-notice.tsx`.
      - So `docs/self-hosting.md` needs a heading whose GitHub anchor is `https`: plain
        `## HTTPS`, with the three recipes under it.
      - A heading such as "HTTPS for Docker" gets the anchor `#https-for-docker`, and the
        link would open at the top of the file.
      - If the heading or the repo moves, update the constant, and the notice that
        `test/pwa.test.ts` expects.
    - The manual PWA checklist, moved here from S13's Done-when (2026-12-23). It goes
      in `docs/self-hosting.md`, and §6 "Manual" walks through it before archiving:
      - setup and sign-in with a real platform passkey: iCloud Keychain on iOS, and
        Google Password Manager on Android;
      - installing to the home screen: Chrome on Android, and "Add to Home Screen" in
        iOS Safari;
      - in iOS Safari, a page opened earlier read offline with its "as of" banner, and
        the write forms disabled;
      - over plain HTTP on a LAN address, the passkey pages showing "Passkeys need
        HTTPS";
      - the badge showing the waiting count, where a browser supports one (§2 "where
        supported"). Sources checked on 2026-12-23:
        - It shows on an app installed from desktop Chrome or Edge on Windows or macOS,
          but not on Linux.
        - iOS 16.4+ supports it for installed apps, but MDN ties it there to
          notification permission. The app never asks for that, since push is out of
          scope (§2).
        - Sources disagree on Chrome for Android: Chrome's docs and MDN say no, and
          caniuse lists it from version 157. Try it, and record what happens.
    - The checklist's HTTPS item needs the app over plain HTTP on a LAN address. Host
      pinning (§3.4) redirects every other host to `PUBLIC_ORIGIN`, so that run sets
      `PUBLIC_ORIGIN` to the LAN address, such as `http://<LAN address>:8080`. Say so in
      the checklist.
  - Done when: `npm run verify` exits 0 with its output shown, the manual Cloudflare
    Deploy-button run passes, and `e2e.mjs --phase health` passes through each HTTPS
    recipe. That last check is manual, since Tunnel and Serve need accounts. A
    rewritten `Host` fails it, because `/health` then answers 308.
    - Changed 2026-12-23, at the user's request: the Deploy-button run and the
      Tunnel and Serve checks moved to §6 "Manual", as S13's phone checklist did. §6
      already ran the Deploy button before archiving. It now also checks the
      `SETUP_TOKEN` prompt, the build on Node 24 and the update steps, and runs
      `--phase health` through Tunnel and Serve. Both need accounts. Caddy, which needs
      none, passed here.
    - The rest passes (2026-12-23): `npm run verify` exits 0, its output shown in the
      session, and `test/distribution.test.ts`.
  - Notes from S16 (2026-12-23):
    - Decided with the user (the "Decide before building `after-restart`" item above):
      - `full` keeps the four session cookies in the state file only when `--base` is
        `localhost`, `127.0.0.1` or `[::1]`. Any other host, 127.0.0.2 included, counts
        as remote.
      - Otherwise it drops any left by an earlier run.
      - The state file is written to a new file that only that run can have created
        (`wx`, mode 0600), then renamed over the old one. In a shared directory the
        rename fails, rather than replace another user's file.
      - The sessions' origin goes with them (`sessionsOrigin`). `after-restart` refuses
        any other `--base`, and any non-loopback one, before it sends a request.
      - Checked by hand against `wrangler dev` on 127.0.0.2: no sessions kept, a stale
        one dropped, and `after-restart` refused. A 0644 state file was replaced by a
        0600 one. Sessions from `localhost:8080` were refused for `127.0.0.1:8080`.
    - `after-restart` checks `/health` as the health phase does: `instanceId` unchanged,
      and the embedded asset with its 304. It checks that Ada's, Bo's, Cy's and Di's
      sessions still land on the home page. It compares the standings as S11's note asks
      (`expectFullStandings`, shared with `import`).
    - Decided with the user: the Cloudflare update steps (§3.10). `docs/self-hosting.md`
      resets the Deploy flow's copy once, to a release published after the deploy. From
      then on it fast-forwards from release tag to release tag (`git fetch upstream
      --tags`, `git merge --ff-only vX.Y.Z`), never to `main`; changed to tags at the
      user's request the same day.
      - Tried in a scratch repo, with a copy that has no shared history. The first
        merge refuses ("unrelated histories"); a merge to a fetched annotated tag
        fast-forwards, with no merge commit; one to an older tag is "Already up to date".
      - The force push wasn't run: the repo's guard hook blocks every force push, a
        scratch remote included.
    - `verify.sh`:
      - It builds the image through `docker/compose.scratch.yml` and runs each container
        step as compose project `beerdie-verify` (§6 step 2).
      - It runs zizmor on each `docs/ci/*.yml` by name (§6 step 1). Given `docs/ci`,
        zizmor exits 3 with "no inputs collected".
      - zizmor found that `actions/setup-node` v7 caches unless
        `package-manager-cache: false`, a cache-poisoning risk in a release. Fixed, as
        were its two pedantic findings (a concurrency group, and comments on the
        permissions).
    - `release.yml`:
      - It pins each action by SHA, taken from that action's own repo with `gh api`:
        checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2 and
        download-artifact v8.0.2. Each is older than the 7-day cooldown.
      - The tag must be `v<major>.<minor>.<patch>`, on a commit on `main`, and name a
        version not yet published. The pushed digest goes in the run's summary, and
        `docs/self-hosting.md` shows leagues how to pin it.
      - Its header says a repository tag ruleset must limit `v*` tags to maintainers
        before it moves in. A tag runs the workflow file in its own commit, so the
        checks above catch mistakes, not an attacker.
      - A local build for both platforms with the pinned BuildKit gave amd64 and arm64
        images, each running as 65532:65532.
    - `test/distribution.test.ts` holds the files to what readers and builds rely on:
      - the `## HTTPS` anchor the notice links to;
      - each recipe saying how it forwards `Host`;
      - the Deploy button's URL;
      - `.dev.vars.example` naming `SETUP_TOKEN` alone, with its Deploy-flow
        description in `package.json` (`cloudflare.bindings`);
      - the Dockerfile's `USER`;
      - the parts of `.claude/rules/ci.md` that zizmor doesn't enforce. It accepts
        `actions/*` pinned by tag.
    - The HTTPS recipes:
      - Caddy was tested here, since it needs no account. Caddy with `tls internal` ran
        in front of a scratch container with `PUBLIC_ORIGIN=https://localhost:8443`, and
        `--phase health` passed. With `header_up Host {upstream_hostport}` it got a 308
        back to the same URL.
      - For Tunnel and Serve, the Host handling was read in their source. cloudflared
        sets Host only for `httpHostHeader` (`ingress/origin_proxy.go`). Tailscale
        keeps `r.In.Host`, except for a Unix-socket target (`ipn/ipnlocal/serve.go`).
    - S16's security review found nothing Critical or High. Fixed here:
      - the release tag checks and the ruleset note above;
      - the state file's write and its origin binding;
      - `verify.sh` failing when anything already answers on 8080 or 8787, or when the
        scratch wrangler has died;
      - in `docs/self-hosting.md`, backups made into a 0700 directory (`docker cp`
        keeps the files' 0644), `--force-with-lease`, an export before the reset, the
        reset's claim hedged until a real run confirms it, and the PWA HTTP item kept off
        the real league.
    - From that review:
      - The user decided that Cloudflare leagues follow release tags, as Docker leagues
        do (the note above).
      - Build provenance, added at the user's request the same day (§3.10 "Signing"):
        - `.claude/rules/ci.md` now allows `id-token: write` on a job whose only step is
          `actions/attest`.
        - `actions/attest` v4.2.2 is pinned by SHA, taken from its own repo. Its README
          calls `actions/attest-build-provenance` a wrapper for new code to skip.
        - `artifact-metadata: write` is left out: per the action's README it's only for
          a storage record, which needs `push-to-registry`, and that is off.
        - The verify command's flags were checked against `gh attestation verify
          --help` (gh 2.108.0), and the digest command against a public image.
        - zizmor (pedantic) is clean. `test/distribution.test.ts` checks that the
          attest job alone holds `id-token: write`, runs only that action, and signs
          the digest `publish` pushed.
      - Two minor points first skipped, then done at the user's request the same day:
        - The rule the review proposed for `.claude/claude-security-guidance.md`: a script
          that saves a credential creates the file with `{ flag: "wx", mode: 0o600 }`
          and renames it into place, and saved sessions go only to their own origin.
          - The file was already 15 characters past the security-guidance plugin's
            cap, which cuts it at 8,192 characters after its own heading. So the
            plugin's reviews had been losing the end of the last rule.
          - Its header comment moved to `.claude/SETTINGS-NOTES.md` to make room, and
            it now stands at 8,174.
          - `test/security-guidance.test.ts` fails if it outgrows the cap again.
        - `verify.sh` step 8 fails unless wrangler's log names `dev.env`, and nothing
          else, as where its secrets came from (§6).
          - Tried on a scratch app with a throwaway `.dev.vars`. Without `--env-file`,
            wrangler 4.173.1 logs "Using secrets defined in .dev.vars", and the check
            fails. With it, the log names the env file, and the check passes.
          - A log with no such line fails too, so a changed message can't pass
            unchecked.
    - The workflow move (2026-12-23):
      - The user reviewed `docs/ci/release.yml` and moved it to
        `.github/workflows/release.yml` unchanged.
      - `verify.sh` now runs zizmor on `.github/workflows/` as well as on any drafts in
        `docs/ci/`. The test reads the workflow from its new path.
      - The user then updated the workflow's header, which had read as a draft, with
        text Claude suggested. Claude can't edit `.github/workflows/`.
      - The `release` tag ruleset, as checked with `gh api` that day:
        - It was first disabled, and only blocked deleting and force-pushing tags.
          Anyone with write access could still push a tag whose commit carries an
          edited workflow.
        - At Claude's prompting, the user made it active, added "Restrict creations" and
          "Restrict updates", and gave the admin role a bypass. It now covers every tag
          with all four rules, as the workflow's header requires.
        - The API hides the bypass list from accounts that can't edit the ruleset, so
          the bypass rests on the user's word. The agent account, with push access but
          not admin, gets `current_user_can_bypass: never`: it can't create or move a
          release tag.
    - For the Deploy run in §6 "Manual": Workers Builds defaults to Node 24 and npm 10,
      not 26 and 11, and `engines` doesn't change that. The build should work on 24,
      since it only runs `scripts/build-assets.mjs` and wrangler. If it fails, try
      `.node-version` (or `NODE_VERSION`) set to 26 first.
      - It passed on 2026-12-27, on Node 24.22.1 and npm 10.9.2, with only an
        `EBADENGINE` warning. A `NODE_VERSION=26` trial on the test Worker is set for
        the v0.1.1 upgrade. If it passes, a `.node-version` of 26 follows in the next
        release (§3.10).

- [x] **Final: Verify the spec is fully implemented** — every item in this spec is
  checked against the code, with evidence, and the results recorded below.
  - Depends on: every numbered slice
  - Tests: the full suite, and the Verification procedure end to end
  - Done when: the Verification report shows nothing missing or different

## Verification report

Checked 2026-12-25, in the Final slice. Each item of §2–§6 is listed with its evidence: a
`path:line`, a test (`file` › "name"), or `npm run verify` output. Every test named here
passes. A status is **done**, **missing** or **differs**. Four gaps the check found were
closed in Final, with a test each, and are marked "closed in Final".

`npm run verify` ran twice. It exited 0 before the Final changes (383 tests) and again
after them (387 tests), each time with 29 browser cases, zizmor clean, and every e2e phase
passing.

### §2 In scope

| # | Item | Evidence | Status |
| --- | --- | --- | --- |
| 1 | One deployment = one league in one SQLite-backed DO | `src/index.ts:14` (`idFromName("league")`); `wrangler.jsonc:18` (`new_sqlite_classes`) | done |
| 2 | One bundle on Workers and on `cloudflare/workerd` in Docker, data on a volume | `Dockerfile:8-11` runs `dist/index.js`; `docker-compose.yml:27`; verify step 4 (container) and step 8 (wrangler dev) run e2e `full` | done |
| 3 | `SETUP_TOKEN` bootstrap; recovery by rotating it | `test/setup.test.ts` › "setup creates an admin, season 1, default rules and a session"; `test/recovery.test.ts` › "rotated token reopens setup once and revokes the chosen player's old passkeys"; e2e `recover` | done |
| 4 | Passkey sign-in, single-use invites, no email or passwords | `test/webauthn-authentication.test.ts` › "signs in with ES256"; `test/invites.test.ts` › "invite works once" | done |
| 5 | Player and admin roles, several admins, last admin protected | `test/admin-players.test.ts` › "promote and demote admins", "cannot demote or remove the last admin" | done |
| 6 | Admin: invite, re-enroll, promote/demote, remove (anonymize then or later), rules, seasons, void, audit log, export | Routes `src/http/routes.ts:125-154`; `test/invites.test.ts` › "admins list and revoke open invites"; `test/admin-players.test.ts` › "re-enroll invite revokes old passkeys and sessions", "anonymized player shows as Former player N", "a removed player can be anonymized later", "every admin action writes an audit row"; `test/rules.test.ts` › "rules change inserts an immutable row and an audit entry"; `test/seasons.test.ts` › "starting a season inserts a row and an audit entry"; `test/void.test.ts` › "voided game leaves standings"; `test/export.test.ts` › "export includes every listed table" | done |
| 7 | Recording: four distinct active players, two teams, score, points and sinks | `test/games.test.ts` › "submit records the submitter's confirmation"; `test/validate.test.ts` › "a duplicate player", "fewer than 4 players" | done |
| 8 | League rules; scores validated against the rules in effect | `src/games/validate.ts:264`; `test/lifecycle.test.ts` › "edit revalidates against current rules" | done |
| 9 | Lifecycle: pending → confirmed at 4/4, reject → disputed, edit, withdraw, 7-day expiry, void | `test/lifecycle.test.ts` (23 tests); `test/void.test.ts` | done |
| 10 | In-app badge and "waiting for you" list, no push | `test/games.test.ts` › "pending game appears in the other three's waiting list and badge", "every member page shows the waiting count"; `test/browser/smoke.spec.ts` › "the app badge shows the waiting count" | done |
| 11 | Standings per season and all time: Elo, W–L, win %, PF/PA, +/-, points per game, sinks | `test/standings.test.ts` › "equal teams move by exactly 16" (headings and rows); `test/seasons.test.ts` › "all time spans seasons" | done |
| 12 | Pair standings at 3+ games together | `test/players.test.ts` › "pairs appear only at 3 games" | done |
| 13 | Player page: stats row, Elo history table, partners, opponents, recent games | `test/players.test.ts` › "partner and opponent tables match the fixture", "elo history lists rating after each game", "the player page lists the last 20 games of every status" | done |
| 14 | Admin-defined seasons reset standings and Elo; All time always available | `test/seasons.test.ts` › "new season resets elo to 1000", "the season picker lists every season, the current one by default" | done |
| 15 | Members only, except sign-in, setup, invite, `/health` and assets | Public routes are `/health`, `/setup*`, `/signin*`, `/invite*` only (`src/http/routes.ts:76-99`); `test/routes.test.ts` › "anonymous requests reach only public routes" | done |
| 16 | PWA: installable, cached shell and pages with "as of", writes need a connection, app badge | `test/browser/smoke.spec.ts` › "Chrome reports the app installable", "offline, a cached member page shows the 'as of' banner", "write forms are disabled offline", "the app badge shows the waiting count" | done |
| 17 | JSON export (admins); import only during `/setup` on a fresh instance | `test/export.test.ts`; `test/import.test.ts` › "import is refused when the instance already has players"; e2e `import` | done |
| 18 | Distribution: Deploy button, multi-arch GHCR image (release workflow), update and HTTPS docs | `README.md:7`; `.github/workflows/release.yml`; `docs/self-hosting.md`; `test/distribution.test.ts` (17 tests) | done |

### §2 Out of scope (nothing built)

| # | Item | Evidence | Status |
| --- | --- | --- | --- |
| 1 | Push, email, SMS, third-party messaging | No `PushManager`, `Notification`, `showNotification`, mail or SMS code in `src/` or `public/` (`rg`) | done |
| 2 | Public standings, share links, indexing | No public route beyond §2's list (`src/http/routes.ts:76-99`); `X-Robots-Tag` on every response, assets included (`src/http/middleware.ts:18`, `src/assets.ts:42`) | done |
| 3 | Recording offline, Background Sync | No `sync` handler in `public/sw.js`; write forms disabled offline (`public/app.js:216-240`) | done |
| 4 | Fixed teams, tournaments, brackets, scheduling | No such table (row 3.3a) or route | done |
| 5 | More than one league per deployment | One DO name (`src/index.ts:14`) | done |
| 6 | Detailed stat events, configurable counters | `game_players` holds `points` and `sinks` only | done |
| 7 | Backdating | `played_at` is set to `now` at submit (`src/games/service.ts:303-311`); the form has no date field | done |
| 8 | Force-confirm; editing a confirmed game | No route; edits need `pending` or `disputed`; trigger `games_closed_update` (`src/db/migrations.ts:486`) | done |
| 9 | Self-service "add another device" | No route | done |
| 10 | Moving to a new domain with passkeys | No tool; the RP ID is the pinned origin's host | done |
| 11 | Charts | No `<svg>`, `<canvas>` or chart code; Elo history is a table | done |
| 12 | TLS proxy or `cloudflared` in Docker | `docker-compose.yml` has one service | done |
| 13 | workerd cluster mode, shared volume | One worker service in `docker/config.capnp` | done |
| 14 | Scheduled backups, point-in-time recovery tooling | None; backups are documented by hand (`docs/self-hosting.md:209-223`) | done |
| 15 | Attestation other than `none`; algorithms other than ES256/RS256 | `src/auth/webauthn.ts:297-299`; `test/webauthn-registration.test.ts` › "rejects an attestation format other than none", "rejects an unsupported algorithm" | done |
| 16 | A full browser suite; a PR CI workflow | 29 Chromium cases in three specs; `.github/workflows/` holds `release.yml` only | done |
| 17 | IP-based rate limits; storing IPs or user agents | No `CF-Connecting-IP`, `X-Forwarded-*` or `User-Agent` read (`rg`); no such column | done |
| 18 | Internationalisation | None (`src/views/time.ts:1`) | done |

### §3 Design

| # | Decision | Evidence | Status |
| --- | --- | --- | --- |
| 3.1a | One DO holds the league; reads and writes serialized | `src/league.ts:17-19` | done |
| 3.1b | Thin Worker entry: assets, else forward to the DO | `src/index.ts:9-24` | done |
| 3.1c | Assets embedded by `build.command` into `src/generated/assets.ts` | `wrangler.jsonc:11-14`; `scripts/build-assets.mjs`; `test/assets.test.ts` › "serves embedded assets with ETag and 304" | done |
| 3.1d | One build, two hosts, no `nodejs_compat` | `wrangler.jsonc` (no compatibility flags); verify step 2 builds `dist/` and the image from it | done |
| 3.1e | Docker: base pinned by digest; `enableSql`, `localDisk`, socket 8080, `fromEnvironment`, `RUNTIME = "docker"` | `Dockerfile:8`; `docker/config.capnp:12,23,25,30-32` | done |
| 3.1f | Same compatibility date in both configs | `test/config.test.ts` › "docker config and wrangler config share a compatibility date" | done |
| 3.1g | No alarms or cron: expiry applied before reads of games | `src/games/service.ts:125-130`; `test/lifecycle.test.ts` › "expires exactly at expires_at" | done |
| 3.2a | Ordered migrations in `blockConcurrencyWhile`, each in a transaction with its `schema_migrations` row | `src/db/migrate.ts:20-43`; `src/league.ts:30-33` | done |
| 3.2b | Forward-only; a newer database gets 503 on every DO route, assets still served | `src/db/migrate.ts:33`; `src/league.ts:67`; `test/migrations.test.ts` › "refuses to serve when the database schema is newer than the code" | done |
| 3.2c | A new image migrates on first request | The DO constructor; verify step 5 `/health` reports schemaVersion 13 | done |
| 3.3a | 17 tables, columns as listed | `test/migrations.test.ts` › "applies migrations to an empty database"; every table's columns, read with `node:sqlite` from `src/db/migrations.ts`, match the table | done |
| 3.3b | `season_id` fixed at submit; edits update `rules_id`; `winner` stored | `src/games/service.ts:303-311,502`; `test/seasons.test.ts` › "an edit after a new season keeps the game's season"; `test/rules.test.ts` › "pending game keeps its rules_id" | done |
| 3.4a | Origin from `PUBLIC_ORIGIN`, else the first setup; 308 for GET, 403 otherwise | `src/config.ts:39-61`; `src/auth/setup.ts:321`; `src/http/middleware.ts:109-119`; `test/origin.test.ts` › "origin is pinned from the setup request", "foreign host is redirected or refused" | done |
| 3.4b | Docker with `PUBLIC_ORIGIN` unset or `""` serves the configuration-error page; `SETUP_TOKEN` read the same way | `src/config.ts:21-23,45-51`; `test/origin.test.ts` › "docker mode with an unset or empty PUBLIC_ORIGIN serves the configuration-error page"; `test/config.test.ts` › "reads a null or empty setting as unset" | done |
| 3.4c | Token of 32+ characters, 8+ distinct, else refused with the `openssl` hint | `src/auth/setup.ts:38-46`; `src/views/setup.tsx:155`; `test/setup.test.ts` › "setup refuses when the token is unset or weak" | done |
| 3.4d | Constant-time hash compare; wrong tokens counted, 429 after 5 in 15 minutes, the right token always accepted | `src/auth/setup.ts:98-103`; `src/auth/rate-limit.ts:11`; `test/setup.test.ts` › "wrong token is 403 and the sixth failure is 429", "the correct token works while the failure limit holds" | done |
| 3.4e | Setup makes an admin, Season 1, default rules, stores the token hash; an import uses the file's seasons and rules | `src/auth/setup.ts:71,288-316`; `test/import.test.ts` › "the importer becomes the admin, with the league's only passkey" | done |
| 3.4f | `/setup` 404 while the token is any used one, read without surrounding whitespace | `src/auth/setup.ts:57-72`; `src/config.ts:44`; `test/recovery.test.ts` › "a token that setup or a recovery used never reopens setup", "whitespace around a used token doesn't reopen setup" | done |
| 3.4g | Recovery: name typed, user handle kept, old passkeys, sessions and links revoked, audited, rechecked in its transaction, dropped on removal, "setup token" in italics | `src/auth/setup.ts:280-296`; `src/views/admin.tsx:457`; `test/recovery.test.ts` (11 tests); `test/admin-players.test.ts` › "the audit log tells a recovery from a player named Setup token" | done |
| 3.4h | Invite: 32-byte token, SHA-256 stored, 7 days, once; link in the fragment, posted by `app.js`, then taken out of the address bar (Final) | `src/auth/invites.ts:45,125-126`; `src/admin/routes.tsx:90`; `public/app.js:172-182`; `test/invites.test.ts`; `test/browser/smoke.spec.ts` › "the invitee opens the link, creates a passkey and is signed in" | done |
| 3.4i | Re-enroll revokes passkeys and sessions, keeps the handle, one open per player, audited, revokes the player's links | `src/auth/invites.ts:178,385-396`; `test/admin-players.test.ts` › "re-enroll invite revokes old passkeys and sessions", "a player has at most one open re-enroll link", "re-enrolling revokes the links the player created" | done |
| 3.4j | Demote or remove revokes the admin's links; promote revokes the player's re-enroll link | `src/admin/players.ts:49,76,125-126`; `test/admin-players.test.ts` › "demoting or removing an admin revokes the links they created", "promoting a player revokes their open re-enroll link" | done |
| 3.4k | Failed redemptions: 429 after 20 in 15 minutes, a valid invite always works; admins list and revoke | `src/auth/invites.ts:293-295`; `test/invites.test.ts` › "21st failed redemption is 429", "a valid invite works while the failure limit holds" | done |
| 3.4l | Registration options: `none`, resident key and UV required, ES256 and RS256 | `src/auth/webauthn.ts:66-75` | done |
| 3.4m | Discoverable sign-in; `userHandle` maps to `webauthn_user_id` | `src/auth/signin.ts:74-90` | done |
| 3.4n | Every verification check, the minimal CBOR decoder, DER to raw, sign count, removed players; the recheck by credential id (Final) | `src/auth/webauthn.ts:285-318,399-439`; `src/auth/cbor.ts`; `src/auth/signin.ts:103-114`; `test/webauthn-registration.test.ts` (27), `test/webauthn-authentication.test.ts` (27), `test/cbor.test.ts` (12), `test/der.test.ts` (2) | done |
| 3.4o | Challenges last 5 minutes and are deleted on use | `src/auth/webauthn.ts:10`; `src/auth/signin.ts:57-65` | done |
| 3.4p | Sessions: 32-byte token, SHA-256, `__Host-bd_session` (`HttpOnly`, `Secure`, `Lax`, `/`), 90 days sliding after a day, sign-out deletes row and cookie, a new session deletes expired ones | `src/auth/session.ts:7-19,37-63,94-98,139-140`; `test/sessions.test.ts` (4 tests); `test/browser/smoke.spec.ts` › "setup registers a passkey and lands signed in" (cookie flags) | done |
| 3.4q | CSRF: unsafe methods need `Origin` equal to the pinned origin | `src/http/middleware.ts:123-129`; `test/origin.test.ts` › "POST without matching Origin is 403" | done |
| 3.4r | Access level on every route, startup fails without; route walk; service checks session and role; participant and submitter from `:id` | `src/http/routes.ts:157-196`; `src/admin/access.ts:24`; `test/routes.test.ts` (6 tests); `test/admin-players.test.ts` › "an admin action is refused once the session behind it is gone" | done |
| 3.5a | Submitting: submitter plays, four distinct active players, auto-confirm, times, season and rules | `src/games/service.ts:280-320`; `test/games.test.ts` › "submit records the submitter's confirmation" | done |
| 3.5b | 10 open games per submitter, then 429 | `src/games/service.ts:24,288-289`; `test/games.test.ts` › "11th open game is 429" | done |
| 3.5c | 50 games recorded or edited per player per UTC day; only successes count; fails closed if the clock goes back | `src/games/service.ts:31,292,488`; `src/auth/rate-limit.ts:43-73`; the six daily-cap tests in `test/games.test.ts` | done |
| 3.5d | Confirming: pending only, revision or 409, idempotent, the 4th confirms in the same transaction | `src/games/service.ts:403-442`; `test/lifecycle.test.ts` | done |
| 3.5e | Rejecting: non-submitter, pending, reason ≤ 200 code points, no control or bidi, revision or 409, `<bdi>`, expiry kept | `src/games/service.ts:445-470`; `src/games/validate.ts:401`; `test/lifecycle.test.ts` › "reject makes it disputed", "a reject reason is optional, at most 200 characters, and has no control characters" | done |
| 3.5f | Editing: submitter, revalidated, revision + 1, confirmations cleared, auto-confirm, pending, 7 days, `played_at` kept, revision or 409 | `src/games/service.ts:472-520`; `test/lifecycle.test.ts` › "edit clears confirmations and bumps revision" | done |
| 3.5g | Withdrawing: submitter, pending or disputed | `test/lifecycle.test.ts` › "only the submitter edits or withdraws"; `test/browser/smoke.spec.ts` › "the submitter withdraws an open game" | done |
| 3.5h | Voiding: admins, confirmed only, required reason, 10 per UTC day league-wide, audited | `src/admin/games.ts:28-70`; `test/void.test.ts` (12 tests) | done |
| 3.5i | Removed players can't confirm; their open games expire | Removal revokes sessions (`src/admin/players.ts:124`); `test/validate.test.ts` › "a removed player, or an id that is no player's" | done |
| 3.6a | Rules settings: ranges, defaults, immutable rows with audit, identical 409, `sink_points` only under `points` | `src/admin/rules.ts:23-55`; `src/games/validate.ts:28,349-371`; `src/db/migrations.ts:531-548`; `test/rules.test.ts` (7 tests) | done |
| 3.6b | Common checks and ranges | `test/validate.test.ts` › "points must sum to team score", "scores, points and sinks must be whole numbers in range" | done |
| 3.6c | `finished` and `in_play` | `src/games/validate.ts:72-80` | done |
| 3.6d | `tally`, `points` (with the search over states), `ends_game` | `src/games/validate.ts:157-260`; `test/validate.test.ts` (28 tests) | done |
| 3.6e | Validator result; the form re-renders with errors by the fields | `src/games/validate.ts:60`; `test/games.test.ts` › "an invalid game re-renders the form with errors next to the fields" | done |
| 3.7a | Period: a season or all time, confirmed games only | `test/standings.test.ts` › "only confirmed games count" | done |
| 3.7b | Elo 1000, K = 32, `(played_at, id)` order, team mean, both players move alike | `src/stats/elo.ts:6-38`; `src/stats/standings.ts:65`; `test/standings.test.ts` › "elo is zero-sum", "confirmation order does not change ratings" | done |
| 3.7c | Kept pass in `stats_cache` and `history_cache`, cleared by triggers; closed games guarded; `TALLY_VERSION`; no names kept | `src/db/migrations.ts:288-464`; `src/stats/standings.ts:337,469-520`; `test/standings.test.ts` › "standings are recomputed only when the confirmed games change", "the kept pass is pinned to TALLY_VERSION"; `test/migrations.test.ts` › "a confirmed or voided game keeps its players and is never deleted" | done |
| 3.7d | Standings row, rounding, shared ranks, labels | `src/views/standings.tsx:100-130`; `test/standings.test.ts` › "equal teams move by exactly 16", "removed and anonymized players are labelled" | done |
| 3.7e | Pairs table | `test/players.test.ts` › "pairs appear only at 3 games", "pair order is irrelevant" | done |
| 3.7f | Player page contents, order, 404 | `test/players.test.ts` (7 tests) | done |
| 3.7g | Seasons: names, 409 duplicates, audit, one a UTC day, the picker, `?season=`, links keep their season | `src/seasons.ts`; `src/admin/seasons.ts:19-60`; `test/seasons.test.ts` (16 tests) | done |
| 3.8a | Hono JSX only, no `dangerouslySetInnerHTML`, no inline script | None in `src/` (`rg`); CSP `script-src 'self'` (`src/http/middleware.ts:12`) | done |
| 3.8b | Plain forms, POST-redirect-GET, one `// @ts-check` script | `public/app.js:1`; `test/lifecycle.test.ts` › "confirming twice is idempotent" (303s) | done |
| 3.8c | Pages for public, members and admins | `src/http/routes.ts:76-154` | done |
| 3.8d | Waiting count in every member page's nav; the app badge | `src/views/layout.tsx:64-67,100`; `public/app.js:271-275`; `test/games.test.ts` › "every member page shows the waiting count" | done |
| 3.8e | Service worker: shell precached; member navigations network-first with the banner; never `/setup`, `/invite`, `/signin`, `/admin/export` or non-GET; forms disabled offline; sign-out clears caches | `public/sw-policy.js:12-61`; `public/sw.js`; `public/app.js:216-267`; `test/pwa.test.ts` (9 tests). The shell is the script, manifest, icons and offline page. §3.8 names CSS too, but there is no stylesheet: §3.11 lists `public/styles.css` as planned, and no slice builds it | done |
| 3.8f | Not a secure context: "Passkeys need HTTPS", linking the recipes | `src/views/https-notice.tsx:5`; `public/app.js:194-203`; `test/browser/smoke.spec.ts` › "insecure context shows the passkeys-need-HTTPS page" | done |
| 3.9a | Export: name, attachment, format, tables and columns, no user handle, expiry first, `private, no-store`, 3 a day, no audit row, other sites and prefetches refused | `src/export/export.ts:19-130`; `src/admin/routes.tsx:230-250`; `test/export.test.ts` (6 tests) | done |
| 3.9b | Import: setup only, fresh, after the token; 5 MB; every check; one transaction; the importer names themselves; two steps with the file's hash; 90,000 rows; 100 seasons; new user handles; no audit row | `src/export/import.ts:17,28,59,579-717`; `src/auth/setup.ts:177,333-377`; `src/auth/routes.tsx:120`; `test/import.test.ts` (42 tests); e2e `import`; `test/browser/import.spec.ts` | done |
| 3.10a | Deploy button; it prompts for `SETUP_TOKEN` | `README.md:7`; `.dev.vars.example`; `package.json:22-28`; `test/distribution.test.ts` › "the README's button deploys this repository", "prompts for SETUP_TOKEN alone, with no value and a description". Run on a test account 2026-12-27, prompt included (§6 Manual, below) | done |
| 3.10b | Cloudflare updates go from release tag to release tag; the first resets once | `docs/self-hosting.md:54-132`; `test/distribution.test.ts` › "updates a Cloudflare league to a release tag, never to main", and the nine "a Cloudflare league, as the Deploy run found it" tests. The first reset was confirmed on the test copy on 2026-12-28. The fast-forward waits for v0.1.1 (§6 Manual, below) | done |
| 3.10c | Docker image from GHCR with the volume and env; updated by its tag; runs as non-root | `docker-compose.yml:15-27`; `Dockerfile:16`; `test/distribution.test.ts` › "updates a Docker league by its image tag", "the image runs as a numeric non-root user"; verify step 3 "the container runs as 65532:65532". `ghcr.io/beerdie-app/beerdie-app:0.1.0` was pulled from GHCR without signing in for the Tunnel and Serve runs (§6 Manual, below) | done |
| 3.10d | HTTPS recipes for Tunnel, Caddy and Serve, each forwarding `Host` | `docs/self-hosting.md:230-338`; `test/distribution.test.ts` › "has the three HTTPS recipes, each saying how it forwards the original Host". Caddy was run in S16. Tunnel and Serve were run on 2026-12-31, with the steps as written (§6 Manual, below) | done |
| 3.10e | Release workflow: `v*` tags, tests, multi-arch buildx to GHCR, signed provenance, SHA pins, least permissions, zizmor clean | `.github/workflows/release.yml`; the eight release tests in `test/distribution.test.ts`, the repository guard among them (2026-12-31); verify step 1 zizmor "No findings to report". The first release, `v0.1.0`, ran on 2026-12-27, and `gh attestation verify` passed on its image (§6 Manual, below) | done |
| 3.10f | Dependabot `npm` and `docker` with a 7-day cooldown | `.github/dependabot.yml:18-33` | done |
| 3.11a | File map | Every listed file exists; `public/styles.css` is marked planned. `src/admin/games.ts` was missing from the map: added in Final | done (closed in Final) |
| 3.11b | Dependencies: `hono` alone at runtime; the dev list; Playwright pinned to its image | `package.json`; `npm ls --depth=0`; `scripts/browser-test.sh:14` | done |
| 3.11c | Node 26 with npm 11; CI on the same major | `package.json:8-9`; `.github/workflows/release.yml:55` | done |
| 3.12 | Alternatives rejected: none built | No D1 or KV binding (`wrangler.jsonc`), no mail, no `@simplewebauthn`, no Web Push, no force-confirm, Biome rather than ESLint (`biome.json`) | done |
| 3.13 #1 | The submitter plays | `test/validate.test.ts` › "a submitter who isn't a participant" | done |
| 3.13 #2 | 10 open games | `test/games.test.ts` › "11th open game is 429" | done |
| 3.13 #3 | 7-day expiry; a reject doesn't extend it | `src/games/service.ts:22`; `test/lifecycle.test.ts` › "expires exactly at expires_at" | done |
| 3.13 #4 | The submitter withdraws | `test/lifecycle.test.ts` › "only the submitter edits or withdraws" | done |
| 3.13 #5 | A stale confirm gets 409 | `test/lifecycle.test.ts` › "stale revision is 409" | done |
| 3.13 #6 | 90-day sliding sessions, `Lax`, no cap | `src/auth/session.ts:7-19`; `test/sessions.test.ts` › "session expiry slides after a day" | done |
| 3.13 #7 | Elo 1000, K = 32, team mean | `src/stats/elo.ts:6-38` | done |
| 3.13 #8 | Pairs at 3 games | `test/players.test.ts` › "pairs appear only at 3 games" | done |
| 3.13 #9 | Default rules 7, win by 2, tally | `src/auth/setup.ts:315-316`; `test/rules.test.ts` › "the admin page shows the default rules after setup" | done |
| 3.13 #10 | `played_at` kept on edit | `src/games/service.ts:502-504` (not set); `test/lifecycle.test.ts` › "edit clears confirmations and bumps revision" | done |
| 3.13 #11 | Display-name rules | `src/players.ts:4-60`; `test/display-names.test.ts` (5 tests) | done |
| 3.13 #12 | Re-enroll revokes old passkeys and sessions | `test/admin-players.test.ts` › "an old passkey can't sign in after re-enroll" | done |
| 3.13 #13 | User verification required | `src/auth/webauthn.ts:75,87,318`; `test/webauthn-authentication.test.ts` › "rejects a missing UV flag" | done |
| 3.13 #14 | Origin pinned from `PUBLIC_ORIGIN` or the first setup | `test/origin.test.ts` › "origin is pinned from the setup request" | done |
| 3.13 #15 | Token strength; setup and invite failure limits | Rows 3.4c, 3.4d and 3.4k | done |
| 3.13 #16 | Invites 7 days, challenges 5 minutes | `src/auth/invites.ts:45`; `src/auth/webauthn.ts:10`; `test/invites.test.ts` › "expired invite fails" | done |
| 3.13 #17 | Imports 5 MB, fresh instance only | `src/export/import.ts:17`; `test/import.test.ts` › "an export over 5 MB is refused" | done |
| 3.13 #18 | Anonymizing: "Former player N", reserved names, suffix, invites rewritten, `is_admin` cleared, later anonymizing | `test/admin-players.test.ts` › "anonymizing never collides with an existing or invited name", "a removed player can be anonymized later"; `test/display-names.test.ts` › "a display name in the form Former player N is rejected" | done |
| 3.13 #19 | The last admin stays | `test/admin-players.test.ts` › "cannot demote or remove the last admin" | done |
| 3.13 #20 | 10 voids a UTC day | `test/void.test.ts` › "voids beyond the day's bound are refused" | done |
| 3.13 #21 | 3 exports a UTC day | `src/export/export.ts:87`; `test/export.test.ts` › "exports are capped per UTC day, league-wide" | done |
| 3.13 #22 | An import writes at most 90,000 rows | `src/export/import.ts:28`; `test/import.test.ts` › "an export that would write more rows than an import may is refused" | done |
| 3.13 #23 | An import takes at most 100 seasons | `src/export/import.ts:59`; `test/import.test.ts` › "an export with more seasons than an import may is refused" | done |

### §4 Security & privacy

| # | Point | Evidence | Status |
| --- | --- | --- | --- |
| 1 | Data stored; never stored (email, phone, IP, user agent, plaintext tokens) | Columns as §3.3 (row 3.3a); tokens stored as SHA-256 (`src/auth/invites.ts:126`, `src/auth/session.ts:37-57`, `setup_tokens`) | done |
| 2 | Trust boundary 1: explicit parsers; 16 KB bodies, 5 MB imports | `src/http/middleware.ts:89-94`; `src/auth/routes.tsx:120`; `test/routes.test.ts` › "every POST route refuses a body over 16 KB, except the import's" | done |
| 3 | Boundary 2: the DO makes every check; the entry only serves assets | `src/index.ts:9-24` | done |
| 4 | Boundary 3: the hosting account recovers admin by rotating the token | Row 3.4g; `docs/self-hosting.md:133-140,225-228` | done |
| 5 | Boundary 4: trusts `PUBLIC_ORIGIN`, never `Host` or `X-Forwarded-*` | `src/http/middleware.ts:106-119` compares the host only to redirect; no `X-Forwarded-*` read (`rg`) | done |
| 6 | Boundary 5: export for admins, an attachment, no credentials; the README warns it's personal data | Row 3.9a; `README.md:13-16`; `test/distribution.test.ts` › "the README warns that an export is personal data" | done (closed in Final: the README had no warning) |
| 7 | Boundary 6: import after the token, on an empty instance, strict, one transaction | Row 3.9b | done |
| 8 | Boundary 7: `hono` alone; base image by digest; `min-release-age=7`; 7-day Dependabot; actions by SHA; signed provenance | `Dockerfile:8`; `npm config get min-release-age` gives 7; `.github/dependabot.yml`; the release tests in `test/distribution.test.ts` | done |
| 9 | `/setup` | Rows 3.4c to 3.4f | done |
| 10 | Invite links; `Referrer-Policy: same-origin` | Rows 3.4h, 3.4k; `src/http/middleware.ts:16` | done |
| 11 | Hand-written WebAuthn: a negative test per check; `security-reviewer` on S2 and S3 | Row 3.4n; the S2 and S3 commits (`d69374a`, `440e5df`) list their reviews | done |
| 12 | Sessions: 256-bit, hashed, `__Host-`; revoked on removal, re-enroll and sign-out | Row 3.4p; `test/admin-players.test.ts` › "removing a player revokes their sessions" | done |
| 13 | CSRF | Row 3.4q | done |
| 14 | XSS: escaping, no raw HTML, the CSP as written | `src/http/middleware.ts:11-12`; `test/middleware.test.ts` › "every response carries the security headers"; `test/display-names.test.ts` › "display name with markup renders escaped" | done |
| 15 | Clickjacking: `frame-ancestors 'none'` | `src/http/middleware.ts:12` | done |
| 16 | `nosniff`, `Referrer-Policy`, `Permissions-Policy` | `src/http/middleware.ts:13-17` | done |
| 17 | Authorization | Row 3.4r | done |
| 18 | Host confusion | Row 3.4a | done |
| 19 | Abuse by a member: open-game cap, 50 a day, one season a day, 10 voids, 3 exports, body limits, failure limits, kept standings | Rows 3.5b, 3.5c, 3.5h, 3.7c, 3.7g, 3.9a, and §4 row 2 | done |
| 20 | Shared device: only `private` pages without `no-store` kept; sign-out clears; a page without a session clears kept pages | `public/sw-policy.js:55-61`; `public/app.js:248-267`; `test/browser/smoke.spec.ts` › "sign-out clears every cache", "a page without a session clears the kept pages"; `test/pwa.test.ts` › "cache policy keeps only member pages, as the server marks them" | done |
| 21 | Downgrade: 503, never a write | Row 3.2b | done |
| 22 | Privacy: members only; `X-Robots-Tag`; `robots.txt` allows every path, so crawlers read the header | `src/http/middleware.ts:18`; `public/robots.txt`; `test/assets.test.ts` › "robots.txt lets crawlers fetch every page, so they read its noindex" | done (closed in Final: there was no `robots.txt`. Changed 2026-12-26 from disallowing everything; see Review findings) |
| 23 | Anonymizing removes the name and the player's own reasons | `test/admin-players.test.ts` › "anonymizing clears the reasons the player wrote, and a void reason becomes a placeholder" | done |
| 24 | Logged: one JSON line per request; errors `{ route, name }`; `HTTPException` not logged | `src/http/middleware.ts:26-85`; `test/middleware.test.ts` (4 tests) | done |
| 25 | Redacted: bodies, headers, tokens, names, error messages | `test/invites.test.ts` › "invite token never appears in logs"; `test/middleware.test.ts` › "request log contains the route pattern only", "error log carries the route and error name only" | done |
| 26 | Audit log: admin actions, recovery, re-enroll; not players' game actions | `test/admin-players.test.ts` › "every admin action writes an audit row"; `test/void.test.ts` › "void writes an audit row" | done |

### §5 Test plan

Every case below is a passing test in the 387-test suite or the 29 browser cases.

| # | Case | Test | Status |
| --- | --- | --- | --- |
| R1 | Migrations apply in order, recorded in `schema_migrations` | `test/migrations.test.ts` › "applies migrations to an empty database" | done |
| R2 | Re-running migrations changes nothing | `test/migrations.test.ts` › "re-running migrations is a no-op" | done |
| R3 | Newer schema: 503 on DO routes, assets served | `test/migrations.test.ts` › "refuses to serve when the database schema is newer than the code" | done |
| R4 | `/health` | `test/health.test.ts` › "health reports ok, schema version and instance id" | done |
| R5 | Same compatibility date | `test/config.test.ts` › "docker config and wrangler config share a compatibility date" | done |
| R6 | Assets: type, ETag, 304 | `test/assets.test.ts` › "serves embedded assets with ETag and 304" | done |
| R7 | Security headers on every response | `test/middleware.test.ts` › "every response carries the security headers"; `test/worker-entry.test.ts` › "a failing Durable Object still answers with the security headers" | done |
| R8 | Log line has the route pattern only | `test/middleware.test.ts` › "request log contains the route pattern only" | done |
| R9 | `robots.txt` (Final) | `test/assets.test.ts` › "robots.txt lets crawlers fetch every page, so they read its noindex" | done (closed in Final) |
| S1 | Setup refuses an unset, short or repetitive token | `test/setup.test.ts` › "setup refuses when the token is unset or weak" | done |
| S2 | Wrong token 403, sixth 429, window resets after 15 minutes | `test/setup.test.ts` › "wrong token is 403 and the sixth failure is 429" | done |
| S3 | The correct token works under the limit | `test/setup.test.ts` › "the correct token works while the failure limit holds" | done |
| S4 | Setup creates admin, Season 1, rules, session | `test/setup.test.ts` › "setup creates an admin, season 1, default rules and a session" | done |
| S5 | `/setup` 404 after setup | `test/setup.test.ts` › "setup is 404 once used" | done |
| S6 | A rotated token reopens setup once; old passkeys and sessions stop | `test/recovery.test.ts` › "rotated token reopens setup once and revokes the chosen player's old passkeys" | done |
| S7 | Origin pinned from setup; 308 or 403 elsewhere | `test/origin.test.ts` › "origin is pinned from the setup request", "foreign host is redirected or refused" | done |
| S8 | Docker without `PUBLIC_ORIGIN`, or with `""` | `test/origin.test.ts` › "docker mode with an unset or empty PUBLIC_ORIGIN serves the configuration-error page" | done |
| W1 | ES256 and RS256 register and sign in | `test/webauthn-registration.test.ts` › "registers a passkey with ES256", "registers a passkey with RS256"; `test/webauthn-authentication.test.ts` › "signs in with ES256", "signs in with RS256" | done |
| W2 | Wrong origin | Both files › "rejects a wrong origin" | done |
| W3 | Wrong `rpIdHash` | Both files › "rejects a wrong rpIdHash" | done |
| W4 | Wrong `type` | Both files › "rejects a wrong type" | done |
| W5 | Unknown, expired or reused challenge | Both files › "rejects an unknown challenge", "rejects an expired challenge", "rejects a reused challenge" | done |
| W6 | UP missing | Both files › "rejects a missing UP flag" | done |
| W7 | UV missing | Both files › "rejects a missing UV flag" | done |
| W8 | Unsupported alg | `test/webauthn-registration.test.ts` › "rejects an unsupported algorithm"; `test/webauthn-authentication.test.ts` › "a passkey with an unsupported algorithm can't be stored" | done |
| W9 | Malformed CBOR: truncated, unsupported major type | Both files › "rejects truncated CBOR", "rejects an unsupported CBOR major type"; `test/cbor.test.ts` (12 tests) | done |
| W10 | Bad signature | `test/webauthn-authentication.test.ts` › "rejects a bad signature" | done |
| W11 | Unknown credential | `test/webauthn-authentication.test.ts` › "rejects an unknown credential" | done |
| W12 | Removed player's credential | `test/webauthn-authentication.test.ts` › "rejects a removed player's credential" | done |
| W13 | Sign-count regression | `test/webauthn-authentication.test.ts` › "rejects sign-count regression" | done |
| W14 | A passkey replaced during the check (Final) | `test/webauthn-authentication.test.ts` › "rejects a passkey replaced while its assertion was checked" | done (closed in Final) |
| W15 | Zero sign counts accepted | `test/webauthn-authentication.test.ts` › "accepts zero sign counts" | done |
| A1 | Expired session redirects to `/signin` | `test/sessions.test.ts` › "expired session redirects to sign-in" | done |
| A2 | Sign-out deletes the session | `test/sessions.test.ts` › "sign-out deletes the session server-side" | done |
| A3 | A new session deletes expired ones | `test/sessions.test.ts` › "a new session deletes expired ones" | done |
| A4 | Removal revokes sessions | `test/admin-players.test.ts` › "removing a player revokes their sessions" | done |
| A5 | POST without or with a foreign `Origin` | `test/origin.test.ts` › "POST without matching Origin is 403" | done |
| A6 | Route-table walk | `test/routes.test.ts` › "every route declares an access level", "anonymous requests reach only public routes", "members reach every route except admin routes, and admins reach every route" | done |
| A7 | `<script>` in a name renders escaped | `test/display-names.test.ts` › "display name with markup renders escaped" | done |
| I1 | An invite enrolls and signs in | `test/invites.test.ts` › "invite enrolls a new player and signs them in" | done |
| I2 | Used, expired or revoked invites fail | `test/invites.test.ts` › "invite works once", "expired invite fails", "revoked invite fails" | done |
| I3 | 21st failure 429; a valid invite still works | `test/invites.test.ts` › "21st failed redemption is 429", "a valid invite works while the failure limit holds" | done |
| I4 | Invite token in no log line | `test/invites.test.ts` › "invite token never appears in logs" | done |
| I5 | Re-enroll revokes; the old passkey can't sign in | `test/admin-players.test.ts` › "re-enroll invite revokes old passkeys and sessions", "an old passkey can't sign in after re-enroll" | done |
| I6 | Promote and demote; the last admin stays | `test/admin-players.test.ts` › "promote and demote admins", "cannot demote or remove the last admin" | done |
| I7 | Anonymize now or later; the name form refused; no collisions | `test/admin-players.test.ts` › "anonymized player shows as Former player N", "a removed player can be anonymized later", "anonymizing never collides with an existing or invited name"; `test/display-names.test.ts` › "a display name in the form Former player N is rejected" | done |
| I8 | Anonymizing clears the player's reasons; the database allows only that change to a voided game | `test/admin-players.test.ts` › "anonymizing clears the reasons the player wrote, and a void reason becomes a placeholder"; `test/migrations.test.ts` › "a voided game's reason changes only to the placeholder, once its author is anonymized" | done |
| I9 | Duplicate by case, width or form; zero-width or bidi | `test/display-names.test.ts` › "duplicate display name differing only in case, width or composed form is rejected", "display name with zero-width or bidi characters is rejected" | done |
| I10 | Every admin action audited | `test/admin-players.test.ts` › "every admin action writes an audit row" | done |
| V1 | Win by 2, target 7: the valid and invalid scores | `test/validate.test.ts` › "win by 2, target 7" (each case, "7–7 is invalid: a game can't end in a tie", "100–5 is invalid: scores go up to 99") | done |
| V2 | Win by 1: 7–6 valid, 8–6 and 8–7 invalid | `test/validate.test.ts` › "win by 1, target 7" | done |
| V3 | Win by 2, target 1: 2–0 valid | `test/validate.test.ts` › "2–0 is valid" | done |
| V4 | Points mode, N = 3: the four cases | `test/validate.test.ts` › "a player with 2 points and 1 sink is invalid", "9–5 with a sink on the winning team is valid", "9–5 without a sink is invalid", "10–5 with a sink is invalid" | done |
| V5 | Ends-game mode: the six cases | `test/validate.test.ts` › "3–6 with one sink by team A is valid, and A is the winner", "6–6 with one sink is valid", "7–5 with a sink by the leader is invalid: the game was already over", "one sink by each team is invalid", "two sinks by the same team are invalid", "no sinks falls back to the tally rule" | done |
| V6 | Tally ignores sinks | `test/validate.test.ts` › "tally mode ignores sinks" | done |
| V7 | Points must add up | `test/validate.test.ts` › "points must sum to team score" | done |
| V8 | Duplicate, fewer than 4, non-participant submitter, removed player | `test/validate.test.ts` › "a duplicate player", "fewer than 4 players", "a submitter who isn't a participant", "a removed player, or an id that is no player's" | done |
| L1 | Submit: pending, submitter confirmed | `test/games.test.ts` › "submit records the submitter's confirmation" | done |
| L2 | Confirmations 2 and 3 pending; the 4th confirms and counts | `test/lifecycle.test.ts` › "three confirmations leave it pending", "fourth confirmation confirms the game" | done |
| L3 | Confirming twice | `test/lifecycle.test.ts` › "confirming twice is idempotent" | done |
| L4 | Non-participant 403 | `test/lifecycle.test.ts` › "non-participant confirm is 403" | done |
| L5 | Stale revision 409 | `test/lifecycle.test.ts` › "stale revision is 409" | done |
| L6 | Reject, then an edit clears confirmations and bumps the revision | `test/lifecycle.test.ts` › "reject makes it disputed", "edit clears confirmations and bumps revision" | done |
| L7 | Only the submitter edits or withdraws | `test/lifecycle.test.ts` › "only the submitter edits or withdraws" | done |
| L8 | Pending at `expires_at − 1 ms`, expired at `expires_at` | `test/lifecycle.test.ts` › "expires exactly at expires_at" | done |
| L9 | Confirming expired or withdrawn: 409 | `test/lifecycle.test.ts` › "confirming an expired or withdrawn game is 409" | done |
| L10 | 11th open game 429 | `test/games.test.ts` › "11th open game is 429" | done |
| L11 | Daily cap: 51st 429, refusals don't count, per player, lifts at midnight, a clock turned back carries on | `test/games.test.ts` › "a player's 51st game recorded in a UTC day is 429 and writes nothing", "a player's 51st edit in a UTC day is 429, on the edit form, and writes nothing", "a refused recording or edit doesn't count toward the daily cap", "the daily cap is per player", "the daily cap lifts at midnight UTC", "a clock turned back across midnight UTC carries on the daily count" | done |
| L12 | A rules change keeps a pending game's `rules_id`; an edit revalidates | `test/rules.test.ts` › "pending game keeps its rules_id"; `test/lifecycle.test.ts` › "edit revalidates against current rules" | done |
| L13 | Void: reason needed, leaves standings, audited; non-confirmed 409 | `test/void.test.ts` › "void requires a reason", "voided game leaves standings", "void writes an audit row", "voiding a non-confirmed game is 409" | done |
| L14 | Void (S12): blank reasons, members refused, the page, admins only, 10 a day and its edges | `test/void.test.ts` › "a void reason is at most 200 characters and has no control or bidi characters", "members cannot void", "a voided game shows as voided, with who voided it, when and why", "the game page offers a void only to admins, on a confirmed game", "voids beyond the day's bound are refused", "a refused void doesn't count toward the day's", "voiding opens again at midnight UTC", "turning the clock back doesn't restart the day's void count" | done |
| T1 | Elo zero-sum; ±16 between equal teams | `test/standings.test.ts` › "elo is zero-sum", "equal teams move by exactly 16" | done |
| T2 | Confirmation order doesn't matter | `test/standings.test.ts` › "confirmation order does not change ratings" | done |
| T3 | Voided, expired, withdrawn, pending excluded | `test/standings.test.ts` › "only confirmed games count" | done |
| T4 | Pairs at 3, unordered | `test/players.test.ts` › "pairs appear only at 3 games", "pair order is irrelevant" | done |
| T5 | Partners and opponents on a fixture | `test/players.test.ts` › "partner and opponent tables match the fixture" | done |
| T6 | A season starts everyone at 1000 | `test/seasons.test.ts` › "new season resets elo to 1000" | done |
| T7 | Submitted in Season 1, confirmed in Season 2, counts in Season 1 | `test/seasons.test.ts` › "game submitted in season 1 and confirmed in season 2 counts in season 1" | done |
| T8 | All time covers every season | `test/seasons.test.ts` › "all time spans seasons" | done |
| T9 | Seasons (S11): edits keep the season; members refused; row and audit; names 400 or 409; one a day and its edges; the picker; links; unknown `?season=` 404 with no pass; starting clears both caches; rows read per period; the pinned pass over two seasons | `test/seasons.test.ts` (16 tests); `test/migrations.test.ts` › "starting a season clears the kept pass and the Elo histories"; `test/standings.test.ts` › "standings are recomputed only when the confirmed games change", "the kept pass is pinned to TALLY_VERSION" | done |
| T10 | 5,000 games within the CPU budget | `test/standings.test.ts` › "5,000 games render within budget" | done |
| T11 | Repeat views read bounded rows, also after eviction; confirm, void and import pass again; open games don't | `test/standings.test.ts` › "standings are recomputed only when the confirmed games change" | done |
| T12 | The kept pass shown; another `TALLY_VERSION` or a malformed one passed over; the output pinned | `test/standings.test.ts` › "the page shows the kept pass", "the page passes again over a pass other code kept", "a malformed kept pass is passed over again", "the kept pass is pinned to TALLY_VERSION" | done |
| T13 | The database guards closed games, REPLACE and the rowid aliases | `test/migrations.test.ts` › "a confirmed or voided game keeps its players and is never deleted", "the games tables refuse rows that break the game lifecycle" | done |
| T14 | S10: every member and admin GET bounded; history checks; last 20 games through `game_players_player` | `test/standings.test.ts` › "standings are recomputed only when the confirmed games change", "the player page shows the kept history", "a malformed kept history is passed over again", "a kept pass is reused whatever ids the players have", "a kept history is reused whatever times the games have"; `test/migrations.test.ts` › "a player's last 20 games read only those games" | done |
| P1 | `sw.js` no-cache, scope | `test/pwa.test.ts` › "sw.js is served no-cache" | done |
| P2 | Cache policy | `test/pwa.test.ts` › "cache policy rejects setup, invite, signin, export and non-GET", "cache policy accepts member navigations" | done |
| P3 | Manifest | `test/pwa.test.ts` › "manifest has the required fields" | done |
| P4 | Every member page shows the badge | `test/games.test.ts` › "every member page shows the waiting count" (Final: walks every member GET route) | done (closed in Final: two pages were tested) |
| P5 | Browser: "as of" banner, forms disabled offline, sign-out clears caches, installable | `test/browser/smoke.spec.ts` › "offline, a cached member page shows the 'as of' banner", "write forms are disabled offline", "sign-out clears every cache", "Chrome reports the app installable" | done |
| P6 | S13: shell served, banner time, insecure context, badge, no-session clear, policy and public-page marks | `test/pwa.test.ts` › "the shell the service worker precaches is all served", "member pages carry the offline banner with the time they were rendered", "auth pages carry the passkeys-need-HTTPS notice, hidden", "cache policy keeps only member pages, as the server marks them", "public pages aren't marked private, so the worker never keeps them"; `test/browser/smoke.spec.ts` › "insecure context shows the passkeys-need-HTTPS page", "the app badge shows the waiting count", "a page without a session clears the kept pages" | done |
| P7 | The manual checklist is in `docs/self-hosting.md` | `test/distribution.test.ts` › "has the manual PWA checklist". Walked on iOS, with the badge in desktop Chrome, on 2026-12-29. Not walked on Android (§6 Manual, below) | done |
| E1 | Export tables, no credential fields | `test/export.test.ts` › "export includes every listed table", "export contains no passkey, session, invite, challenge, meta, setup_tokens, stats_cache, history_cache, schema_migrations or user-handle fields" | done |
| E2 | S14: admins only; the 4th a day 429; dated `private, no-store` attachment | `test/export.test.ts` › "members cannot export", "exports are capped per UTC day, league-wide", "the export downloads as a dated JSON attachment that nothing keeps", "an export another site opens, or a prefetch, is refused and counts for nothing" | done |
| E3 | The README warns (Final) | `test/distribution.test.ts` › "the README warns that an export is personal data" | done (closed in Final) |
| E4 | Round trip | `test/import.test.ts` › "export → import → export round-trips" | done |
| E5 | Imported standings identical, All time and each season | `test/import.test.ts` › "imported standings are identical"; e2e `import` "the standings are full's" | done |
| E6 | Every refusal listed | `test/import.test.ts`: the refusal tests from "import is refused when the instance already has players" to "an export that would write more rows than an import may is refused", among them "a game without four players, two a side, is refused", "confirmations that disagree with the game's status are refused", "a dispute or void reason not as the app stores it is refused" (bidi), "a timestamp outside 0 to the import time is refused", "season names not as startSeason stores them are refused", "audit targets must name rows in the file, except invites", "an anonymized player's reasons are refused, as anonymizing removes them", "audit actors and details must be as the app writes them"; the file changed between the steps in "a rejected import leaves the database empty" | done |
| E7 | A refused import leaves the database empty | `test/import.test.ts` › "a rejected import leaves the database empty" | done |
| E8 | S15: rows counted as written; the first reads counted; challenge before file; old invite entries; 16 KB elsewhere; `rules` guarded | `test/import.test.ts` › "the import writes the rows it counts", "the import counts what the first reads after it write", "the second step checks its challenge before the file", "after an import, the audit log's old invite entries don't name new invites"; `test/routes.test.ts` › "every POST route refuses a body over 16 KB, except the import's"; `test/migrations.test.ts` › "rules rows need points per sink when sinks score points, and never change" | done |
| B1 | Runs on a scratch container and volume; recovery and import passes; read-only mount; no snapshot on failure | `scripts/browser-test.sh`; `test/browser/playwright.config.ts`; verify step 1 runs all three passes | done |
| B2 | Each case, in order | `test/browser/smoke.spec.ts` (24), `recovery.spec.ts` (2), `import.spec.ts` (3); all 29 pass, among them the invite and re-enroll fragment checks added in Final | done |

### §6 Verification

| Step | What | Evidence (second run, after the Final changes) | Status |
| --- | --- | --- | --- |
| 1 | Lint, typecheck, tests, browser test, zizmor | "Checked 107 files … No fixes applied"; "Tests 387 passed (387)"; 24 + 2 + 3 browser cases passed; zizmor "No findings to report" on `.github/workflows/release.yml` | done |
| 2 | Bundle, then the image through `docker/compose.scratch.yml` | `wrangler deploy --dry-run` "Total Upload: 423.50 KiB"; image built as project `beerdie-verify` | done |
| 3 | Fresh volume, throwaway token, non-root | "ok the container runs as 65532:65532" | done |
| 4 | e2e `full` | "e2e full: passed against http://localhost:8080" | done |
| 5 | Restart, `after-restart` | "e2e after-restart: passed": instanceId unchanged, the four sessions work, the standings as `full` left them | done |
| 6 | New token on the same volume, `recover` | "e2e recover: passed" | done |
| 7 | Fresh volume, `import` | "e2e import: passed" | done |
| 8 | wrangler dev, token from `--env-file`, secrets from that file alone | "e2e full: passed against http://localhost:8787"; `scripts/verify.sh:183-187` fails otherwise | done |
| 9 | Stop everything | "verify: every step passed"; afterwards no container, volume, wrangler or workerd left running | done |

### §6 Manual (before archiving)

The user ran these from 2026-12-27 to 2026-12-31, on a test Cloudflare account ("the test
Worker"), the copy its Deploy button made ("the test copy") and their own devices. Neither
the test Worker's address nor the copy's name is recorded. Decided with the user in Final
(2026-12-25): these don't block Final. The spec is archived after v0.1.1, once M8 has run.

| # | Check | Date | Evidence | Status |
| --- | --- | --- | --- | --- |
| M1 | Deploy button on a test Cloudflare account | 2026-12-27 | Workers Builds log: "Cloning seed repository… Overwriting files… Pushing to destination". The copy has none of this repo's history | pass |
| M2 | The Deploy page prompts for `SETUP_TOKEN` | 2026-12-27 | Seen by the user | pass |
| M3 | The build on Workers Builds' default toolchain | 2026-12-27 | "Detected the following tools from environment: npm@10.9.2, nodejs@24.22.1". Only an `EBADENGINE` warning (`>=26`); the build and deploy completed (F4) | pass |
| M4 | `e2e.mjs --phase full` against the test Worker | 2026-12-27 | Run by the user | pass |
| M5 | The first release | 2026-12-27 | `v0.1.0`, annotated, on `77ed3e4` (main). Release run `52180258701` succeeded in 1m21s. `ghcr.io/beerdie-app/beerdie-app:0.1.0` is `sha256:280ddeab83cca690ccaee429f12a832926e59695e0f864838c95b2945173f9f7`. The package was created private, and the user made it public (F8). Afterwards `docker buildx imagetools inspect` read it with an empty `DOCKER_CONFIG` | pass |
| M6 | `gh attestation verify` on that image, with `docs/self-hosting.md`'s flags | 2026-12-27 | Run by the user | pass |
| M7 | The first Cloudflare update resets the copy to `v0.1.0` | 2026-12-28 | Before the reset, `git diff --stat v0.1.0 HEAD` in the copy listed `package.json` and `wrangler.jsonc` (the Deploy flow's renames), and `.github/workflows/release.yml`, which the copy lacked (F1). Build log: "Failed to match Worker name… Overriding using the CI provided Worker name", then the upload and a new version (F2). `--phase health` before and after: `instanceId` and `schemaVersion` unchanged. Actions were off in the copy. The push used an account with the `workflow` scope. The force push closed Dependabot's pull requests (F3) | pass |
| M8 | A later update fast-forwards the copy to the next release | — | Needs v0.1.1. The same build tries `NODE_VERSION=26` on the test Worker (F4) | open |
| M9 | Cloudflare Tunnel: `--phase health`, then setup and a passkey through it | 2026-12-31 | Reported by the user. The published `0.1.0` image, pulled from GHCR, with `docs/self-hosting.md`'s steps as written | pass |
| M10 | Tailscale Serve: the same | 2026-12-31 | Reported by the user, as M9 | pass |
| M11 | The PWA checklist on iOS: passkeys, install, offline, plain HTTP, badge | 2026-12-29 | Reported by the user | pass |
| M12 | The PWA checklist on Android | — | No device, so not run (the user's decision, 2026-12-29). Two questions stay open: whether Google Password Manager passkeys and **Install app** work, and the Chrome-on-Android badge, where sources disagree | not run |
| M13 | The badge in desktop Chrome | 2026-12-29 | Reported by the user | pass |
| M14 | A custom domain added in the dashboard survives an update (F10) | — | The test account has no zone, and moving nameservers can take 48 hours (the user's decision, 2026-12-28). The docs say to check after each update | not run |
| M15 | Follow-up: does Dependabot open new pull requests in the copy with Actions off, and do preview builds build them? | by 2027-01-04 | Its schedule is weekly. Preview builds stay on in the test Worker until then, to find out (F3, F9) | open |
| M16 | Follow-up: does Workers Builds ever open the rename pull request its log mentions? | — | None by 2026-12-31 (F2) | open |

### Manual verification findings

From the runs above. Each was planned with the user (2026-12-28 to 2026-12-31) and handled
on `fix/final-verification` for v0.1.1, unless marked open.

- **F1: the Deploy copy leaves out `.github/workflows/`, and the first reset brings
  `release.yml` back.** Then a `v*` tag in a copy or a fork would publish an image to that
  repository's GHCR. Every job now carries `if: github.repository ==
  'beerdie-app/beerdie-app'`. The docs say the reset adds the file, give
  `gh auth refresh -s workflow` for a refused push and `-r workflow` once it's done, and say
  to turn off Actions in the copy.
- **F2: Workers Builds deploys to the connected Worker after the reset (confirmed).** It
  warns on every build and says it may open a pull request to rename the Worker. The docs
  call the warning expected, say to close such a pull request unmerged, and say to reset
  again if `--ff-only` later refuses. Whether the pull request ever comes is M16.
- **F3: Dependabot's config comes with the copy, and it opens pull requests there.** The
  docs say to close them unmerged. Whether more come with Actions off is M15.
- **F4: leagues build on Node 24 and npm 10, not the tested 26 and 11.** The build works.
  But npm 10 runs the install scripts npm 11 skips (Low 4, below). v0.1.1 keeps Node 24,
  and the docs call `EBADENGINE` expected (decided 2026-12-31). The trial in M8 decides on
  a `.node-version` of 26.
- **F5: `workers_dev` and `preview_urls` were unset, so every deploy warned.**
  `wrangler.jsonc` sets them to `true` and `false` (decided 2026-12-29). Neither changes
  behaviour (§3.10).
- **F6: the image is published.** `docker-compose.yml` no longer says to build first
  "until the first release", and its tag moves to `0.1.1` for this release.
- **F7: these results**, recorded here (this table, rows 3.10a–e and P7).
- **F8: the first release's GHCR package was private,** so no Docker league could pull
  it without signing in. A one-time setting, done by the user on 2026-12-27. The release
  workflow's header and §3.10 record it.
- **F9: preview builds in a league's copy run unreviewed branches next to the deploy
  token,** which can change every Worker, KV namespace and R2 bucket in the account. The
  docs say to clear **Enable Preview Builds** right after the deploy, before setup
  (decided 2026-12-29, moved earlier after the review below). §4, trust boundary 7 has
  the details.
- **F10: does an update keep a custom domain added in the dashboard?** Cloudflare doesn't
  say, and it wasn't tried (M14). If one is dropped, the league is down, but nothing is
  lost: adding the same domain back restores it. The docs say to check the domain after
  each update. Open.

### Review findings

The `security-reviewer` subagent reviewed everything the spec produced (`57016d6..HEAD`)
and found nothing Critical or High.

- **Medium: anonymous `POST /signin/options` can use up the day's rows written.** Each
  call writes about 4 rows, so about 25,000 requests stop every write in the league until
  midnight UTC. Already tracked in #18, which names the anonymous caller and lists
  stateless challenges as an option. Not built here: it needs a slice of its own. The
  review recommends #18's option 2, stateless HMAC challenges recorded as used only after
  a valid assertion, over a global window, which would let one script lock everyone out
  of signing in. It also notes that open invites have no cap, and that `nameTaken` and
  `listOpenInvites` (`src/auth/invites.ts:96-110,220-245`) read every open invite, so an
  admin's invite loop grows each later invite's and admin page's reads. Both points went
  to #18 as a comment.
- **Low 1: the sign-in recheck could take a passkey re-enroll had just created for the
  one that signed.** It found the passkey again by its row id, which SQLite reuses after
  a delete. **Fixed in Final**: the recheck also matches the credential id
  (`src/auth/signin.ts:103-114`). Test: `test/webauthn-authentication.test.ts` › "rejects a
  passkey replaced while its assertion was checked", which stages the re-enrollment
  during the signature check and failed before the fix.
- **Low 2: invite and re-enroll tokens stayed in the address bar and the tab's history.**
  **Fixed in Final** for those two (`public/app.js:172-182`; §3.4). The browser test checks
  that the URL has no fragment once the page loads, and failed before the fix. The
  browser's own history list still keeps the link as it was opened, which no page can
  change (see the second review below).
- **Low 3: the agent deny list misses credential files this toolchain creates in the home
  directory** (wrangler's login token, cloudflared's certificate, and the Docker, npm,
  git and netrc credential files). Not changed: `.claude/**` is a person's edit.
- **Low 4: four toolchain packages have install scripts** (esbuild, fsevents, workerd).
  No change: npm 11 skips them, here and in the release job (Node 26). An explicit
  `npm ci --ignore-scripts` in the workflow would be a person's edit. The manual Deploy
  run (F4, above) found a gap: a Cloudflare league's own builds use Workers Builds'
  npm 10, which runs them. Clearing **Enable Preview Builds** (F9) keeps unreviewed
  branches out of those builds. Whether leagues move to Node 26 waits for the trial in M8.
- **Proposed rule** for `.claude/claude-security-guidance.md`: a check repeated in a
  transaction after an await finds its row by a key that is never reused, not by the
  rowid of a table that deletes rows. Not added: `.claude/**` is a person's edit, and the
  file is about 16 characters under the security-guidance plugin's cap, so the rule has to
  replace text.
- **Accepted risk, restated:** while `/setup` is open, guessing the token is limited only
  by its strength (§3.4). Leagues must use `openssl rand`.

A second `security-reviewer` pass covered the Final changes themselves. It found nothing
Critical, High or Medium. It confirmed the sign-in recheck is now correct, that its test
stages the race rather than passing vacuously, and that no other recheck after an await in
`src/auth/` finds a row by a reusable id.

- **Low: the fragment change was first described as keeping the link off the device.**
  `history.replaceState` changes the address bar and the tab's back/forward history only.
  The browser's history list keeps `/invite#<token>` as opened. On a shared device, its
  suggestions could offer the next person a link that wasn't finished. **Fixed in Final**:
  the `app.js` comment and §3.4 now say so, and that such a link should be revoked.
- **Low: `robots.txt` with `Disallow: /` stops crawlers from seeing `noindex`.** A crawler
  that obeys it never fetches a page, so it never reads `X-Robots-Tag`. A URL that a
  public page links to can then be listed with no content. **Fixed in Final**
  (2026-12-26), decided with the user: `robots.txt` allows every path, so the header,
  which every response carries, does the job. §4 is changed to match. Given up: crawlers
  that obey `robots.txt` but not the header may fetch the public pages, which name no
  league or player. Test: `test/assets.test.ts` › "robots.txt lets crawlers fetch every
  page, so they read its noindex", which failed against the old file.
- **Noted:** the README's export paragraph now names the dispute and void reasons and the
  audit log as well as names and results (`README.md:13-16`).
- **Optional hardening, not done:** the sign-in recheck could also match `player_id` and
  the public key, so it relies on nothing about how SQLite hands out row ids.

A third `security-reviewer` pass covered the v0.1.1 changes from the manual run
(2026-12-31). It found nothing Critical, High or Medium. It confirmed the repository guard:
a skipped `build` skips the jobs that need it, `github.repository` is the repository's own
name, and the build's `npm test` fails on a workflow without the guard. It also confirmed
that `.claude/rules/ci.md` still holds and that nothing about the test Worker or the test
copy is disclosed.

- **Low: the docs understated the build token.** It can change every Worker, KV namespace
  and R2 bucket in the account, not only the league. **Fixed**: the docs and §4 say so,
  per Cloudflare's Workers Builds configuration page.
- **Low: clearing preview builds came after setup,** leaving the first Dependabot branches
  a window. **Fixed**: it's now the first thing after the deploy, with turning off Actions
  and closing any open Dependabot pull requests. A test checks the order.
- **Low: `gh auth refresh -s workflow` leaves the scope on the token.** **Fixed**: the
  docs add `gh auth refresh -r workflow` once the push is done.
- **Low, not changed: "a Preview itself exposes nothing" (§4).** The review thought a
  preview build uploads a version of the same Worker, sharing its secrets and Durable
  Object. Cloudflare's pages (read 2026-12-31) say otherwise. A Preview gets its own
  secrets and its own Durable Object namespace and storage, and the default command is
  `npx wrangler preview`. §4 now quotes them.
- **Noted:** the `wrangler.jsonc` comment said a dashboard change wouldn't come back. With
  `workers_dev: true` it's the reverse: each deploy turns workers.dev back on, which host
  pinning makes harmless. **Fixed** in the comment, and §3.10 and the docs now say that
  workers.dev stays on and redirects.
- **Proposed rule** for `.claude/claude-security-guidance.md`: every job in
  `.github/workflows/` with a write permission carries the repository guard. Not added:
  `.claude/**` is a person's edit.
