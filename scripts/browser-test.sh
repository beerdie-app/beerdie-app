#!/usr/bin/env bash
# The browser smoke test (SPEC.md §5 "Browser"): Chromium from the Playwright image,
# pinned by digest, against a fresh container on a scratch volume. Then the recovery pass
# (SPEC.md §3.4 "Recovery"): the same league, its container recreated with a new
# SETUP_TOKEN. Then the import pass (SPEC.md §3.9 "Import"): a fresh volume and token, since
# an import needs an instance where setup hasn't run. Needs Docker; leaves nothing running.
# Extra arguments go to each `playwright test`.
#
#   npm run test:browser
set -euo pipefail

# The image's browsers only work with the same Playwright release: bump this and
# @playwright/test in package.json together.
IMAGE="mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe"
PROJECT="beerdie-browser"
BASE_URL="http://localhost:8080"
# Its own image name and no restart (docker/compose.scratch.yml).
COMPOSE=(docker compose -p "$PROJECT" -f docker-compose.yml -f docker/compose.scratch.yml)

cd "$(dirname "$0")/.."

installed="$(node -p 'require("./node_modules/@playwright/test/package.json").version')"
if [[ "$IMAGE" != *":v${installed}-"* ]]; then
  echo "browser-test: @playwright/test is ${installed}, but the image is ${IMAGE%%@*}." >&2
  echo "browser-test: bump both together (scripts/browser-test.sh and package.json)." >&2
  exit 1
fi

# Quiet unless it fails.
run_quietly() {
  local output
  if ! output="$("$@" 2>&1)"; then
    echo "$output" >&2
    echo "browser-test: '$*' failed" >&2
    return 1
  fi
}

# A throwaway setup token: random per run, never a real credential. Passed to compose
# and to the test by name, so it never appears in a command line.
SETUP_TOKEN="$(openssl rand -base64 32)"
PUBLIC_ORIGIN="$BASE_URL"
export SETUP_TOKEN PUBLIC_ORIGIN BASE_URL

cleanup() {
  run_quietly "${COMPOSE[@]}" down -v ||
    echo "browser-test: cleanup failed; run: ${COMPOSE[*]} down -v" >&2
}
trap cleanup EXIT

run_quietly npm run build
run_quietly "${COMPOSE[@]}" up -d --build --quiet-pull
curl -s --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null "$BASE_URL/health"

# Rootless Docker maps the container's root to you. Rootful Docker needs your UID, or
# the failure screenshots it writes into the checkout would belong to root.
user_args=()
if ! docker info --format '{{.SecurityOptions}}' | grep -q rootless; then
  user_args=(--user "$(id -u):$(id -g)")
fi

# The checkout is read-only inside the container: the Playwright packages run only
# there, so they can't plant anything the host runs later. Only test-results/ is
# writable. The local bin, never npx, so a missing install fails instead of downloading.
# BROWSER_PASS picks the spec (test/browser/playwright.config.ts).
mkdir -p test-results
playwright() {
  docker run --rm --network host "${user_args[@]}" \
    -e HOME=/tmp -e BASE_URL -e SETUP_TOKEN -e BROWSER_PASS \
    -v "$PWD:/work:ro" -v "$PWD/test-results:/work/test-results" -w /work \
    "$IMAGE" node_modules/.bin/playwright test -c test/browser "$@"
}

BROWSER_PASS=smoke
export BROWSER_PASS
playwright "$@"

# A new throwaway token, the same volume: compose recreates the container with it, and
# setup reopens for recovery.
SETUP_TOKEN="$(openssl rand -base64 32)"
BROWSER_PASS=recovery
run_quietly "${COMPOSE[@]}" up -d --quiet-pull
curl -s --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null "$BASE_URL/health"
# Arguments that pick smoke tests may pick none here. Without any, an empty recovery pass
# (a renamed spec) fails instead of passing quietly.
extra=()
if (($#)); then extra=(--pass-with-no-tests); fi
playwright "${extra[@]}" "$@"

# A fresh volume and a new throwaway token: an import needs an instance where setup hasn't
# run. The image is the one built above.
SETUP_TOKEN="$(openssl rand -base64 32)"
BROWSER_PASS=import
run_quietly "${COMPOSE[@]}" down -v
run_quietly "${COMPOSE[@]}" up -d --quiet-pull
curl -s --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null "$BASE_URL/health"
playwright "${extra[@]}" "$@"
