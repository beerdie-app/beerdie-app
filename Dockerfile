# The same bundle Cloudflare runs, on standalone workerd. Build the bundle first:
#   npm run build && docker compose up -d --build
#
# Base image pinned by digest; Dependabot proposes updates. Its workerd must be at least
# as new as compatibility_date in wrangler.jsonc and docker/config.capnp.
# The upstream image already runs as the non-root user 65532 and owns /data.
FROM cloudflare/workerd:1.20261208.1@sha256:165ba7288832c0eacd8786e5b2fc6e988236914e20a37d6de46771c9e625ce84

# Root-owned and read-only to the runtime user.
COPY dist/index.js docker/config.capnp /app/

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/workerd", "serve", "/app/config.capnp"]
