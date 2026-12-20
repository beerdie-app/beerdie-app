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

// A count as a number input sends it, written plainly. Anything else is NaN, which the
// validators refuse with the field's own message; so is a number out of range.
const WHOLE = /^[0-9]{1,3}$/;

export function wholeNumber(value: string | undefined): number {
  return value !== undefined && WHOLE.test(value) ? Number(value) : Number.NaN;
}

// A row id as a path, a query or a form's select sends it: a positive integer, written
// plainly. Anything else is null.
const ID = /^[1-9][0-9]{0,14}$/;

export function parseId(value: unknown): number | null {
  return typeof value === "string" && ID.test(value) ? Number(value) : null;
}
