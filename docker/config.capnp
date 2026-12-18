# workerd config for the Docker image. Runs the same bundle Cloudflare runs
# (dist/index.js from `npm run build`), with the League's SQLite database on the /data
# volume. Keep the compatibility date equal to wrangler.jsonc's (test/config.test.ts).
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .beerdie),
    (name = "data", disk = (path = "/data", writable = true)),
  ],
  sockets = [
    (name = "http", address = "*:8080", http = (), service = "main"),
  ],
);

const beerdie :Workerd.Worker = (
  compatibilityDate = "2026-12-01",
  modules = [
    (name = "index.js", esModule = embed "index.js"),
  ],
  durableObjectNamespaces = [
    # Object ids derive from uniqueKey. Changing it orphans every league's data.
    (className = "League", uniqueKey = "beerdie-app-league", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "data"),
  bindings = [
    (name = "LEAGUE", durableObjectNamespace = "League"),
    # An unset variable gives null, but docker-compose.yml passes "" for one, so code
    # must treat null and "" alike as not configured.
    (name = "SETUP_TOKEN", fromEnvironment = "SETUP_TOKEN"),
    (name = "PUBLIC_ORIGIN", fromEnvironment = "PUBLIC_ORIGIN"),
    (name = "RUNTIME", text = "docker"),
  ],
);
