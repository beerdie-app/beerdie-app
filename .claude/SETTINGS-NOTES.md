# What this project's settings.json can and cannot do

This repo runs on a fleet with `/etc/claude-code/managed-settings.json` in place. Managed
settings sit above every other level, and a lower level can only make a managed value
*stricter*, never looser. Check the live picture with `/status` (which managed source was
selected) and `claude doctor` (what got dropped).

## The permission lists here mirror the managed file

They are byte-for-byte the same rules. On a managed machine they are **ignored** -
`allowManagedPermissionRulesOnly: true` makes Claude Code disregard permission rules from
user, project, and local files and from `--allowedTools`. Only the managed rules apply.

They are kept here anyway for two reasons:

1. **Cloud sessions and CI do not read a device's managed file.** An Anthropic-hosted
   session or a CI container falls back to this file as its only permission policy. Without
   these rules, those contexts would run with no policy at all.
2. **One place to read.** A developer opening this repo sees the same policy that is in
   force, rather than having to go find the managed file.

The cost of the mirror is that it can drift. When the managed file changes, update this
file in the same commit, or the fallback policy silently diverges from the real one.

The allow list leaves out `rg`, `fd` and `tree` on purpose: `fd -x` and `rg --pre` run a
program and `tree -o` writes a file, and a narrow allow rule approves a call without the
auto mode classifier seeing it. `git diff` and `git log` stay, and `guard-bash.sh` blocks
their `--output`, which writes to any file. Claude searches with its own Grep and Glob
tools anyway.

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

- **Deny rules apply in every mode.** The mirrored deny list, and the managed one, hold.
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
  the scaffold relies on deny rules and hooks for its own files (see *Claude cannot
  change the scaffold's own controls*).
- **Tune it in `~/.claude/settings.json`.** The classifier ignores `autoMode` in project
  settings. Keep `"$defaults"` in every list you set, or your entries replace the
  built-in rules instead of adding to them.
- **`claude -p` starts in Manual** (2.1.302+). Pass `--permission-mode auto` for a
  non-interactive run that should use the classifier.
- **To keep sessions in Manual:** `"defaultMode": "default"` in your own
  `~/.claude/settings.json`, or `"disableAutoMode": "disable"` under `permissions` in the
  managed file for the whole fleet.

## The sandbox is off, deliberately

Managed settings no longer configure the sandbox, which means a project or user file
*could* turn it on. This file sets `sandbox.enabled: false` explicitly rather than
omitting the key, so a developer's own `~/.claude/settings.json` cannot re-enable it here.

The VM is the isolation boundary. Consequences worth knowing:

- `sandbox.credentials` deny and mask rules do not apply. Nothing unsets credential
  environment variables before a Bash command runs.
- There is no network egress allowlist on Bash. Outbound requests are governed only by
  the `Bash(curl *)` / `Bash(wget *)` ask rules and by whatever the VM's network permits.
- The permission deny rules still cover Claude's Read tool and the Bash commands it
  recognizes as file reads, but not an arbitrary script that opens a file itself.
- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` still applies, regardless of sandboxing. Set in the
  managed `env` block, it strips credential-looking variables from Bash commands and hooks,
  and on Linux runs Bash in its own PID namespace. It leaves `GH_TOKEN` and
  `GITHUB_TOKEN` in place, so keep the GitHub token narrow. The script says when the
  managed file doesn't set it.

## Claude cannot change the scaffold's own controls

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
hold in every mode, and like every permission rule here they apply on the fleet only once
the managed file has them. Add these to its `deny` list:

```json
"Edit(//**/.git/hooks/**)",
"Edit(//**/.git/config)",
"Edit(//**/.claude/settings.json)",
"Edit(//**/.claude/settings.local.json)",
"Edit(//**/.claude/hooks/**)",
"Edit(//**/.claude/stop-checks)",
"Edit(//**/.claude/scaffold-manifest)",
"Edit(//**/.github/workflows/**)",
"Edit(//**/CODEOWNERS)",
"Edit(//**/.gitleaksignore)",
"Edit(//**/.gitleaks.toml)",
"Edit(//**/.npmrc)",
"Edit(//**/.yarnrc.yml)",
"Edit(//**/bunfig.toml)",
"Edit(//**/uv.toml)",
"Edit(//**/pip.conf)",
"Edit(//**/.mcp.json)"
```

## Writes stay inside the repo; reads don't

`permissions.blockWritesOutsideWorkingDirectories` makes Claude's file tools refuse to
write outside the working directories in every permission mode, auto included. It doesn't
cover shell commands. With the Bash sandbox off, it is the closest thing to a filesystem
boundary that travels with the repo.

`blockReadsOutsideWorkingDirectories` is `false`. With it on, Claude's file tools and the
Bash commands Claude Code recognizes as reads refused every path outside the working
directories, such as the session scratchpad under `/tmp` and `~/.claude`, and that slowed
development down. It is off on the assumption that Claude Code sessions run in an
isolated environment, a cloud session or a local VM, with nothing sensitive on it. If
sessions run on a personal device with sensitive data, keep it `true` (the last note
says how). Notes:

- Outside the repo, reads are limited only by the deny rules. These name a few
  paths: `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.agent-env` and
  `~/.claude/.credentials.json`.
- The relative patterns (`.env*`, `secrets/**`, `*.pem`, `*.key`, `*.p12`, `id_rsa`,
  `id_ed25519`) match under the current directory, not elsewhere on the machine. So a
  `.env` in another checkout is readable. So are `~/.npmrc`, `~/.netrc`,
  `~/.git-credentials`, `~/.docker/config.json` and `~/.gnupg`, if they exist.
  `guard-bash.sh` blocks shell commands that name some of these; Claude's Read tool gets
  past it. To protect another file, add a home-anchored or absolute (`//`) `Read` deny
  rule to the managed file and to this one, in the same commit.
- `/tmp` is outside the working directories, so writes there are still refused. If a
  workflow genuinely writes somewhere else, add it with `/add-dir` for one session, or
  `additionalDirectories` in `.claude/settings.local.json`.
- A lower level can make a fence stricter, never looser. On a personal device with
  sensitive data, turn the read fence back on with
  `"blockReadsOutsideWorkingDirectories": true` in `.claude/settings.local.json`. To turn
  it back on for everyone, set it to `true` here and in the managed file, in the same
  commit. A developer's own settings can switch a fence off unless the managed file sets
  it; the script says when either is missing there.
- The write fence needs Claude Code 2.1.314 or later.

## What this file genuinely controls

- **Hooks.** `allowManagedHooksOnly` is `false`, so the hooks in `.claude/hooks/` run
  alongside the managed ones. With the sandbox off, `protect-files.sh` and `guard-bash.sh`
  are the only deterministic control that travels with the repo. Treat them as
  load-bearing. Two more:
  - `scan-secrets.sh` runs gitleaks on what each `git commit` would record and blocks the
    commit on a finding, with the values redacted. It fails closed without gitleaks;
    `SECRET_SCAN=off` in the `env` of `.claude/settings.local.json` turns it off for one
    machine. Claude cannot edit that file, `.gitleaksignore`, or `.gitleaks.toml`.
  - `stop-check.sh` runs the commands in `.claude/stop-checks` when Claude tries to end
    its turn, and sends it back to work while one fails. The file starts with every line
    commented out, so the hook does nothing until you list your checks: fast, local ones
    (typecheck, lint, the quick tests), because they run outside `guard-bash.sh`.
    `STOP_CHECKS=off` in `.claude/settings.local.json` pauses it for one machine.
  - The three guards (`protect-files.sh`, `guard-bash.sh`, `scan-secrets.sh`) are
    registered with `"onFailure": "block"` and a short `timeout` (15 seconds; 60 for the
    scan). If a script is missing, crashes, hangs, or prints malformed output, the tool
    call is blocked instead of allowed. The default is to let it through, and the default
    timeout is 600 seconds. `onFailure` needs Claude Code 2.1.295 or later, and this
    file's write fence 2.1.314: check `claude --version`, and run `claude doctor` to
    confirm this file still loads on the version you have.
  - They use exec form (`"command": "/bin/bash"` plus `args`), so no shell parses the
    path and the scripts don't need the executable bit. The interpreter is an absolute
    path, and the scripts look for `jq`, `python3` and `gitleaks` in the system folders
    before PATH: see *A program planted on PATH*.
  - Each guard blocks when the tool input names no file or command, rather than reading
    an empty answer as "nothing to check".
- **The security-guidance plugin's review model.** Its model-backed reviews default to a
  model that is not in the managed `availableModels` list, so `env` pins
  `SECURITY_REVIEW_MODEL` and `SG_AGENTIC_MODEL` to one that is.
- **Plugins**, skills, subagents, rules, and `CLAUDE.md`.

## A program planted on PATH

Exec form looks `command` up on PATH, and a hook inherits Claude Code's environment. When
a folder early on PATH is writable by the user Claude runs as, as nvm's `bin` folder and
`~/.local/bin` usually are, a `bash`, `jq` or `python3` placed there answers for the real
one in every hook. A fake `jq` that prints nothing turns a guard's check into "no file to
check" and lets the call through. So:

- The hooks here run `/bin/bash`, and the scripts take `jq`, `python3` and `gitleaks`
  from `/usr/bin`, `/bin`, `/usr/local/bin` or `/opt/homebrew/bin` before PATH.
- On the fleet, the managed hooks do the same with `/usr/bin/bash` and a fixed PATH, and a
  managed `guard-self.sh` blocks writes into folders on PATH, shell startup files and
  `.git/hooks` in every repository.
- Start Claude Code by its full path (an alias such as `alias claude=/usr/bin/claude`),
  so a newer `claude` placed on the nvm path can't stand in for it.

## The formatter hook

`format.sh` formats the whole file after every edit, not just the lines that changed. On a
codebase that is already formatted that is invisible. On one that isn't, Claude's first
one-line fix to a file arrives inside a whole-file style diff.

Repos prepared with `--existing` get the script but not the registration. To opt in, first
run the formatter over the codebase in one dedicated commit and add that commit's hash to
`.git-blame-ignore-revs`, then add this to the `hooks` object in `settings.json`:

```json
"PostToolUse": [
  {
    "matcher": "Edit|Write",
    "hooks": [
      {
        "type": "command",
        "command": "bash",
        "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/format.sh"],
        "timeout": 60
      }
    ]
  }
]
```

Leave `onFailure` at its default here: a formatter that fails should not block an edit.

## Commands that rewrite this file

`/fewer-permission-prompts` adds allow rules to `.claude/settings.json`, and
`/auto-mode-setup` drafts auto mode configuration. On this repo the first breaks the
byte-for-byte mirror of the managed permission lists, and its additions are ignored on the
fleet anyway. Move anything it adds to `.claude/settings.local.json`, or to the managed
file if the whole fleet needs it. Auto mode configuration belongs in
`~/.claude/settings.json`; the classifier ignores it in project settings.

## Two things that will not work here

- **MCP servers.** `allowManagedMcpServersOnly: true` with an empty `allowedMcpServers`
  means no MCP server loads. A `.mcp.json` in this repo would be inert.
- **Shell injection in skills.** `disableSkillShellExecution: true` replaces every
  `` !`command` `` in a project skill with `[shell command execution disabled by policy]`.
  The skills here ask Claude to run those commands as normal Bash calls instead. Do not
  reintroduce `!` injection - it will not fire, and the skill will read as a broken prompt.

## Skill tool grants

`allowManagedPermissionRulesOnly` also makes Claude Code ignore `allowed-tools` in project
and personal skills (Claude Code 2.1.282 or later), so the git commands `/commit`
pre-approves still prompt on the fleet. `/status` lists each skill whose grant was
ignored. Off the fleet, in cloud sessions and CI, the grant applies without a prompt, and
workspace trust never gates it.

## Model strings

`enforceAvailableModels: true` restricts models to the managed `availableModels` list.
Use exact strings in agent frontmatter (`claude-haiku-5-5`), never aliases (`haiku`).
The scaffold names two: `claude-haiku-5-5` for the verifier subagent and
`claude-opus-5-5` for the security-guidance reviews. `init-claude-repo.sh` checks both
against the managed list when it can read it, and says if either is not permitted.

## CODEOWNERS

`.github/CODEOWNERS` names who must review changes to agent configuration: `CLAUDE.md`,
`AGENTS.md`, `.claude/`, `.mcp.json`, and `.github/`. These files steer every session and,
through hooks and settings, run commands on every machine that opens the repo, so they
get the review that code gets. The file only takes effect once the default branch's
ruleset turns on **Require review from Code Owners**, and that needs a second person:
GitHub never lets authors approve their own PRs. `protect-files.sh` blocks Claude from
editing CODEOWNERS.
