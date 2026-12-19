// Recording a game (SPEC.md §3.5, §3.8): the form at /games/new, posted to /games. A
// plain form with POST-redirect-GET: success goes home, where the game is listed; a
// refusal shows the form again with what was entered and why.
import type { Context, Handler } from "hono";
import type { SessionPlayer } from "../auth/session";
import { type AppEnv, signedIn } from "../http/context";
import { formFields } from "../http/form";
import { listPlayers } from "../players";
import { GameForm, type GameFormValues } from "../views/games";
import { submitGame } from "./service";
import { type FieldError, type GameInput, SLOTS, type Slot, type SlotInput } from "./validate";

const FIELDS = [
  ...SLOTS.flatMap((slot) => [slot, `${slot}Points`, `${slot}Sinks`]),
  "scoreA",
  "scoreB",
];

// A player id as the form's select sends it: a positive integer, written plainly.
const ID = /^[1-9][0-9]{0,14}$/;
// A count as a number input sends it. Anything else is NaN, which the validator refuses
// with the field's own message; so is a number out of range.
const WHOLE = /^[0-9]{1,3}$/;

function whole(value: string | undefined): number {
  return value !== undefined && WHOLE.test(value) ? Number(value) : Number.NaN;
}

// The form's fields as strings, trimmed; anything else (a file, a missing field) is "".
function entered(fields: Record<string, unknown>): GameFormValues {
  return Object.fromEntries(
    FIELDS.map((name) => {
      const value = fields[name];
      return [name, typeof value === "string" ? value.trim() : ""];
    }),
  );
}

function slotInput(values: GameFormValues, slot: Slot): SlotInput {
  const id = values[slot];
  return {
    playerId: id !== undefined && ID.test(id) ? Number(id) : null,
    points: whole(values[`${slot}Points`]),
    sinks: whole(values[`${slot}Sinks`]),
  };
}

function gameInput(values: GameFormValues): GameInput {
  return {
    scoreA: whole(values.scoreA),
    scoreB: whole(values.scoreB),
    slots: {
      a1: slotInput(values, "a1"),
      a2: slotInput(values, "a2"),
      b1: slotInput(values, "b1"),
      b2: slotInput(values, "b2"),
    },
  };
}

// A new form: the signed-in player in the first place, no sinks yet.
function blankForm(player: SessionPlayer): GameFormValues {
  return Object.fromEntries(
    FIELDS.map((name) => {
      if (name === "a1") return [name, String(player.id)];
      return [name, name.endsWith("Sinks") ? "0" : ""];
    }),
  );
}

function renderForm(
  c: Context<AppEnv>,
  status: 200 | 400 | 429,
  values: GameFormValues,
  errors: readonly FieldError[] = [],
) {
  c.status(status);
  return c.render(
    <GameForm players={listPlayers(c.var.league.sql)} values={values} errors={errors} />,
    { title: "Record a game", player: signedIn(c) },
  );
}

export const newGamePage: Handler<AppEnv> = (c) => renderForm(c, 200, blankForm(signedIn(c)));

export const createGame: Handler<AppEnv> = async (c) => {
  const player = signedIn(c);
  const values = entered(await formFields(c));
  const result = submitGame(c.var.league, player, gameInput(values));
  if (result.ok) return c.redirect("/", 303);
  if (result.status === 401) return c.text(result.error, 401);
  if (result.status === 400) return renderForm(c, 400, values, result.errors);
  return renderForm(c, 429, values, [{ field: "form", message: result.error }]);
};
