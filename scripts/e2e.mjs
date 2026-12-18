// End-to-end checks against a running instance: `wrangler dev`, the container, or a
// deployed Worker. Uses only Node's standard library.
//
//   node scripts/e2e.mjs --base http://localhost:8080 --phase health [--state <file>]
//
// Phases are added slice by slice (SPEC.md §6). --state carries facts between runs: the
// health phase records instanceId on its first run, and later runs (after a container
// restart, say) assert it is unchanged. The file is written only when a phase passes.
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

// SPEC.md §4: on every response.
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "x-robots-tag": "noindex, nofollow",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function checkSecurityHeaders(response, label) {
  for (const [name, expected] of Object.entries(SECURITY_HEADERS)) {
    const actual = response.headers.get(name);
    check(actual === expected, `${label}: ${name} is ${JSON.stringify(actual)}`);
  }
}

async function health({ request, state }) {
  const response = await request("/health");
  check(response.status === 200, `/health: status ${response.status}, expected 200`);
  checkSecurityHeaders(response, "/health");
  const body = await response.json();
  check(body.ok === true, `/health: ok is ${JSON.stringify(body.ok)}`);
  check(
    Number.isInteger(body.schemaVersion) && body.schemaVersion >= 1,
    `/health: schemaVersion is ${JSON.stringify(body.schemaVersion)}`,
  );
  check(UUID.test(String(body.instanceId)), `/health: instanceId is ${body.instanceId}`);
  console.log(`ok   /health: schemaVersion ${body.schemaVersion}, instanceId ${body.instanceId}`);

  const index = await request("/");
  check(index.status === 200, `/: status ${index.status}, expected 200`);
  checkSecurityHeaders(index, "/");
  check(
    index.headers.get("content-type")?.startsWith("text/html"),
    `/: content-type ${index.headers.get("content-type")}`,
  );
  const etag = index.headers.get("etag");
  check(etag, "/: no ETag");
  await index.arrayBuffer();
  const revalidated = await request("/", { headers: { "If-None-Match": etag } });
  check(revalidated.status === 304, `/ with If-None-Match: status ${revalidated.status}`);
  checkSecurityHeaders(revalidated, "/ (304)");
  console.log("ok   /: static index page, ETag and 304");

  if (state) {
    if (state.instanceId === undefined) {
      state.instanceId = body.instanceId;
      console.log("ok   instanceId recorded in the state file");
    } else {
      check(
        state.instanceId === body.instanceId,
        `instanceId changed: was ${state.instanceId}, now ${body.instanceId}`,
      );
      console.log("ok   instanceId unchanged since the state file was written");
    }
  }
}

const PHASES = { health };

const USAGE = `usage: node scripts/e2e.mjs --base <url> --phase <${Object.keys(PHASES).join("|")}> [--state <file>]`;

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      phase: { type: "string" },
      state: { type: "string" },
    },
  });
  if (!values.base || !values.phase) throw new Error(USAGE);
  if (!Object.hasOwn(PHASES, values.phase)) {
    throw new Error(`unknown phase "${values.phase}"\n${USAGE}`);
  }
  const base = new URL(values.base);
  check(base.protocol === "http:" || base.protocol === "https:", "--base must be http(s)");

  let state;
  if (values.state) {
    try {
      state = JSON.parse(await readFile(values.state, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      state = {};
    }
  }

  const request = (path, init) => fetch(new URL(path, base), { redirect: "manual", ...init });
  await PHASES[values.phase]({ request, state });

  if (values.state) await writeFile(values.state, `${JSON.stringify(state, null, 2)}\n`);
  console.log(`e2e ${values.phase}: passed against ${base.origin}`);
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
});
