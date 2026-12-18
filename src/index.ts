// Worker entry. Kept thin: the free plan allows 10 ms CPU per Worker invocation, so it
// serves embedded static assets and forwards everything else to the League Durable
// Object, which performs every check itself.
import { serveAsset } from "./assets";
import { logErrorLine, withSecurityHeaders } from "./http/middleware";

export { League } from "./league";

export default {
  async fetch(request, env): Promise<Response> {
    const asset = serveAsset(request, env.RUNTIME);
    if (asset) return asset;
    try {
      return await env.LEAGUE.get(env.LEAGUE.idFromName("league")).fetch(request);
    } catch (error) {
      // The object failed (a migration threw, or it was reset). Answer with our headers
      // rather than the runtime's bare 500.
      logErrorLine("*", error);
      return new Response("Internal Server Error", {
        status: 500,
        headers: withSecurityHeaders(new Headers({ "Content-Type": "text/plain; charset=utf-8" })),
      });
    }
  },
} satisfies ExportedHandler<Env>;
