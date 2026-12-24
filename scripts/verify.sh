#!/usr/bin/env bash
# The one command (SPEC.md §6): every automated check, then the end-to-end phases against
# the container and against `wrangler dev`. Exits non-zero on the first failure, and stops
# everything it started either way. Needs Docker, and ports 8080 and 8787 free.
#
#   npm run verify
#
# Every SETUP_TOKEN here is a throwaway: random per run, never a real credential. It is
# passed to compose and e2e.mjs in the environment and to wrangler in a file readable only
# by you, so it never appears in a command line. The state file e2e.mjs keeps between
# phases holds live sessions for these throwaway instances, and goes with the rest of the
# work directory at the end.
set -euo pipefail

BASE="http://localhost:8080"
DEV_BASE="http://localhost:8787"
# Its own project, image name and no restart (docker/compose.scratch.yml): building the
# checkout never retags the release image a real instance on this daemon runs.
COMPOSE=(docker compose -p beerdie-verify -f docker-compose.yml -f docker/compose.scratch.yml)
# Pinned by digest, as the Playwright image is (scripts/browser-test.sh). Runs offline, with
# no network and no GitHub token.
ZIZMOR_IMAGE="ghcr.io/zizmorcore/zizmor:1.33.1@sha256:ecd3ffe6158de1322e05a044ed43749bee12b1dccb7e1a7859bc6ac4b2a1c516"

cd "$(dirname "$0")/.."

# Mode 0700. Holds the e2e state file, the saved export (e2e.mjs writes it under TMPDIR),
# wrangler's env file, data and log.
WORK="$(mktemp -d)"

cleanup() {
  if [[ -s "$WORK/wrangler.pid" ]]; then
    # wrangler dev leaves its workerd children running when only it is killed (CLAUDE.md),
    # so the whole process group goes.
    kill -- -"$(cat "$WORK/wrangler.pid")" 2>/dev/null || true
  fi
  "${COMPOSE[@]}" down -v >/dev/null 2>&1 ||
    echo "verify: cleanup failed; run: ${COMPOSE[*]} down -v" >&2
  rm -rf "$WORK"
}
trap cleanup EXIT

step() {
  printf '\n=== verify %s\n' "$*"
}

# Quiet unless it fails.
quietly() {
  local output
  if ! output="$("$@" 2>&1)"; then
    echo "$output" >&2
    echo "verify: '$*' failed" >&2
    return 1
  fi
}

# Nothing may answer yet where this starts its instances. Your own `npm run dev` on 8787
# would get this run's setup attempts (and their throwaway token), and wrangler with
# --port doesn't move to a free port: it fails, and the next check would reach yours.
ensure_free() {
  if curl -s -o /dev/null --max-time 2 "$1/health"; then
    echo "verify: something already answers on $1; stop it first" >&2
    exit 1
  fi
}

wait_for() {
  if ! curl -s --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null "$1/health"; then
    echo "verify: $1 never answered /health" >&2
    return 1
  fi
}

e2e() {
  TMPDIR="$WORK" node scripts/e2e.mjs "$@"
}

new_token() {
  SETUP_TOKEN="$(openssl rand -base64 32)"
  export SETUP_TOKEN
}

# secrets_only_from <wrangler log> <file name>: wrangler logs "Using secrets defined in
# <path>" for each file it reads secrets from. Succeeds only if there is at least one such
# line and each names that file. Requiring the line means a wrangler whose message changes
# fails here, rather than passing unchecked.
secrets_only_from() {
  local sources source
  sources="$(grep -o 'Using secrets defined in .*' "$1" | sed 's/^Using secrets defined in //')" || return 1
  while IFS= read -r source; do
    [[ "$source" == "$2" || "$source" == */"$2" ]] || return 1
  done <<<"$sources"
}

ensure_free "$BASE"
ensure_free "$DEV_BASE"

step "1/9: lint, typecheck, tests, browser test, zizmor"
npm run lint
npm run typecheck
npm test
# Starts and removes its own container on 8080, so it runs before step 3 claims the port.
npm run test:browser
# The workflows in .github/workflows, and any drafts in docs/ci waiting for a person to move
# them there. zizmor given a directory looks only in .github/workflows, so each file is
# named, and only those files are mounted, read-only.
shopt -s nullglob
workflows=(.github/workflows/*.yml .github/workflows/*.yaml docs/ci/*.yml docs/ci/*.yaml)
shopt -u nullglob
if ((${#workflows[@]} == 0)); then
  echo "verify: no workflows in .github/workflows or docs/ci" >&2
  exit 1
fi
mounts=()
for workflow in "${workflows[@]}"; do
  mounts+=(-v "$PWD/$workflow:/work/$workflow:ro")
done
docker run --rm --network none "${mounts[@]}" -w /work "$ZIZMOR_IMAGE" \
  --offline --persona pedantic "${workflows[@]}"

step "2/9: bundle and image"
npm run build
quietly "${COMPOSE[@]}" build

step "3/9: container on a fresh volume"
ensure_free "$BASE"
new_token
PUBLIC_ORIGIN="$BASE"
export PUBLIC_ORIGIN
quietly "${COMPOSE[@]}" down -v
quietly "${COMPOSE[@]}" up -d
wait_for "$BASE"
# SPEC.md §3.10: workerd runs as a non-root user.
user="$(docker inspect "$("${COMPOSE[@]}" ps -q beerdie)" --format '{{.Config.User}}')"
if [[ ! "$user" =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]; then
  echo "verify: the container runs as '$user', expected a non-root uid:gid" >&2
  exit 1
fi
echo "ok   the container runs as $user"

step "4/9: e2e full"
e2e --base "$BASE" --phase full --state "$WORK/state.json"

step "5/9: restart, then e2e after-restart"
quietly "${COMPOSE[@]}" restart
wait_for "$BASE"
e2e --base "$BASE" --phase after-restart --state "$WORK/state.json"

step "6/9: recreate with a new token on the same volume, then e2e recover"
new_token
quietly "${COMPOSE[@]}" up -d
wait_for "$BASE"
e2e --base "$BASE" --phase recover --state "$WORK/state.json"

step "7/9: a fresh volume and token, then e2e import"
new_token
quietly "${COMPOSE[@]}" down -v
quietly "${COMPOSE[@]}" up -d
wait_for "$BASE"
e2e --base "$BASE" --phase import --state "$WORK/state.json"

step "8/9: wrangler dev on a fresh store, then e2e full"
quietly "${COMPOSE[@]}" down -v
ensure_free "$DEV_BASE"
new_token
# --env-file wins over a .dev.vars in the checkout, which may hold a real token.
(umask 077 && printf 'SETUP_TOKEN=%s\n' "$SETUP_TOKEN" >"$WORK/dev.env")
# A process group of its own, whose id the pid file records, so cleanup stops all of it.
# The inner shell expands $$ (its own pid, the group's id), so the quotes are single.
# shellcheck disable=SC2016
setsid bash -c 'echo $$ >"$0" && exec "$@"' "$WORK/wrangler.pid" \
  node_modules/.bin/wrangler dev --ip 127.0.0.1 --port 8787 --persist-to "$WORK/dev" \
  --env-file "$WORK/dev.env" --show-interactive-dev-session=false \
  >"$WORK/wrangler.log" 2>&1 &
# And what answers must be the wrangler this started, still running.
if ! wait_for "$DEV_BASE" || ! kill -0 -- -"$(cat "$WORK/wrangler.pid")" 2>/dev/null; then
  cat "$WORK/wrangler.log" >&2
  echo "verify: wrangler dev didn't start" >&2
  exit 1
fi
# And it took its secrets from dev.env alone. --env-file keeping wrangler off .dev.vars is
# how wrangler 4.173.1 behaves, and package.json allows newer 4.x. The lines name paths,
# never values.
if ! secrets_only_from "$WORK/wrangler.log" dev.env; then
  grep 'Using secrets defined in' "$WORK/wrangler.log" >&2 || true
  echo "verify: wrangler dev didn't take its secrets from dev.env alone" >&2
  exit 1
fi
e2e --base "$DEV_BASE" --phase full

step "9/9: stop everything"
# The EXIT trap does it, on failure too.
echo "verify: every step passed"
