#!/usr/bin/env bash
# PreToolUse hook (matcher: Bash)
# Scans what a `git commit` is about to record for secrets with gitleaks, and blocks the
# commit when the scan does not pass. Findings are redacted before Claude sees them.
#
# It picks out commit commands itself instead of using the hook's `if` field, because
# `if` fails open on a command it cannot parse.
#
# FAILS CLOSED: a commit is blocked when gitleaks, or both jq and python3, are missing,
# or when the input can't be read. A person can turn the scan off for one machine with
# SECRET_SCAN=off in the env of .claude/settings.local.json, which Claude cannot edit.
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
  echo "Blocked: this repository's scan-secrets hook couldn't read the tool input. It needs jq or python3 and JSON input. Install one, or remove the hook from .claude/settings.json." >&2
  exit 2
fi
if [ -z "$CMD" ]; then
  echo "Blocked: this repository's scan-secrets hook found no command in the tool input, so it can't tell whether it commits." >&2
  exit 2
fi

# Only commits. A false match (`git log --grep commit`) just runs a harmless scan.
grep -Eq '(^|[^[:alnum:]_.-])git([[:space:]]+[^;&|[:space:]]+)*[[:space:]]+commit([[:space:]]|$)' <<<"$CMD" \
  || exit 0

[ "${SECRET_SCAN:-}" = off ] && exit 0

GITLEAKS=$(find_tool gitleaks || true)
if [ -z "$GITLEAKS" ]; then
  echo "Blocked: this repository scans every commit for secrets with gitleaks, and gitleaks is not installed. Ask the user to install it (https://github.com/gitleaks/gitleaks), or to set SECRET_SCAN=off in the env of .claude/settings.local.json for this machine." >&2
  exit 2
fi

cd "${CLAUDE_PROJECT_DIR:-$PWD}" 2>/dev/null || true

scan() {   # gitleaks 8.19+ has `git`; older releases only `protect`
  if "$GITLEAKS" git --help >/dev/null 2>&1; then
    "$GITLEAKS" git --pre-commit --redact --no-banner --verbose "$@" .
  else
    "$GITLEAKS" protect --redact --no-banner --verbose "$@"
  fi
}

# Does the commit record more than the index? `git commit -a`, and a commit that names
# files (`git commit -m x README.md`, -o/--only, -i/--include, --pathspec-from-file),
# record those files as they are on disk, staged or not. Answers 1 (scan unstaged changes
# too) or 0. Without python3 to read the command's quoting, it answers 1.
records_worktree() {
  [ -n "$PY" ] || { echo 1; return; }
  "$PY" -I - "$CMD" <<'PYCOMMIT' 2>/dev/null || echo 1
import os, shlex, sys

lex = shlex.shlex(sys.argv[1], posix=True, punctuation_chars=True)
lex.whitespace_split = True
toks = list(lex)
SEPARATORS = {";", "&&", "||", "|", "&", "(", ")", "|&", ";;"}
GLOBAL_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"}
LONG_WITH_VALUE = {"--message", "--file", "--author", "--date", "--fixup", "--squash",
                   "--template", "--cleanup", "--trailer", "--reuse-message",
                   "--reedit-message", "--pathspec-from-file"}
SHORT_WITH_VALUE = set("mFCct")
SHORT_OPTIONAL_VALUE = set("Su")   # -S<keyid>, -u<mode>: the rest of the word is the value
WORKTREE_LONG = {"--all", "--only", "--include", "--pathspec-from-file"}
WORKTREE_SHORT = set("aoi")

def commit_reads_worktree(args):
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            return len(args) > i + 1
        if a.startswith("--"):
            name = a.split("=", 1)[0]
            if name in WORKTREE_LONG:
                return True
            if name in LONG_WITH_VALUE and "=" not in a:
                i += 1
        elif a.startswith("-") and len(a) > 1:
            for j, ch in enumerate(a[1:], 1):
                if ch in WORKTREE_SHORT:
                    return True
                if ch in SHORT_WITH_VALUE:
                    if j == len(a) - 1:
                        i += 1
                    break
                if ch in SHORT_OPTIONAL_VALUE:
                    break
        else:
            return True          # a pathspec
        i += 1
    return False

def without_redirects(seg):
    out, skip = [], False
    for n, t in enumerate(seg):
        if skip:
            skip = False
            continue
        if t and set(t) <= set("<>&") and ("<" in t or ">" in t):
            skip = not t.endswith("&") or t in (">&", "<&")
            if out and out[-1].isdigit():
                out.pop()        # the 2 in 2>&1
            continue
        out.append(t)
    return out

segment = []
for t in toks + [";"]:
    if t not in SEPARATORS:
        segment.append(t)
        continue
    segment = without_redirects(segment)
    k = 0
    while k < len(segment) and "=" in segment[k] and not segment[k].startswith("-"):
        k += 1                   # leading VAR=value assignments
    if k < len(segment) and os.path.basename(segment[k]) == "git":
        k += 1
        while k < len(segment) and segment[k].startswith("-"):
            opt = segment[k]
            k += 2 if (opt in GLOBAL_WITH_VALUE) else 1
        if k < len(segment) and segment[k] == "commit":
            if commit_reads_worktree(segment[k + 1:]):
                print(1)
                sys.exit(0)
    segment = []
print(0)
PYCOMMIT
}

out=$(scan --staged 2>&1); rc=$?
if [ "$rc" -eq 0 ] && [ "$(records_worktree)" != 0 ]; then
  out=$(scan 2>&1); rc=$?
fi

if [ "$rc" -ne 0 ]; then
  printf 'Blocked: the secret scan did not pass (gitleaks exit %s). Its output, with secret values redacted:\n\n%s\n\nRemove the secret and load it from the environment or a secret manager, then stage again. If this is a false positive, tell the user; do not add an ignore entry yourself.\n' \
    "$rc" "$(printf '%s\n' "$out" | tail -n 40)" >&2
  exit 2
fi
exit 0
