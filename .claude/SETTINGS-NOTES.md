# What this repo's Claude Code settings do

The settings are `.claude/settings.json`, committed and in force for everyone who opens
the repo; `.claude/settings.local.json`, one machine's additions, which is gitignored and
starts from `.claude/settings.local.json.example`; and the hook scripts in
`.claude/hooks/`. Claude can't edit any of them (see *Claude cannot change its own
controls*).

Managed settings, where a machine has them, may overrule settings defined in the repo.
`/status` shows which settings sources are in effect.

## Permission rules

- **Deny** covers reads of credentials (`~/.ssh`, `~/.aws`, `~/.config/gh`,
  `~/.agent-env`, Claude's credentials file) and of secret files in the repo (`.env*`,
  `.dev.vars`, `secrets/**`, keys); edits to the repo's own controls, `~/.claude`,
  `/etc`, shell startup files, `~/.gitconfig` and folders on PATH; and `sudo`, `su` and
  `chmod 777`. Deny rules apply in every permission mode.
- **Ask** covers what leaves the machine or can't be undone (`git push`, `npm publish`,
  `gh pr merge`, `gh release`, `gh repo delete`), `docker`, `curl` and `wget`,
  `git config` and `git -c`, `claude`, global npm installs, and edits to Claude's own
  instructions (next section). The local example shows how to allow one of these, such
  as `docker compose up`, on a single machine.
- **Allow** covers `git status`, `diff`, `log`, `add` and `commit`, and the npm test, lint
  and typecheck scripts. It leaves out `rg`, `fd` and `tree` on purpose: `fd -x` and
  `rg --pre` run a program and `tree -o` writes a file, and a narrow allow rule approves a
  call without the auto mode classifier seeing it. `git diff` and `git log` stay, and
  `guard-bash.sh` blocks their `--output`, which writes to any file. Claude searches with
  its own Grep and Glob tools anyway.
- `disableBypassPermissionsMode: "disable"` turns off bypass permissions mode, so no
  session can skip these rules.

## Claude asks before it changes its own instructions

The ask list holds `Edit(//**/CLAUDE.md)`, `Edit(//**/AGENTS.md)`, and the same for
`.claude/skills/`, `agents/`, `rules/` and `commands/`. These files steer every later
session, so a prompt injection that wrote itself into one would come back each time. In
auto mode a write under `.claude/` goes to the classifier rather than to you, and
`CLAUDE.md` is not a protected path at all, so without these rules nothing would ask.
`/kickoff` and a new Gotchas line now prompt you, which is the point; an unattended
session stops at that prompt until you answer it.

## Permission mode: auto

This file does not set `permissions.defaultMode`, so interactive terminal and VS Code
sessions start in auto mode (Claude Code 2.1.283+): a classifier model reviews each action
instead of prompting you for routine ones. How that sits with the rest of this policy:

- **Deny rules apply in every mode.**
- **Ask rules that match command text still prompt.** `Bash(git push *)` is one, so the
  push in `/ship` is still yours to approve.
- **Broad allow rules are dropped** while in auto mode (`Bash(*)` and similar); narrow
  ones like `Bash(git status)` stay.
- **What the classifier blocks by default** includes `curl | bash`, force pushes,
  `git reset --hard`, production deploys and migrations, IAM grants, and merging
  unapproved PRs. **What it allows** includes reading `.env` (the deny rule here stops
  that) and pushing to branches of this repository.
- **It is a judgment, and it can be wrong.** It replaces the routine prompts, not the
  hooks or deny rules, which stay the controls you rely on.
- **Writes to `.claude/` and `.git/` go to the classifier** instead of prompting you, so
  the repo relies on deny rules and hooks for its own controls (see *Claude cannot change
  its own controls*).
- **Tune it in `~/.claude/settings.json`.** The classifier ignores `autoMode` in project
  settings. Keep `"$defaults"` in every list you set, or your entries replace the
  built-in rules instead of adding to them.
- **`claude -p` starts in Manual** (2.1.302+). Pass `--permission-mode auto` for a
  non-interactive run that should use the classifier.
- **To keep sessions in Manual:** `"defaultMode": "default"` in your own
  `~/.claude/settings.json`.

## Sessions are assumed to run in an isolated environment

The sandbox is off, and reads outside the repo are allowed (next section), on the
assumption that Claude Code sessions run in an isolated cloud session or local VM with
nothing sensitive on it. That environment is the isolation boundary. If sessions run on a
personal device with sensitive data, that assumption doesn't hold: keep the read fence on
there.

This file sets `sandbox.enabled: false` explicitly rather than omitting the key, so a
developer's own `~/.claude/settings.json` cannot turn the sandbox on here. Consequences
worth knowing:

- `sandbox.credentials` deny and mask rules don't apply, and this file doesn't set
  `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, so Bash commands and hooks see every credential
  variable in Claude Code's environment, `GH_TOKEN` included. Keep the tokens a session
  holds narrow.
- There is no network egress allowlist on Bash. Outbound requests are governed only by
  the `Bash(curl *)` / `Bash(wget *)` ask rules and by whatever the environment's network
  permits.
- The permission deny rules still cover Claude's Read tool and the Bash commands it
  recognizes as file reads, but not an arbitrary script that opens a file itself.

## Writes stay inside the repo; reads don't

`permissions.blockWritesOutsideWorkingDirectories` makes Claude's file tools refuse to
write outside the working directories in every permission mode, auto included. It doesn't
cover shell commands. With the Bash sandbox off, it is the closest thing to a filesystem
boundary that travels with the repo.

`blockReadsOutsideWorkingDirectories` is `false`. With it on, Claude's file tools and the
Bash commands Claude Code recognizes as reads refused every path outside the working
directories, such as the session scratchpad under `/tmp` and `~/.claude`, and that slowed
development down. Notes:

- Outside the repo, reads are limited only by the deny rules. These name a few
  paths: `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.agent-env` and
  `~/.claude/.credentials.json`.
- The relative patterns (`.env*`, `.dev.vars`, `secrets/**`, `*.pem`, `*.key`, `*.p12`,
  `id_rsa`, `id_ed25519`) match under the current directory, not elsewhere on the
  machine. So a `.env` in another checkout is readable. So are `~/.npmrc`, `~/.netrc`,
  `~/.git-credentials`, `~/.docker/config.json` and `~/.gnupg`, if they exist.
  `guard-bash.sh` blocks shell commands that name some of these; Claude's Read tool gets
  past it. To protect another file, add a home-anchored or absolute (`//`) `Read` deny
  rule to `settings.json`.
- `/tmp` is outside the working directories, so writes there are still refused. If a
  workflow genuinely writes somewhere else, add it with `/add-dir` for one session, or
  `additionalDirectories` in `.claude/settings.local.json`.
- On a personal device with sensitive data, turn the read fence back on for that device
  with `"blockReadsOutsideWorkingDirectories": true` in `.claude/settings.local.json`,
  which takes precedence over `settings.json`. To turn it back on for everyone, set it to
  `true` in `settings.json`.
- The write fence needs Claude Code 2.1.314 or later.

## Claude cannot change its own controls

The hooks, settings, `stop-checks`, CODEOWNERS, workflows and package manager settings
are what keep a session in bounds, so Claude must not be able to change them. A
repository's `.git/hooks` and `.git/config` are in the same class: `git status`, `diff`,
`log` and `commit` run without review, and a hook or `core.fsmonitor` set there runs a
program each time. Three layers stop it:

- **Edit deny rules** (`Edit(//**/.claude/hooks/**)` and the rest in the deny list).
  They apply in every permission mode, to Claude's file tools and to the redirects,
  `tee` and `sed` commands Claude Code can analyze in Bash.
- **`protect-files.sh`** blocks the Edit and Write tools on the same paths, and a few
  more (lockfiles, `.env`, keys).
- **`guard-bash.sh`** blocks shell commands that would write to them: redirects, `tee`,
  `sed -i`, `cp`, `mv`, `rm`, `ln`, `truncate`, `git checkout` or `git restore` of one.
  It reads git commands with their global options taken out, so `git -C . push --force`
  is caught like `git push --force`. It matches command text, so a script that opens the
  file itself gets past it.

Auto mode matters here. Claude Code protects `.claude/` and `.git/` itself, but in auto
mode a write there is decided by the classifier instead of prompting you, and files like
CODEOWNERS or `.gitleaksignore` aren't protected paths at all. The deny rules are what
hold in every mode.

## Hooks

With the sandbox off, `protect-files.sh` and `guard-bash.sh` are the only deterministic
control that travels with the repo. Treat them as load-bearing. The others:

- `scan-secrets.sh` runs gitleaks on what each `git commit` would record and blocks the
  commit on a finding, with the values redacted. It fails closed without gitleaks;
  `SECRET_SCAN=off` in the `env` of `.claude/settings.local.json` turns it off for one
  machine. Claude cannot edit that file, `.gitleaksignore`, or `.gitleaks.toml`.
- `stop-check.sh` runs the commands in `.claude/stop-checks` when Claude tries to end its
  turn, and sends it back to work while one fails. Here those are `npm run lint`,
  `npm run typecheck` and `npm run test -- --changed`: fast and local, because they run
  outside `guard-bash.sh`. `STOP_CHECKS=off` in `.claude/settings.local.json` pauses it
  for one machine.
- `format.sh` runs after every Edit or Write and formats the whole file, not just the
  lines that changed. For TypeScript, JSON and Markdown it calls Prettier, which this
  repo doesn't install (Biome formats here), so on this repo's files it changes nothing.
  `npm run format` formats, and `npm run lint` in the stop checks fails on unformatted
  code. It has no `onFailure`: a formatter that fails should not block an edit.

How the guards are registered:

- The three guards (`protect-files.sh`, `guard-bash.sh`, `scan-secrets.sh`) are
  registered with `"onFailure": "block"` and a short `timeout` (15 seconds; 60 for the
  scan). If a script is missing, crashes, hangs, or prints malformed output, the tool
  call is blocked instead of allowed. The default is to let it through, and the default
  timeout is 600 seconds. `onFailure` needs Claude Code 2.1.295 or later, and this file's
  write fence 2.1.314: check `claude --version`, and run `claude doctor` to confirm this
  file still loads on the version you have.
- They use exec form (`"command": "/bin/bash"` plus `args`), so no shell parses the path
  and the scripts don't need the executable bit. The interpreter is an absolute path, and
  the scripts look for `jq`, `python3` and `gitleaks` in the system folders before PATH:
  see *A program planted on PATH*.
- Each guard blocks when the tool input names no file or command, rather than reading an
  empty answer as "nothing to check".

## A program planted on PATH

Exec form looks `command` up on PATH, and a hook inherits Claude Code's environment. When
a folder early on PATH is writable by the user Claude runs as, as nvm's `bin` folder and
`~/.local/bin` usually are, a `bash`, `jq` or `python3` placed there answers for the real
one in every hook. A fake `jq` that prints nothing turns a guard's check into "no file to
check" and lets the call through. So:

- The hooks here run `/bin/bash`, and the scripts take `jq`, `python3` and `gitleaks`
  from `/usr/bin`, `/bin`, `/usr/local/bin` or `/opt/homebrew/bin` before PATH.
- The deny list refuses edits to `~/.local/bin`, `~/bin` and `~/.nvm`.
- Start Claude Code by its full path (an alias such as `alias claude=/usr/bin/claude`),
  so a newer `claude` placed on the nvm path can't stand in for it.

## Plugin and model strings

- `enabledPlugins` turns on `security-guidance@claude-plugins-official`. Its model-backed
  reviews read `.claude/claude-security-guidance.md`, and `env` pins their model with
  `SECURITY_REVIEW_MODEL` and `SG_AGENTIC_MODEL`.
- `.claude/claude-security-guidance.md` is also read, whole, by the `security-reviewer`
  subagent. Keep it to rules specific to this repo: the plugin already carries a general
  vulnerability checklist.
  - The plugin sends it with every review as `### Project security guidance` plus the
    stripped file. It cuts that at 8,192 characters (`GUIDANCE_MAX_BYTES` in its
    `hooks/extensibility.py`), user and local guidance files included. Anything past
    the cap is dropped without a warning.
  - `test/security-guidance.test.ts` fails when the file outgrows the cap. It was 15
    characters over until 2026-12-23. That day, its header comment moved here to make room
    for S16's credential-file rule, leaving it at 8,174.
  - So a new rule means shortening or retiring an old one.
- Model names are exact strings, never aliases: `claude-opus-5-5` for those reviews, and
  `claude-haiku-5-5` for the verifier subagent (`.claude/agents/verifier.md`). An alias
  moves to a new model with no change in the repo.

## Commands that rewrite this file

`/fewer-permission-prompts` adds allow rules to `.claude/settings.json`, and
`/auto-mode-setup` drafts auto mode configuration. Claude can't write either settings
file, so you make the change. Review an allow rule before adding it: a narrow one approves
a call without the auto mode classifier seeing it. Put rules only your machine needs in
`.claude/settings.local.json`. Auto mode configuration belongs in
`~/.claude/settings.json`; the classifier ignores it in project settings.

## CODEOWNERS

`.github/CODEOWNERS` names who must review changes to agent configuration: `CLAUDE.md`,
`AGENTS.md`, `.claude/`, `.mcp.json`, and `.github/`. These files steer every session and,
through hooks and settings, run commands on every machine that opens the repo, so they
get the review that code gets. The file only takes effect once the default branch's
ruleset turns on **Require review from Code Owners**, and that needs a second person:
GitHub never lets authors approve their own PRs. `protect-files.sh` blocks Claude from
editing CODEOWNERS.
