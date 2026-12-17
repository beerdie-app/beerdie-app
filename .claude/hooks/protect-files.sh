#!/usr/bin/env bash
# PreToolUse hook (matcher: Edit|Write|NotebookEdit)
# Blocks edits to sensitive or agent-configuration paths.
# Exit 2 = block; the stderr message is fed back to Claude as feedback.
#
# FAILS CLOSED: blocks when neither jq nor python3 is available, when the input isn't
# JSON, and when it names no file, rather than silently allowing the edit.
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

if ! FILE_PATH=$(extract tool_input.file_path); then
  echo "Blocked: this repository's protect-files hook couldn't read the tool input. It needs jq or python3 and JSON input. Install one, or remove the hook from .claude/settings.json." >&2
  exit 2
fi
[ -z "$FILE_PATH" ] && FILE_PATH=$(extract tool_input.notebook_path)
if [ -z "$FILE_PATH" ]; then
  echo "Blocked: this repository's protect-files hook found no file path in the tool input, so it can't check the edit." >&2
  exit 2
fi

# Normalize Windows separators so the patterns below match.
FILE_PATH="${FILE_PATH//\\//}"
NAME="${FILE_PATH##*/}"

block() {
  echo "Blocked: '$FILE_PATH' $1. Ask the user to make this change, or explain why it is required and let them do it." >&2
  exit 2
}

# Environment files by name: .env and .env.<anything>, except the templates that exist
# to be committed. .envrc runs code whenever direnv loads it.
case "$NAME" in
  .env.example|.env.sample|.env.template) ;;
  .env|.env.*|.envrc) block "is an environment file" ;;
esac

PROTECTED=(
  "secrets/"
  ".git/"
  ".github/workflows/"
  ".claude/settings"
  ".claude/hooks/"
  ".claude/scaffold-manifest"
  ".claude/stop-checks"
  "CODEOWNERS"
  ".gitleaksignore"
  ".gitleaks.toml"
  ".npmrc"
  ".yarnrc.yml"
  "bunfig.toml"
  "uv.toml"
  "pip.conf"
  ".mcp.json"
  "id_rsa"
  ".pem"
  ".p12"
  ".keystore"
  "package-lock.json"
  "pnpm-lock.yaml"
  "yarn.lock"
  "Cargo.lock"
  "poetry.lock"
  "go.sum"
)

for pattern in "${PROTECTED[@]}"; do
  if [[ "$FILE_PATH" == *"$pattern"* ]]; then
    block "matches protected pattern '$pattern'"
  fi
done

exit 0
