// Worker entry. Kept thin: the free plan allows 10 ms CPU per Worker invocation, so
// from S1 on everything except static assets is forwarded to the League Durable Object.

export default {
  fetch(request: Request): Response {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true });
    }
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
