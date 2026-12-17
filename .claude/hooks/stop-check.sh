#!/usr/bin/env bash
# Stop hook
# Runs the checks listed in .claude/stop-checks when Claude tries to end its turn, and
# sends Claude back to work (exit 2, reason on stderr) while any of them fails.
#
# - Does nothing while .claude/stop-checks lists no commands.
# - Skips the run when the working tree is unchanged since the checks last passed.
# - Lets the turn end when Claude was already sent back and has changed nothing since:
#   repeating the same failure would only loop. (Claude Code also overrides the ninth
#   consecutive block; CLAUDE_CODE_STOP_HOOK_BLOCK_CAP changes that.)
# - The commands run on this machine outside guard-bash.sh, so list local checks only.
# - STOP_CHECKS=off in the env of .claude/settings.local.json pauses it for one machine.
# Must not fail the turn on its own errors: anything unexpected exits 0.
set -uo pipefail

INPUT=$(cat)
ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"
LIST="$ROOT/.claude/stop-checks"
cd "$ROOT" 2>/dev/null || exit 0
[ -f "$LIST" ] || exit 0
[ "${STOP_CHECKS:-}" = off ] && exit 0

CHECKS=()
while IFS= read -r line || [ -n "$line" ]; do
  line="${line#"${line%%[![:space:]]*}"}"
  case "$line" in ""|"#"*) continue ;; esac
  CHECKS+=("$line")
done < "$LIST"
[ "${#CHECKS[@]}" -gt 0 ] || exit 0

ACTIVE=false
if command -v jq >/dev/null 2>&1; then
  [ "$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null)" = true ] && ACTIVE=true
elif printf '%s' "$INPUT" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then
  ACTIVE=true
fi

# Fingerprint of the working tree, so unchanged work is not checked twice.
STATE=""; FP=""
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  STATE="$(git rev-parse --git-dir)/claude-scaffold/stop-check"
  untracked=$(git ls-files -o --exclude-standard 2>/dev/null)
  FP=$( {
    git rev-parse HEAD 2>/dev/null
    git diff HEAD 2>/dev/null; git diff --cached 2>/dev/null; git diff 2>/dev/null
    printf '%s\n' "$untracked"
    [ -n "$untracked" ] && printf '%s\n' "$untracked" | git hash-object --stdin-paths 2>/dev/null
    cat "$LIST"
  } | git hash-object --stdin 2>/dev/null)
  mkdir -p "$(dirname "$STATE")" 2>/dev/null || STATE=""
fi
if [ -n "$STATE" ] && [ -n "$FP" ]; then
  [ "$(cat "$STATE.pass" 2>/dev/null)" = "$FP" ] && exit 0
  if [ "$ACTIVE" = true ] && [ "$(cat "$STATE.fail" 2>/dev/null)" = "$FP" ]; then
    exit 0
  fi
fi

failed=0; report=""
for c in "${CHECKS[@]}"; do
  out=$(bash -c "$c" 2>&1 < /dev/null); rc=$?
  if [ "$rc" -ne 0 ]; then
    failed=$((failed + 1))
    report="${report}"$'\n'"FAILED (exit ${rc}): ${c}"$'\n'"$(printf '%s\n' "$out" | tail -n 40)"$'\n'
  fi
done

if [ "$failed" -eq 0 ]; then
  if [ -n "$STATE" ] && [ -n "$FP" ]; then
    printf '%s' "$FP" > "$STATE.pass" 2>/dev/null
    : > "$STATE.fail" 2>/dev/null
  fi
  exit 0
fi

if [ -n "$STATE" ] && [ -n "$FP" ]; then printf '%s' "$FP" > "$STATE.fail" 2>/dev/null; fi
printf 'Not done yet: %s of %s checks in .claude/stop-checks failed. Fix the cause rather than the check; .claude/stop-checks is not yours to edit.\n%s' \
  "$failed" "${#CHECKS[@]}" "$report" >&2
exit 2
