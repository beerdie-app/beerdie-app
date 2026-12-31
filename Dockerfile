# The same bundle Cloudflare runs, on standalone workerd. Build the bundle first:
#   npm run build && docker compose up -d --build
#
# Base image pinned by digest; Dependabot proposes updates. Its workerd must be at least
# as new as compatibility_date in wrangler.jsonc and docker/config.capnp. It is a
# multi-arch index (amd64, arm64), and this file runs nothing, so the release builds both
# without emulation (.github/workflows/release.yml).
FROM cloudflare/workerd:1.20261217.1@sha256:21173d88ca2c990bfc90e8fa5e3d12ce9d782d6af1811f0a4e5f262adf6d622d

# Root-owned and read-only to the runtime user.
COPY dist/index.js docker/config.capnp /app/

# workerd runs as a non-root user (SPEC.md §3.10). The upstream image already uses 65532,
# which owns /data there; stated here so a base image bump can't change it
# (test/distribution.test.ts).
USER 65532:65532

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/workerd", "serve", "/app/config.capnp"]
