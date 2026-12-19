import type { AuditEntry } from "../admin/audit";
import type { OpenInvite } from "../auth/invites";
import type { ListedPlayer, RemovedPlayer } from "../players";

// In UTC: the server doesn't know the reader's time zone, and there's no i18n.
function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function inviteLabel(invite: OpenInvite): string {
  return invite.kind === "reenroll" ? `${invite.displayName} (re-enroll)` : invite.displayName;
}

export function AdminPage({
  players,
  removed,
  invites,
  error,
  displayName,
}: {
  players: ListedPlayer[];
  removed: RemovedPlayer[];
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
                <td>{inviteLabel(invite)}</td>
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
      <h2>Players</h2>
      <p>
        A re-enroll link lets a player who lost their device create a new passkey; their old
        passkeys and sessions stop working once they use it.
      </p>
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Role</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {players.map((player) => (
            <tr>
              <th scope="row">{player.displayName}</th>
              <td>{player.isAdmin ? "Admin" : "Player"}</td>
              <td>
                <form
                  method="post"
                  action={`/admin/players/${player.id}/${player.isAdmin ? "demote" : "promote"}`}
                >
                  <button type="submit">{player.isAdmin ? "Demote" : "Promote"}</button>
                </form>
                <form method="post" action={`/admin/players/${player.id}/reenroll`}>
                  <button type="submit">Re-enroll link</button>
                </form>
                <a href={`/admin/players/${player.id}/remove`}>Remove…</a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {removed.length > 0 && (
        <>
          <h2>Removed players</h2>
          <p>
            Removed players keep their names in history and the audit log until they are anonymized.
          </p>
          <table>
            <tbody>
              {removed.map((player) => (
                <tr>
                  <th scope="row">{player.displayName}</th>
                  <td>
                    <a href={`/admin/players/${player.id}/anonymize`}>Anonymize…</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <p>
        <a href="/admin/audit">Audit log</a>
      </p>
    </>
  );
}

export function InviteCreatedPage({
  kind,
  link,
  displayName,
  expiresAt,
}: {
  kind: "new" | "reenroll";
  link: string;
  displayName: string;
  expiresAt: number;
}) {
  const what = kind === "reenroll" ? "Re-enroll link" : "Invite link";
  return (
    <>
      <h1>
        {what} for {displayName}
      </h1>
      <p>
        Send this link to {displayName} privately. It works once, until {formatTime(expiresAt)}.
        It's shown only now: if it gets lost, revoke it and create another.
      </p>
      {kind === "reenroll" && (
        <p>
          Opening it creates a passkey on {displayName}'s new device. Their old passkeys and
          sessions stop working then.
        </p>
      )}
      <p>
        <label>
          {what} <input readonly value={link} size={64} />
        </label>
      </p>
      <p>
        <a href="/admin">Back to admin</a>
      </p>
    </>
  );
}

// Removal can't be undone, so it is confirmed on a page of its own.
export function RemovePlayerPage({ id, displayName }: { id: number; displayName: string }) {
  return (
    <>
      <h1>Remove {displayName}?</h1>
      <p>
        {displayName} will no longer be able to sign in, and their sessions end now. Their games
        stay in everyone's history and standings. This can't be undone.
      </p>
      <form method="post" action={`/admin/players/${id}/remove`}>
        <p>
          <label>
            <input type="checkbox" name="anonymize" value="1" /> Also anonymize: show them as Former
            player {id} from now on, everywhere
          </label>
        </p>
        <p>
          <button type="submit">Remove {displayName}</button>
        </p>
      </form>
      <p>
        <a href="/admin">Back to admin</a>
      </p>
    </>
  );
}

// Anonymizing can't be undone either, so it too is confirmed on a page of its own.
export function AnonymizePlayerPage({ id, displayName }: { id: number; displayName: string }) {
  return (
    <>
      <h1>Anonymize {displayName}?</h1>
      <p>
        {displayName} was removed but still shows by name. From now on they show as Former player{" "}
        {id} everywhere: in history, standings and the audit log. This can't be undone.
      </p>
      <form method="post" action={`/admin/players/${id}/anonymize`}>
        <p>
          <button type="submit">Anonymize {displayName}</button>
        </p>
      </form>
      <p>
        <a href="/admin">Back to admin</a>
      </p>
    </>
  );
}

export function AuditPage({ entries, older }: { entries: AuditEntry[]; older: number | null }) {
  return (
    <>
      <h1>Audit log</h1>
      {entries.length === 0 ? (
        <p>Nothing has been recorded yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Who</th>
              <th>What</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr>
                <td>{formatTime(entry.at)}</td>
                <td>{entry.who ?? <em>setup token</em>}</td>
                <td>{entry.what}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {older !== null && (
        <p>
          <a href={`/admin/audit?before=${older}`}>Older entries</a>
        </p>
      )}
      <p>
        <a href="/admin">Back to admin</a>
      </p>
    </>
  );
}
