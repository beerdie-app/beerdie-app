import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type Config, readConfig } from "./config";
import { migrate, type SchemaStatus } from "./db/migrate";
import type { AppEnv, LeagueContext } from "./http/context";
import {
  BODY_LIMIT,
  configError,
  hostPinning,
  logError,
  originCheck,
  requestLog,
  securityHeaders,
} from "./http/middleware";
import { mountRoutes, ROUTES } from "./http/routes";
import { renderer } from "./views/layout";

// The whole league: one SQLite-backed Durable Object. Every read and write runs here,
// serialized, so nothing outside it needs to coordinate.
export class League extends DurableObject<Env> {
  // The clock. Every stored timestamp comes from now(), so tests can replace it.
  now: () => number = () => Date.now();
  // Deployment settings from the env. Tests replace it the same way as the clock.
  config: Config = readConfig(this.env);

  #schema: SchemaStatus | undefined;
  readonly #app: Hono<AppEnv>;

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

  #context(schemaVersion: number): LeagueContext {
    return {
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      config: this.config,
      schemaVersion,
      now: () => this.now(),
    };
  }

  #createApp(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();
    app.use("*", requestLog(this.env.RUNTIME));
    app.use("*", securityHeaders);
    app.use("*", async (c, next) => {
      // Set before any request arrives (blockConcurrencyWhile). A database written by
      // newer code is never read or written.
      if (!this.#schema?.ok) return c.text("schema newer than code", 503);
      c.set("league", this.#context(this.#schema.version));
      await next();
    });
    app.use("*", renderer);
    app.use("*", configError);
    app.use("*", hostPinning);
    app.use("*", originCheck);
    app.use(
      "*",
      bodyLimit({ maxSize: BODY_LIMIT, onError: (c) => c.text("payload too large", 413) }),
    );
    mountRoutes(app, ROUTES);
    app.onError(logError);
    return app;
  }
}
