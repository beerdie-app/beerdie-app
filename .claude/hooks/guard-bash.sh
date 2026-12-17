#!/usr/bin/env bash
# PreToolUse hook (matcher: Bash)
# Deterministic backstop against destructive and exfiltration-shaped commands.
# Defense in depth, and defeatable (variables, encodings, indirection). The controls
# that hold are permission deny rules and an OS-level boundary: the Bash sandbox, or
# the VM or container the session runs in.
#
# FAILS CLOSED: blocks when neither jq nor python3 is available, when the input isn't
# JSON, and when it holds no command, rather than silently allowing every command.
set -uo pipefail

INPUT=$(cat)

# Tools come from the system folders first. A folder earlier on PATH can be writable by
# this user (nvm's bin, ~/.local/bin), and a jq planted there that prints nothing would
# switch this check off. PATH is the last resort, for machines that keep them elsewhere.
find_tool() {
  local d
  for d in /usr/bin /bin /usr/local/bin /opt/homebrew/bin; do
    if [ -x "$d/$1" ]; then printf '%s' "$d/$1"; return 0; fi
  done
  command -v "$1" 2>/dev/null
}
JQ=$(find_tool jq || true)
PY=$(find_tool python3 || true)

extract() {   # $1 = dotted path, e.g. tool_input.command
  if [ -n "$JQ" ]; then
    printf '%s' "$INPUT" | "$JQ" -r ".$1 // empty"
  elif [ -n "$PY" ]; then
    printf '%s' "$INPUT" | "$PY" -I -c 'import json,sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
for k in sys.argv[1].split("."):
    d = d.get(k) if isinstance(d, dict) else None
print(d if isinstance(d, str) else "")' "$1"
  else
    return 1
  fi
}

if ! CMD=$(extract tool_input.command); then
  echo "Blocked: this repository's guard-bash hook couldn't read the tool input. It needs jq or python3 and JSON input. Install one, or remove the hook from .claude/settings.json." >&2
  exit 2
fi
if [ -z "$CMD" ]; then
  echo "Blocked: this repository's guard-bash hook found no command in the tool input, so it can't check it." >&2
  exit 2
fi

block() { echo "Blocked by repo policy: $1" >&2; exit 2; }

# git's global options (-C <path>, -c <key=value>, --git-dir=..., --no-pager, ...) sit
# between "git" and the subcommand, where the checks below would miss them:
# "git -C . push --force" is a force push too. GITCMD is the command with those options
# taken out, and the git checks look at both forms.
GITCMD=$(sed -E 's/(^|[^[:alnum:]_.-])git(([[:space:]]+(-C|-c)[[:space:]]+[^[:space:];&|]+)|([[:space:]]+--(git-dir|work-tree|namespace|config-env)(=[^[:space:];&|]+|[[:space:]]+[^[:space:];&|]+))|([[:space:]]+(--no-pager|-P|--paginate|-p|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks)))+/\1git/g' <<<"$CMD")
GITCHECK="$CMD"$'\n'"$GITCMD"

# Remote code execution: piping a download into a shell
grep -Eq '(curl|wget|fetch)[^|;&]*\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|k|)sh' <<<"$CMD" \
  && block "downloading and piping to a shell"

# Recursive deletion of anything above the working tree: a recursive flag in any
# position (-rf, -f -r, --recursive) and a target that starts at /, ~, $HOME or ..
if grep -Eq '(^|[;&|[:space:](])rm[[:space:]]([^;&|]*[[:space:]])?(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)([[:space:]]|$)' <<<"$CMD" \
   && grep -Eq '(^|[;&|[:space:](])rm[[:space:]]([^;&|]*[[:space:]])?["'"'"']?(/|~|\$HOME|\$\{HOME\}|\.\.)' <<<"$CMD"; then
  block "recursive delete outside the working tree"
fi

# Reading credential stores through the shell
grep -Eq '(\.ssh/|\.aws/credentials|\.gnupg|\.netrc|\.npmrc|id_rsa|id_ed25519)' <<<"$CMD" \
  && block "touching a credential store"

# Dumping the environment (classic exfiltration precursor)
grep -Eq '(^|[;&|[:space:]])(env|printenv|set)([[:space:]]|$).*(\||>|curl|nc |base64)' <<<"$CMD" \
  && block "dumping the environment into another command"

# History rewriting / force push, in every spelling: --force and its lease variants, -f,
# a +refspec, and deleting remote branches (--delete, -d, :branch, --prune).
grep -Eq 'git[[:space:]]+push[^;&|]*[[:space:]](--force[a-z-]*|-f|-[a-zA-Z]*f[a-zA-Z]*)([[:space:]=]|$)' <<<"$GITCHECK" \
  && block "force push"
grep -Eq 'git[[:space:]]+push[^;&|]*[[:space:]]\+[^[:space:]]' <<<"$GITCHECK" \
  && block "force push (a +refspec overwrites the remote branch)"
grep -Eq 'git[[:space:]]+push[^;&|]*[[:space:]](--delete|-d|--prune)([[:space:]]|$)|git[[:space:]]+push[^;&|]*[[:space:]]:[^[:space:]]' <<<"$GITCHECK" \
  && block "deleting a remote branch"

grep -Eq 'git[[:space:]]+push[^;&|]*(https?://|git@|ssh://)' <<<"$GITCHECK" \
  && block "git push to an explicit URL rather than a named remote"

grep -Eq 'git[[:space:]]+remote[[:space:]]+(add|set-url)' <<<"$GITCHECK" \
  && block "changing git remotes"
grep -Eq 'git[[:space:]]+(reset[[:space:]]+--hard[[:space:]]+origin|filter-branch|push[^;&|]*--mirror)' <<<"$GITCHECK" \
  && block "destructive git history operation"

# Writing the scaffold's own controls, or git's hooks and config, through the shell.
# protect-files.sh and the Edit deny rules cover Claude's file tools; this covers
# redirects, tee, sed -i and file commands that name one of these paths. It matches text, so it is a backstop: a script
# that opens the file itself gets past it. Lockfiles are left out on purpose, because
# package managers rewrite them as part of normal work.
PROTECTED_RE='(\.claude/(settings[^/[:space:]"'"'"']*|hooks/[^[:space:]"'"'"']*|hooks([[:space:]"'"'"']|$)|stop-checks|scaffold-manifest)|\.github/workflows|(^|[/[:space:]"'"'"'])CODEOWNERS|\.gitleaksignore|\.gitleaks\.toml|\.npmrc|\.yarnrc\.yml|bunfig\.toml|uv\.toml|pip\.conf|\.mcp\.json|\.git/(hooks|config))'
if grep -Eq "$PROTECTED_RE" <<<"$CMD"; then
  grep -Eq ">>?[[:space:]]*[\"']?[^[:space:];&|]*${PROTECTED_RE}" <<<"$CMD" \
    && block "redirecting output into a protected file; ask the user to make this change"
  grep -Eq '(^|[;&|[:space:]])(tee|cp|mv|rm|rmdir|unlink|ln|install|truncate|touch|chmod|chown|dd)([[:space:]]|$)' <<<"$CMD" \
    && block "a file command on a protected path (hooks, settings, stop-checks, CODEOWNERS, workflows, package manager settings, .git/hooks, .git/config); ask the user to make this change"
  grep -Eq '(^|[;&|[:space:]])(sed|perl|ruby)[[:space:]]+([^;&|]*[[:space:]])?-[a-zA-Z]*i' <<<"$CMD" \
    && block "editing a protected file in place; ask the user to make this change"
  grep -Eq 'git[[:space:]]+(checkout|restore|rm|mv|apply)([[:space:]]|$)' <<<"$GITCHECK" \
    && block "a git command that would rewrite a protected file; ask the user to make this change"
fi

# git diff, log and show can write their output to any file with --output, and the
# permission rules approve git diff and git log without review.
grep -Eq 'git[[:space:]]+(diff|log|show|whatchanged|range-diff)[^;&|]*[[:space:]]--output([=[:space:]]|$)' <<<"$GITCHECK" \
  && block "git --output writes to a file; print the output instead"

# Publishing
grep -Eq '(npm|pnpm|yarn)[[:space:]]+publish|cargo[[:space:]]+publish|twine[[:space:]]+upload' <<<"$CMD" \
  && block "publishing a package"

# Reverse shells / raw sockets
grep -Eq '(^|[;&|[:space:]])(nc|ncat|netcat|socat)([[:space:]]|$)' <<<"$CMD" \
  && block "raw socket tool"

# Widening permissions
grep -Eq 'chmod[[:space:]]+(-[a-zA-Z]+[[:space:]]+)?(777|a\+rwx|o\+w)' <<<"$CMD" \
  && block "world-writable chmod"

exit 0
