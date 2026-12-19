import type { OpenInvite } from "../auth/invites";

// In UTC: the server doesn't know the reader's time zone, and there's no i18n.
function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function AdminPage({
  invites,
  error,
  displayName,
}: {
  invites: OpenInvite[];
  error?: string;
  // What the admin typed, kept when the form is refused.
  displayName?: string;
}) {
  return (
    <>
      <h1>Admin</h1>
      {error && <p role="alert">{error}</p>}
      <h2>Invite a player</h2>
      <p>
        An invite link works once, for 7 days. Send it to the player privately: whoever opens it
        first joins under the name you give here.
      </p>
      <form method="post" action="/admin/invites">
        <p>
          <label>
            Display name{" "}
            <input name="displayName" required autocomplete="off" value={displayName} />
          </label>
        </p>
        <p>
          <button type="submit">Create invite link</button>
        </p>
      </form>
      <h2>Open invites</h2>
      {invites.length === 0 ? (
        <p>No open invites.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Expires</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => (
              <tr>
                <td>{invite.displayName}</td>
                <td>{formatTime(invite.expiresAt)}</td>
                <td>
                  <form method="post" action={`/admin/invites/${invite.id}/revoke`}>
                    <button type="submit">Revoke</button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        <a href="/players">All players</a>
      </p>
    </>
  );
}

export function InviteCreatedPage({
  link,
  displayName,
  expiresAt,
}: {
  link: string;
  displayName: string;
  expiresAt: number;
}) {
  return (
    <>
      <h1>Invite link for {displayName}</h1>
      <p>
        Send this link to {displayName} privately. It works once, until {formatTime(expiresAt)}.
        It's shown only now: if it gets lost, revoke the invite and create another.
      </p>
      <p>
        <label>
          Invite link <input readonly value={link} size={64} />
        </label>
      </p>
      <p>
        <a href="/admin">Back to admin</a>
      </p>
    </>
  );
}
