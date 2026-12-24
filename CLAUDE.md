# beerdie-app

<!-- Target: under 200 lines. If it grows past that, move topics into
     .claude/rules/<topic>.md with `paths:` frontmatter so they load on demand.
     HTML comments like this one are stripped before Claude sees the file. -->

This is a web app that tracks beer die leagues and player stats. The app has two hosting
options: Cloudflare Workers or self-hosted using Docker. For a game to be recorded, all
four players must confirm the game.

## Commands

<!-- The highest-value lines in this file. Claude cannot guess these. -->

| Task | Command |
| --- | --- |
| Install | `npm ci` |
| Dev server | `npm run dev` (wrangler dev, http://localhost:8787; secrets from `.dev.vars`, names in `.dev.vars.example`) |
| Test (all) | `npm test` |
| Test (single file) | `npm run test -- test/health.test.ts` |
| Lint | `npm run lint` (Biome lint + format check; `npm run format` fixes) |
| Test (browser) | `npm run test:browser` (Docker: Chromium from the pinned Playwright image against a scratch container on 8080, removed afterwards; port 8080 must be free). Three passes: `smoke.spec.ts`, then `recovery.spec.ts` after the container is recreated with a new throwaway token, then `import.spec.ts` on a fresh volume with another (`BROWSER_PASS` picks the spec) |
| Typecheck | `npm run typecheck` (rebuilds `src/generated/`, regenerates `worker-configuration.d.ts`, then `tsc --noEmit` for the Worker and for `test/browser`) |
| Build | `npm run build` (`wrangler deploy --dry-run --outdir dist`; no account needed) |
| Verify (everything) | `npm run verify` (`scripts/verify.sh`, SPEC §6): lint, typecheck, tests, the browser test, zizmor (pinned image, offline) on `.github/workflows/` and any drafts in `docs/ci/`, then e2e `full`, `after-restart`, `recover` and `import` against a scratch container (`-p beerdie-verify`) on 8080, and `full` against `wrangler dev` on 8787. Throwaway tokens; ports 8080 and 8787 must be free; removes everything it started |
| Docker (build + run) | `npm run build && PUBLIC_ORIGIN=http://localhost:8080 docker compose up -d --build` (http://localhost:8080) |
| Docker restart / stop | `docker compose restart` / `docker compose down` (`-v` also deletes the data volume) |
| E2E | `node scripts/e2e.mjs --base http://localhost:8080 --phase health [--state <file>]` (8787 for `npm run dev`; put the state file in a directory only you can write, such as `mktemp -d`'s, never straight in `/tmp`). `--phase setup` and `--phase full` (setup, then the slices built so far) need a fresh instance, and its token in `SETUP_TOKEN` or typed at the prompt. `full` ends by saving the admin export to a new temp directory (mode 0600), printing its path and storing it as `exportFile` in the `--state` file (mode 0600). Against a loopback `--base` only, `full` also keeps the four players' sessions there, so `--phase after-restart` (the same instance restarted, the same `--state` file) can check they survive. `--phase recover` needs an instance `full --state <file>` ran against, restarted with a new `SETUP_TOKEN` (given the same way), and the same `--state` file. `--phase import` needs a fresh instance (new volume) with its own token, and the `--state` file `full` wrote: it imports `exportFile` |
| E2E setup (agents) | Fresh instance, throwaway token: `export SETUP_TOKEN="$(openssl rand -base64 32)"`, then `npx wrangler dev --persist-to "$(mktemp -d)" --var "SETUP_TOKEN:$SETUP_TOKEN"` (or the same env for `docker compose -p <scratch> -f docker-compose.yml -f docker/compose.scratch.yml up -d --build`, which never retags the release image; `down -v` with the same flags afterwards). Never read a token from `.env*`; running setup against a real deployment is the user's job, at the prompt. |

Prefer running a single test file over the whole suite while iterating. Toolchain:
Node 26 with its bundled npm 11. Tests run inside workerd via `@cloudflare/vitest-plugin`.

## Decisions and invariants

<!-- Only what Claude cannot learn by reading the code: decisions made outside the repo,
     invariants that must hold, and places where the code misleads. Not a directory
     listing or an architecture tour: Claude reads the tree itself. -->

`SPEC.md` is the source of truth for v1; build it slice by slice (§7, whose checkboxes
show what's done). It runs to about 1,900 lines: read the slice's entry in §7 and the
sections it names, not the whole file. Before planning a slice, also read
`.claude/claude-security-guidance.md`. `security-reviewer` checks those rules, and the
reviews of S9, S10 and S11 each found a breach of one that cost a rework.

- **Invariant:** a game counts toward standings and stats only once all four players
  have confirmed its *current* revision. No admin force-confirm; a confirmed game is
  never edited, only voided and re-entered.
- **Invariant:** one bundle runs on Cloudflare Workers and in standalone workerd
  (Docker). No `nodejs_compat`, no bindings standalone workerd lacks (D1, KV, Static
  Assets). `compatibility_date` in `wrangler.jsonc` and `docker/config.capnp` must match.
- **Invariant:** the free plan stops every write in the league for the rest of the UTC
  day once 100,000 rows are written. So every write a caller can repeat (anonymous,
  member or admin) has a bound that holds per UTC day (`src/auth/rate-limit.ts`).
  [#18](https://github.com/beerdie-app/beerdie-app/issues/18) tracks the ones that don't:
  `POST /signin/options` and `/invite/options`, and the admin rules change, promote and
  demote, and invite and re-enroll links. Don't add to that list: bound a new write.
- **Invariant:** pages whose cost grows with league history read kept results
  (`stats_cache`, `history_cache`). Triggers on the source tables clear them, never app
  code. When the pass's output changes, bump `TALLY_VERSION` (`src/stats/standings.ts`)
  and update its pinned output.
- Migrations (`src/db/migrations.ts`) are forward-only: never edit a shipped one. To
  change a trigger, recreate it in a new migration, as migrations 10 and 11 do.
- The Worker entry (`src/index.ts`) stays thin (free plan: 10 ms CPU per invocation);
  from S1 on, all logic runs in the League Durable Object.
- Runtime dependency is `hono` only. WebAuthn and CBOR are hand-written
  (`@simplewebauthn/server` pulls 10 transitive packages). Biome, not ESLint + Prettier.
- Tests use `@cloudflare/vitest-plugin`, not `@cloudflare/vitest-pool-workers`: the
  latter is deprecated and pins vulnerable dependencies (swapped at kickoff, 2026-12-17).
- **Misleading:** the S1 tests call `exports.default.fetch` on the shared `league` DO.
  Don't copy that for anything the DO answers: it follows redirects (a 303 comes back as
  its target's 404), every test in the file shares one database with the default config,
  and POSTs without `Origin` get 403. Use `freshLeague()` from `test/helpers/league.ts`
  (own database, injected clock and config, `redirect: "manual"`, `Origin` set), or the
  helpers built on it: `adminLeague()`, `leagueWithPlayers()` and `startSeason()` there,
  and the game form posts and `seedConfirmedGames()` in `test/helpers/games.ts`. Keep
  `exports.default.fetch` for the Worker entry itself (assets, forwarding).
- **Deliberate duplication:** test helpers re-implement what they check
  (`soft-authenticator.ts` encodes CBOR/base64url; `headers.ts` writes out the headers)
  instead of importing from `src/`, so tests don't check the code against itself.
  `soft-authenticator.ts` must import nothing: `scripts/e2e.mjs` loads it in plain Node.

## Conventions

- All timestamps are integer ms from the DO's injected clock (`now()`), never
  `Date.now()` in logic, so tests control time. Nothing else is mocked in tests.
- HTML is Hono JSX only: no `dangerouslySetInnerHTML`, no raw HTML, no inline script.
- Every route declares an access level (`public`/`member`/`participant`/`submitter`/
  `admin`); participant, submitter and admin checks also live in the service layer.
- Logs carry the route pattern, never bodies, headers, query strings, tokens or display
  names.

## Workflow

- Work in plan mode for anything touching more than two files.
- Every change ships with a test. Run the relevant tests before calling a task done,
  and show the output rather than asserting success.
- Conventional Commits (`feat:`, `fix:`, `chore:`, ...). Branches: `type/short-slug`.
- Never commit directly to `main`; open a PR.

## Guardrails

<!-- Reminders only. Enforcement lives in .claude/settings.json and .claude/hooks/. -->

- Never read, print, or copy the contents of `.env*`, `.dev.vars`, `secrets/**`, or any
  private key. Read `.dev.vars.example` for variable *names* only. Docker also takes
  `PUBLIC_ORIGIN` (`docker-compose.yml`), and `RUNTIME` is set in `wrangler.jsonc` and
  `docker/config.capnp`.
- Do not add a dependency without asking first. Justify it and check its transitive
  footprint.
- Do not edit `.github/workflows/**` or `.claude/**` without an explicit request.

## Gotchas

<!-- Append here whenever a correction has to be given twice. Over time this becomes
     the highest-signal part of the file. -->

- `worker-configuration.d.ts` is generated and gitignored. Run `npm run types` after
  changing `wrangler.jsonc` so the editor sees the new `Env`.
- `src/generated/assets.ts` is `public/` embedded by `scripts/build-assets.mjs`, and
  gitignored: edit `public/`. `npm test`, `npm run test -- <file>`, `typecheck`, `dev` and
  `build` rebuild it. A bare `npx vitest` doesn't, so it tests stale assets.
- `compatibility_date` can't be newer than the workerd that runs it: the one under
  `@cloudflare/vitest-plugin`'s miniflare (tests) and the Docker base image.
- npm 11's `allowScripts` skips the esbuild and workerd postinstalls. Nothing needs
  them: the binaries come from the optional platform packages.
- Killing `npx wrangler dev` leaves its `wrangler` and `workerd` children running.
  Stop those PIDs too.
- Biome skips Markdown (`!**/*.md` in `biome.json`); it would rewrap prose.
- `npm test` prints `no such table: meta` and `broken.inputGateBroken` to stderr. That's
  expected: `test/worker-entry.test.ts` drops `meta` on purpose to check the Worker
  entry's 500. Not a bug; don't chase it.
- `@playwright/test` is pinned exactly to the Playwright image in
  `scripts/browser-test.sh` (tag and digest). Bump both together; the script refuses to
  run on a mismatch. Dependabot doesn't see the image there, and `npx playwright install`
  is never used: the browsers come from the image.
- Docker here is rootless, so `scripts/browser-test.sh` runs the Playwright container as
  its root (which maps to you). On rootful Docker it passes `--user` instead.
- API tests add an `Origin` header themselves, so they can't catch what a browser sends.
  A new plain `<form method="post">` needs a case in `test/browser/*.spec.ts`:
  `smoke.spec.ts`, or `recovery.spec.ts` if it needs a rotated `SETUP_TOKEN`.
