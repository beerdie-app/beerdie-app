---
paths:
  - "**/package.json"
  - "**/pnpm-workspace.yaml"
  - "**/requirements*.txt"
  - "**/pyproject.toml"
  - "**/go.mod"
  - "**/Cargo.toml"
  - "**/Gemfile"
  - "**/.github/dependabot.yml"
---

# Adding and updating dependencies

- Ask before adding a dependency. Before you propose one, check it:
  - it exists on the registry under exactly that name: assistants invent plausible
    package names, and attackers register them
  - its age, downloads and maintainers: a package first published in the last 30 days,
    with few downloads or a single maintainer, needs a stated reason
  - nothing already in the lockfile, or the standard library, does the job
- Versions come from the lockfile; never edit a lockfile by hand.
- Respect the dependency cooldown. Never install or pin a release newer than it allows,
  and never lower or remove the setting. If a fix needs a newer release, tell me and let
  me decide.
- After changing dependencies, run the ecosystem's audit (`npm audit`, `pip-audit`,
  `govulncheck`, `cargo audit`) and show the output.

## Setting up the cooldown (7 days)

One per package manager. Claude cannot write the files marked *: give the user the lines.

| Package manager | File | Setting |
| --- | --- | --- |
| npm 11.10+ | `.npmrc` * | `min-release-age=7` (days) |
| pnpm 10.16+ | `pnpm-workspace.yaml` | `minimumReleaseAge: 10080` (minutes; pnpm 11 defaults to 1440) |
| Yarn 4.10+ | `.yarnrc.yml` * | `npmMinimalAgeGate: 10080` (minutes) |
| Bun 1.3+ | `bunfig.toml` * | `minimumReleaseAge = 604800` under `[install]` (seconds) |
| uv 0.9.17+ | `uv.toml` * | `exclude-newer = "7 days"` |

Units differ and mistakes are silent: 7 in Bun is seven seconds. Mirror the cooldown in
`.github/dependabot.yml` (`cooldown: default-days: 7`) for the same ecosystem.
