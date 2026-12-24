# The same bundle Cloudflare runs, on standalone workerd. Build the bundle first:
#   npm run build && docker compose up -d --build
#
# Base image pinned by digest; Dependabot proposes updates. Its workerd must be at least
# as new as compatibility_date in wrangler.jsonc and docker/config.capnp. It is a
# multi-arch index (amd64, arm64), and this file runs nothing, so the release builds both
# without emulation (.github/workflows/release.yml).
FROM cloudflare/workerd:1.20261216.1@sha256:5e95d9e36feef21d84d0d161d736941a5f319a32a1b1f9b17dc1821e41e06570

# Root-owned and read-only to the runtime user.
COPY dist/index.js docker/config.capnp /app/

# workerd runs as a non-root user (SPEC.md §3.10). The upstream image already uses 65532,
# which owns /data there; stated here so a base image bump can't change it
# (test/distribution.test.ts).
USER 65532:65532

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/workerd", "serve", "/app/config.capnp"]
