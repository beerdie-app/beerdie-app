import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { migrate, type SchemaStatus } from "./db/migrate";
import { logError, requestLog, securityHeaders } from "./http/middleware";

// The whole league: one SQLite-backed Durable Object. Every read and write runs here,
// serialized, so nothing outside it needs to coordinate.
export class League extends DurableObject<Env> {
  // The clock. Every stored timestamp comes from now(), so tests can replace it.
  now: () => number = () => Date.now();

  #schema: SchemaStatus | undefined;
  readonly #app: Hono;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#schema = migrate(ctx.storage);
      if (this.#schema.ok) this.#initInstance();
    });
    this.#app = this.#createApp();
  }

  override fetch(request: Request): Response | Promise<Response> {
    return this.#app.fetch(request);
  }

  // Idempotent: the first start of a fresh database gives the instance its identity.
  #initInstance(): void {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO meta (key, value) VALUES ('instance_id', ?), ('created_at', ?)",
      crypto.randomUUID(),
      this.now(),
    );
  }

  #createApp(): Hono {
    const app = new Hono();
    app.use("*", requestLog(this.env.RUNTIME));
    app.use("*", securityHeaders);
    app.use("*", async (c, next) => {
      // Set before any request arrives (blockConcurrencyWhile). A database written by
      // newer code is never read or written.
      if (!this.#schema?.ok) return c.text("schema newer than code", 503);
      await next();
    });

    app.get("/health", (c) => {
      const instanceId = this.ctx.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'instance_id'")
        .one().value;
      return c.json({ ok: true, schemaVersion: this.#schema?.version, instanceId });
    });

    app.onError(logError);
    return app;
  }
}
