import type { GameSummary } from "../games/service";
import { type FieldError, MAX_SCORE, MAX_SINKS, type Rules, type Slot } from "../games/validate";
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

// The record-a-game form (SPEC.md §3.5). Each player gets a row with their points and
// sinks; each team its score, which their points must add up to. Errors about the game
// as a whole (the score, who is playing, the sinks, the open-game cap) go at the top.
export function GameForm({
  players,
  rules,
  values,
  errors,
}: {
  players: readonly ListedPlayer[];
  rules: Rules;
  values: GameFormValues;
  errors: readonly FieldError[];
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
      <h1>Record a game</h1>
      <p>Everyone in the game confirms it before it counts.</p>
      <p>{rulesSentence(rules)}</p>
      {alerts.map((message) => (
        <p role="alert">{message}</p>
      ))}
      <form method="post" action="/games">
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
          <button type="submit">Record game</button>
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

// One line per game: "Ada & Bo 7–5 Cy & Di · submitted by Ada · <time> UTC", and with
// `showUnconfirmed`, who it still waits for.
function gameLine(game: GameSummary, showUnconfirmed: boolean): string {
  const line = `${game.teamA.join(" & ")} ${game.scoreA}–${game.scoreB} ${game.teamB.join(" & ")} · submitted by ${game.submittedBy} · ${formatTime(game.playedAt)}`;
  return showUnconfirmed && game.unconfirmed.length > 0
    ? `${line} · waiting for ${listNames(game.unconfirmed)}`
    : line;
}

export function GameList({
  games,
  empty,
  showUnconfirmed = false,
}: {
  games: readonly GameSummary[];
  empty: string;
  showUnconfirmed?: boolean;
}) {
  if (games.length === 0) return <p>{empty}</p>;
  return (
    <ul>
      {games.map((game) => (
        <li>{gameLine(game, showUnconfirmed)}</li>
      ))}
    </ul>
  );
}
