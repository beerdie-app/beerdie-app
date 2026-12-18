# The same bundle Cloudflare runs, on standalone workerd. Build the bundle first:
#   npm run build && docker compose up -d --build
#
# Base image pinned by digest; Dependabot proposes updates. Its workerd must be at least
# as new as compatibility_date in wrangler.jsonc and docker/config.capnp.
# The upstream image already runs as the non-root user 65532 and owns /data.
FROM cloudflare/workerd:1.20261209.1@sha256:e6d00f5242e74261ba8a0a245778321d930e6da61a3ac81cb1b3b0d24c10bdce

# Root-owned and read-only to the runtime user.
COPY dist/index.js docker/config.capnp /app/

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/workerd", "serve", "/app/config.capnp"]
