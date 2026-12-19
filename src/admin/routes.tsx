// The admin page (SPEC.md §3.8): players and invites for now. Rules, seasons, the audit
// log and export arrive with their slices. Every action is a plain form post.
import type { Context, Handler } from "hono";
import { type AdminResult, createInvite, listOpenInvites, revokeInvite } from "../auth/invites";
import { type AppEnv, signedIn } from "../http/context";
import { AdminPage, InviteCreatedPage } from "../views/admin";

type Refusal = Extract<AdminResult, { ok: false }>;

// A refusal from the service's own admin check reads like the route guard's.
function adminsOnly(c: Context<AppEnv>, refusal: Refusal) {
  return c.text(refusal.error, 403);
}

function renderAdmin(
  c: Context<AppEnv>,
  status: 200 | Refusal["status"],
  refusal?: {
    error: string;
    displayName?: string;
  },
) {
  const player = signedIn(c);
  const listed = listOpenInvites(c.var.league, player.id);
  if (!listed.ok) return adminsOnly(c, listed);
  c.status(status);
  return c.render(
    <AdminPage
      invites={listed.invites}
      error={refusal?.error}
      displayName={refusal?.displayName}
    />,
    { title: "Admin", player },
  );
}

// The page again, with the error.
function refused(c: Context<AppEnv>, refusal: Refusal, displayName?: string) {
  if (refusal.status === 403) return adminsOnly(c, refusal);
  return renderAdmin(c, refusal.status, { error: refusal.error, displayName });
}

// The form's fields, or none if the body isn't a form.
async function formFields(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    return await c.req.parseBody();
  } catch {
    return {};
  }
}

export const adminPage: Handler<AppEnv> = (c) => renderAdmin(c, 200);

export const adminCreateInvite: Handler<AppEnv> = async (c) => {
  const { displayName } = await formFields(c);
  const result = await createInvite(c.var.league, signedIn(c).id, displayName);
  if (!result.ok) {
    return refused(c, result, typeof displayName === "string" ? displayName : undefined);
  }
  // The only time the link is shown, so the page answers the post itself instead of
  // redirecting, and nothing may keep a copy: the token in it is a credential.
  c.header("Cache-Control", "private, no-store");
  return c.render(
    <InviteCreatedPage
      link={`${c.var.origin}/invite#${result.token}`}
      displayName={result.displayName}
      expiresAt={result.expiresAt}
    />,
    { title: "Invite link", player: signedIn(c) },
  );
};

const INVITE_ID = /^[1-9][0-9]{0,14}$/;

export const adminRevokeInvite: Handler<AppEnv> = (c) => {
  const id = c.req.param("id") ?? "";
  const result = INVITE_ID.test(id)
    ? revokeInvite(c.var.league, signedIn(c).id, Number(id))
    : ({ ok: false, status: 404, error: "There is no such invite." } as const);
  if (!result.ok) return refused(c, result);
  return c.redirect("/admin", 303);
};
