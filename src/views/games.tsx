import { type GameDetail, type GameSummary, isOpen } from "../games/service";
import {
  describeRules,
  type FieldError,
  MAX_SCORE,
  MAX_SINKS,
  type Rules,
  type Slot,
} from "../games/validate";
import type { ListedPlayer } from "../players";
import { formatTime } from "./time";

// The form's fields as entered, by name (a1, a1Points, a1Sinks … scoreA, scoreB).
export type GameFormValues = Readonly<Record<string, string>>;

const TEAMS = [
  { team: "A", slots: ["a1", "a2"], score: "scoreA" },
  { team: "B", slots: ["b1", "b2"], score: "scoreB" },
] as const satisfies readonly { team: string; slots: readonly Slot[]; score: string }[];

// The fields an error can sit beside; any other error is about the whole game.
const FORM_FIELD = /^(?:[ab][12](?:Points|Sinks)?|score[AB])$/;

// The error beside a field, which the field points to with aria-describedby.
export function FieldMessage({ field, message }: { field: string; message: string | undefined }) {
  if (message === undefined) return null;
  return (
    <>
      {" "}
      <strong id={`${field}-error`}>{message}</strong>
    </>
  );
}

function NumberField({
  name,
  label,
  max,
  values,
  errors,
}: {
  name: string;
  label: string;
  max: number;
  values: GameFormValues;
  errors: ReadonlyMap<string, string>;
}) {
  const message = errors.get(name);
  return (
    <>
      <label for={name}>{label}</label>{" "}
      <input
        name={name}
        id={name}
        type="number"
        inputmode="numeric"
        min="0"
        max={String(max)}
        step="1"
        required
        value={values[name] ?? ""}
        aria-invalid={message === undefined ? undefined : "true"}
        aria-describedby={message === undefined ? undefined : `${name}-error`}
      />
      <FieldMessage field={name} message={message} />
    </>
  );
}

// The rules a game is recorded under, as the form explains them.
function rulesSentence(rules: Rules): string {
  const play = `First to ${rules.target}, win by ${rules.winBy}.`;
  switch (rules.sinkRule) {
    case "tally":
      return `${play} Sinks are a tally only: they don't change the score.`;
    case "points": {
      const worth = rules.sinkPoints === 1 ? "1 point" : `${rules.sinkPoints} points`;
      return `${play} A sink is worth ${worth}: count them in the player's points.`;
    }
    case "ends_game":
      return `${play} A sink ends the game: the team that makes it wins, whatever the score. Enter the score as it stood when the sink was made.`;
  }
}

// The record-a-game form (SPEC.md §3.5), and the submitter's edit of a game, which posts
// the revision it started from. Each player gets a row with their points and sinks; each
// team its score, which their points must add up to. Errors about the game as a whole
// (the score, who is playing, the sinks, the open-game cap) go at the top.
export function GameForm({
  players,
  rules,
  values,
  errors,
  edit,
}: {
  players: readonly ListedPlayer[];
  rules: Rules;
  values: GameFormValues;
  errors: readonly FieldError[];
  // The game being edited, and the revision the form shows, as the page posts it back.
  edit?: { gameId: number; revision: string };
}) {
  const byField = new Map<string, string>();
  const alerts: string[] = [];
  for (const { field, message } of errors) {
    if (FORM_FIELD.test(field)) {
      if (!byField.has(field)) byField.set(field, message);
    } else {
      alerts.push(message);
    }
  }
  return (
    <>
      <h1>{edit ? "Edit the game" : "Record a game"}</h1>
      <p>
        {edit
          ? "Saving it clears every confirmation: the other three confirm it again."
          : "Everyone in the game confirms it before it counts."}
      </p>
      <p>{rulesSentence(rules)}</p>
      {alerts.map((message) => (
        <p role="alert">{message}</p>
      ))}
      <form method="post" action={edit ? `/games/${edit.gameId}/edit` : "/games"}>
        {edit && <input type="hidden" name="revision" value={edit.revision} />}
        {TEAMS.map(({ team, slots, score }) => (
          <>
            {slots.map((slot, index) => {
              const message = byField.get(slot);
              return (
                <fieldset>
                  <legend>{`Team ${team}, player ${index + 1}`}</legend>
                  <p>
                    <label for={slot}>Player</label>{" "}
                    <select
                      name={slot}
                      id={slot}
                      required
                      aria-invalid={message === undefined ? undefined : "true"}
                      aria-describedby={message === undefined ? undefined : `${slot}-error`}
                    >
                      <option value="" selected={(values[slot] ?? "") === ""}>
                        Choose a player
                      </option>
                      {players.map(({ id, displayName }) => (
                        <option value={String(id)} selected={values[slot] === String(id)}>
                          {displayName}
                        </option>
                      ))}
                    </select>
                    <FieldMessage field={slot} message={message} />
                  </p>
                  <p>
                    <NumberField
                      name={`${slot}Points`}
                      label="Points"
                      max={MAX_SCORE}
                      values={values}
                      errors={byField}
                    />
                  </p>
                  <p>
                    <NumberField
                      name={`${slot}Sinks`}
                      label="Sinks"
                      max={MAX_SINKS}
                      values={values}
                      errors={byField}
                    />
                  </p>
                </fieldset>
              );
            })}
            <p>
              <NumberField
                name={score}
                label={`Team ${team} score`}
                max={MAX_SCORE}
                values={values}
                errors={byField}
              />
            </p>
          </>
        ))}
        <p>
          <button type="submit">{edit ? "Save changes" : "Record game"}</button>
        </p>
      </form>
    </>
  );
}

// "Bo", "Bo and Cy", "Bo, Cy and Di".
function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// "Ada & Bo 7–5 Cy & Di".
function scoreLine(game: {
  teamA: readonly string[];
  teamB: readonly string[];
  scoreA: number;
  scoreB: number;
}): string {
  return `${game.teamA.join(" & ")} ${game.scoreA}–${game.scoreB} ${game.teamB.join(" & ")}`;
}

// One line per game: "Ada & Bo 7–5 Cy & Di · submitted by Ada · <time> UTC". With
// `showProgress`, who disputed it or who it still waits for; with `showStatus`, its status
// ("· pending", "· voided"), for a list that mixes them.
function gameLine(game: GameSummary, showProgress: boolean, showStatus: boolean): string {
  const line = `${scoreLine(game)} · submitted by ${game.submittedBy} · ${formatTime(game.playedAt)}`;
  if (showStatus) return `${line} · ${game.status}`;
  if (!showProgress) return line;
  if (game.status === "disputed" && game.disputedBy !== null) {
    return `${line} · disputed by ${game.disputedBy}`;
  }
  return game.unconfirmed.length > 0
    ? `${line} · waiting for ${listNames(game.unconfirmed)}`
    : line;
}

// Each line links to the game's page, where it is confirmed, rejected or edited.
export function GameList({
  games,
  empty,
  showProgress = false,
  showStatus = false,
}: {
  games: readonly GameSummary[];
  empty: string;
  showProgress?: boolean;
  showStatus?: boolean;
}) {
  if (games.length === 0) return <p>{empty}</p>;
  return (
    <ul>
      {games.map((game) => (
        <li>
          <a href={`/games/${game.id}`}>{gameLine(game, showProgress, showStatus)}</a>
        </li>
      ))}
    </ul>
  );
}

// The game page's heading and title: "Ada & Bo 7–5 Cy & Di".
export function gameTitle(game: GameDetail): string {
  const team = (team: "A" | "B") =>
    game.players.filter((player) => player.team === team).map(({ name }) => name);
  return scoreLine({
    teamA: team("A"),
    teamB: team("B"),
    scoreA: game.scoreA,
    scoreB: game.scoreB,
  });
}

// Where the game stands. A dispute's or a void's reason is isolated with <bdi>, which gives
// right-to-left text its own direction; parseReason refuses bidi controls, which could
// break out of the isolate.
function GameStatusLine({ game }: { game: GameDetail }) {
  switch (game.status) {
    case "pending":
      return (
        <>{`Waiting for ${listNames(game.players.filter((p) => !p.confirmed).map((p) => p.name))}`}</>
      );
    case "disputed":
      return (
        <>
          {`Disputed by ${game.dispute?.by ?? "a player"}`}
          {game.dispute?.reason != null && (
            <>
              {": "}
              <bdi>{game.dispute.reason}</bdi>
            </>
          )}
        </>
      );
    case "confirmed":
      return <>{`Confirmed ${formatTime(game.confirmedAt ?? game.playedAt)}`}</>;
    case "expired":
      return <>{`Expired ${formatTime(game.expiresAt)}`}</>;
    case "withdrawn":
      return <>{`Withdrawn by ${game.submitter.name}`}</>;
    case "voided":
      return game.voided ? (
        <>
          {`Voided ${formatTime(game.voided.at)} by ${game.voided.by}: `}
          <bdi>{game.voided.reason}</bdi>
        </>
      ) : (
        <>Voided</>
      );
  }
}

// A game's page (SPEC.md §3.8 "/games/:id"): the score, who played and who has confirmed
// this revision, and what the reader may do. Only a player who hasn't confirmed this
// revision can confirm it, any player but the submitter can reject it while it is pending,
// only the submitter can edit or withdraw it while it is open, and only an admin can void
// it once it is confirmed. The service checks each of these again; the page only leaves out
// what would be refused.
export function GamePage({
  game,
  viewer,
  alert,
  reason = "",
  reasonError,
  voidReason = "",
  voidReasonError,
}: {
  game: GameDetail;
  viewer: { id: number; isAdmin: boolean };
  alert?: string;
  // The reason as entered, and why it was refused, after a refused reject.
  reason?: string;
  reasonError?: string;
  // The same, after a refused void.
  voidReason?: string;
  voidReasonError?: string;
}) {
  const me = game.players.find(({ id }) => id === viewer.id);
  const isSubmitter = game.submitter.id === viewer.id;
  const pending = game.status === "pending";
  const canConfirm = pending && me !== undefined && !me.confirmed;
  const canReject = pending && me !== undefined && !isSubmitter;
  const canChange = isOpen(game.status) && isSubmitter;
  const canVoid = game.status === "confirmed" && viewer.isAdmin;
  const revision = String(game.revision);
  const winners = game.players.filter(({ team }) => team === game.winner).map(({ name }) => name);
  return (
    <>
      <h1>{gameTitle(game)}</h1>
      {alert !== undefined && <p role="alert">{alert}</p>}
      <p id="status">
        <GameStatusLine game={game} />
      </p>
      <table>
        <thead>
          <tr>
            <th scope="col">Team</th>
            <th scope="col">Player</th>
            <th scope="col">Points</th>
            <th scope="col">Sinks</th>
            <th scope="col">Confirmed</th>
          </tr>
        </thead>
        <tbody>
          {game.players.map((player) => (
            <tr>
              <td>{player.team}</td>
              <th scope="row">{player.name}</th>
              <td>{player.points}</td>
              <td>{player.sinks}</td>
              <td>{player.confirmed ? "yes" : "no"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>{`Won by ${winners.join(" & ")}.`}</p>
      <p>
        {`Recorded by ${game.submitter.name} · ${formatTime(game.playedAt)}`}
        {game.revision > 1 && " · edited"}
      </p>
      {game.rules && <p>{`Rules: ${describeRules(game.rules)}.`}</p>}
      {pending && (
        <p>{`It expires ${formatTime(game.expiresAt)} unless everyone has confirmed it by then.`}</p>
      )}
      {game.status === "disputed" && (
        <p>{`It expires ${formatTime(game.expiresAt)} unless ${game.submitter.name} edits it by then.`}</p>
      )}
      {canConfirm && (
        <form method="post" action={`/games/${game.id}/confirm`}>
          <input type="hidden" name="revision" value={revision} />
          <button type="submit">Confirm</button>
        </form>
      )}
      {canReject && (
        // No maxlength, as on the void form below: browsers count UTF-16 units, so it
        // would refuse 200 emoji the server accepts.
        <form method="post" action={`/games/${game.id}/reject`}>
          <input type="hidden" name="revision" value={revision} />
          <p>
            <label for="reason">Reason (optional)</label>{" "}
            <input
              name="reason"
              id="reason"
              type="text"
              value={reason}
              aria-invalid={reasonError === undefined ? undefined : "true"}
              aria-describedby={reasonError === undefined ? undefined : "reason-error"}
            />
            <FieldMessage field="reason" message={reasonError} />
          </p>
          <button type="submit">Reject</button>
        </form>
      )}
      {canChange && (
        <>
          <p>
            <a href={`/games/${game.id}/edit`}>Edit</a>
          </p>
          <form method="post" action={`/games/${game.id}/withdraw`}>
            <button type="submit">Withdraw</button>
          </form>
        </>
      )}
      {canVoid && (
        // No maxlength: browsers count UTF-16 units, so it would refuse 200 emoji the
        // server accepts (S11's season name box does the same).
        <form method="post" action={`/games/${game.id}/void`}>
          <p>
            Voiding takes this game out of every standing and stat. It can't be undone: to correct a
            result, void it and record it again.
          </p>
          <p>
            <label for="void-reason">Reason for voiding</label>{" "}
            <input
              name="reason"
              id="void-reason"
              type="text"
              required
              value={voidReason}
              aria-invalid={voidReasonError === undefined ? undefined : "true"}
              aria-describedby={voidReasonError === undefined ? undefined : "void-reason-error"}
            />
            <FieldMessage field="void-reason" message={voidReasonError} />
          </p>
          <button type="submit">Void game</button>
        </form>
      )}
    </>
  );
}
