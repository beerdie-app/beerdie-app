import type { Context } from "hono";
import type { AppEnv } from "./context";

// A plain form post's fields, or none if the body isn't a form.
export async function formFields(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    return await c.req.parseBody();
  } catch {
    return {};
  }
}
