# beerdie-app

<!-- Target: under 200 lines. If it grows past that, move topics into
     .claude/rules/<topic>.md with `paths:` frontmatter so they load on demand.
     HTML comments like this one are stripped before Claude sees the file. -->

This is web app that tracks beer die leagues and player stats. The app has two hosting 
options: Cloudflare Workers or self-hosted using Docker. For a game to be recorded, all
four players must confirm the game.

## Commands

<!-- The highest-value lines in this file. Claude cannot guess these. -->

| Task | Command |
| --- | --- |
| Install | `TODO` |
| Dev server | `TODO` |
| Test (all) | `TODO` |
| Test (single file) | `TODO` |
| Lint | `TODO` |
| Typecheck | `TODO` |
| Build | `TODO` |

Prefer running a single test file over the whole suite while iterating.

## Decisions and invariants

<!-- Only what Claude cannot learn by reading the code: decisions made outside the repo,
     invariants that must hold, and places where the code misleads. Not a directory
     listing or an architecture tour: Claude reads the tree itself. -->

- TODO: the one or two invariants that must never be violated
- TODO: decisions with their reason (e.g. which error helper, why not library X)
- TODO: misleading code: a pattern that is everywhere but must not be copied

## Conventions

- TODO: naming, error handling, module style — only where it differs from the
  language default.

## Workflow

- Work in plan mode for anything touching more than two files.
- Every change ships with a test. Run the relevant tests before calling a task done,
  and show the output rather than asserting success.
- Conventional Commits (`feat:`, `fix:`, `chore:`, ...). Branches: `type/short-slug`.
- Never commit directly to `main`; open a PR.

## Guardrails

<!-- Reminders only. Enforcement lives in .claude/settings.json and .claude/hooks/. -->

- Never read, print, or copy the contents of `.env*`, `secrets/**`, or any
  private key. Read `.env.example` for variable *names* only.
- Do not add a dependency without asking first. Justify it and check its transitive
  footprint.
- Do not edit `.github/workflows/**` or `.claude/**` without an explicit request.

## Gotchas

<!-- Append here whenever a correction has to be given twice. Over time this becomes
     the highest-signal part of the file. -->

- TODO
