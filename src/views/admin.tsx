import type { AuditEntry } from "../admin/audit";
import type { OpenInvite } from "../auth/invites";
import { EXPORTS_PER_DAY } from "../export/export";
import {
  describeRules,
  type FieldError,
  MAX_SINK_POINTS,
  MAX_TARGET,
  type Rules,
} from "../games/validate";
import type { ListedPlayer, RemovedPlayer } from "../players";
import type { Season } from "../seasons";
import { FieldMessage } from "./games";
import { formatTime } from "./time";

function inviteLabel(invite: OpenInvite): string {
  return invite.kind === "reenroll" ? `${invite.displayName} (re-enroll)` : invite.displayName;
}

// The rules form's fields as entered, by name.
const RULES_FIELDS = ["target", "winBy", "sinkRule", "sinkPoints"] as const;
export type RulesFormValues = Readonly<Record<(typeof RULES_FIELDS)[number], string>>;

// The rules form as it was posted, when it is refused: what was entered, and why.
export interface RulesForm {
  values: RulesFormValues;
  errors: readonly FieldError[];
}

// The form filled in with the rules in effect.
function rulesValues(rules: Rules): RulesFormValues {
  return {
    target: String(rules.target),
    winBy: String(rules.winBy),
    sinkRule: rules.sinkRule,
    sinkPoints: rules.sinkRule === "points" ? String(rules.sinkPoints) : "",
  };
}

const SINK_OPTIONS = [
  { value: "tally", label: "are a tally only" },
  { value: "points", label: "are worth points" },
  { value: "ends_game", label: "end the game" },
] as const;

// The league rules (SPEC.md §3.6): what they are now, and the form that changes them. A
// field's error sits beside it; an error about the whole form goes above it.
function RulesSection({ rules, form }: { rules: Rules; form: RulesForm | undefined }) {
  const values = form?.values ?? rulesValues(rules);
  const byField = new Map<string, string>();
  const alerts: string[] = [];
  for (const { field, message } of form?.errors ?? []) {
    if (!(RULES_FIELDS as readonly string[]).includes(field)) alerts.push(message);
    else if (!byField.has(field)) byField.set(field, message);
  }
  const invalid = (field: string) => (byField.has(field) ? "true" : undefined);
  const describedBy = (field: string) => (byField.has(field) ? `${field}-error` : undefined);
  return (
    <>
      <h2>League rules</h2>
      <p>Current rules: {describeRules(rules)}.</p>
      <p>
        A change applies to games recorded or edited from then on. Games recorded before it keep the
        rules they were recorded under.
      </p>
      {alerts.map((message) => (
        <p role="alert">{message}</p>
      ))}
      <form method="post" action="/admin/rules">
        <p>
          <label for="target">Target score</label>{" "}
          <input
            name="target"
            id="target"
            type="number"
            inputmode="numeric"
            min="1"
            max={String(MAX_TARGET)}
            step="1"
            required
            value={values.target}
            aria-invalid={invalid("target")}
            aria-describedby={describedBy("target")}
          />
          <FieldMessage field="target" message={byField.get("target")} />
        </p>
        <p>
          <label for="winBy">Win by</label>{" "}
          <select
            name="winBy"
            id="winBy"
            aria-invalid={invalid("winBy")}
            aria-describedby={describedBy("winBy")}
          >
            {["1", "2"].map((winBy) => (
              <option value={winBy} selected={values.winBy === winBy}>
                {winBy}
              </option>
            ))}
          </select>
          <FieldMessage field="winBy" message={byField.get("winBy")} />
        </p>
        <p>
          <label for="sinkRule">Sinks</label>{" "}
          <select
            name="sinkRule"
            id="sinkRule"
            aria-invalid={invalid("sinkRule")}
            aria-describedby={describedBy("sinkRule")}
          >
            {SINK_OPTIONS.map(({ value, label }) => (
              <option value={value} selected={values.sinkRule === value}>
                {label}
              </option>
            ))}
          </select>
          <FieldMessage field="sinkRule" message={byField.get("sinkRule")} />
        </p>
        <p>
          <label for="sinkPoints">Points per sink</label>{" "}
          <input
            name="sinkPoints"
            id="sinkPoints"
            type="number"
            inputmode="numeric"
            min="1"
            max={String(MAX_SINK_POINTS)}
            step="1"
            value={values.sinkPoints}
            aria-invalid={invalid("sinkPoints")}
            aria-describedby={describedBy("sinkPoints")}
          />{" "}
          (only when sinks are worth points)
          <FieldMessage field="sinkPoints" message={byField.get("sinkPoints")} />
        </p>
        <p>
          <button type="submit">Save rules</button>
        </p>
      </form>
    </>
  );
}

// The season form as it was posted, when it is refused: what was typed, and why.
export interface SeasonForm {
  name: string;
  error: string;
}

// The seasons (SPEC.md §3.7 "Seasons"): the current one, every one before it, and the form
// that starts the next.
function SeasonsSection({
  seasons,
  form,
}: {
  seasons: readonly Season[];
  form: SeasonForm | undefined;
}) {
  const current = seasons[0];
  return (
    <>
      <h2>Seasons</h2>
      {current && (
        <p>
          Current season: {current.name}, since {formatTime(current.startedAt)}.
        </p>
      )}
      <table id="seasons">
        <thead>
          <tr>
            <th scope="col">Season</th>
            <th scope="col">Started</th>
          </tr>
        </thead>
        <tbody>
          {seasons.map((season) => (
            <tr>
              <th scope="row">{season.name}</th>
              <td>{formatTime(season.startedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        A new season begins now: games recorded from then on count in it, and its standings start
        everyone at 1000. Games recorded before it, confirmed or not, stay in the season they were
        recorded in, and All time keeps every season's games. A season can't be undone, and only one
        can start in a day (UTC).
      </p>
      {form && <p role="alert">{form.error}</p>}
      <form method="post" action="/admin/seasons">
        <p>
          <label for="season-name">Season name</label>{" "}
          <input name="name" id="season-name" required autocomplete="off" value={form?.name} />
        </p>
        <p>
          <button type="submit">Start season</button>
        </p>
      </form>
    </>
  );
}

export function AdminPage({
  players,
  removed,
  invites,
  rules,
  rulesForm,
  seasons,
  seasonForm,
  error,
  displayName,
}: {
  players: ListedPlayer[];
  removed: RemovedPlayer[];
  invites: OpenInvite[];
  // The rules in effect.
  rules: Rules;
  // The rules form as posted, when it was refused.
  rulesForm?: RulesForm;
  // Every season, newest first.
  seasons: readonly Season[];
  // The season form as posted, when it was refused.
  seasonForm?: SeasonForm;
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
      <RulesSection rules={rules} form={rulesForm} />
      <SeasonsSection seasons={seasons} form={seasonForm} />
      <p>
        <a href="/admin/audit">Audit log</a>
      </p>
      <h2>Export</h2>
      <p>
        Download the league as a file, to keep a copy or to move it to a new instance. It holds
        every player's name and every game, but no passkeys or links. It's personal data: keep it
        private. The league can be exported {EXPORTS_PER_DAY} times a day.
      </p>
      <p>
        <a href="/admin/export">Download the export</a>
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
            player {id} from now on, everywhere, and remove the reasons they gave for disputing or
            voiding games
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
        {id} everywhere: in history, standings and the audit log. The reasons they gave for
        disputing or voiding games are removed. This can't be undone.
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
