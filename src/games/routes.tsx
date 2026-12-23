// Recording a game and its lifecycle (SPEC.md §3.5, §3.8): the form at /games/new, posted
// to /games, and each game's page, /games/:id, whose forms confirm, reject, edit and
// withdraw it, and an admin's form voids a confirmed one. Plain forms with
// POST-redirect-GET: success goes to the game's page (home for a new game); a refusal
// shows the page or the form again with why.
import type { Context, Handler } from "hono";
import { voidGame } from "../admin/games";
import type { SessionPlayer } from "../auth/session";
import { type AppEnv, signedIn } from "../http/context";
import { formFields, parseId, wholeNumber } from "../http/form";
import { listPlayers } from "../players";
import { GameForm, type GameFormValues, GamePage, gameTitle } from "../views/games";
import {
  closedReason,
  confirmGame,
  currentRules,
  editGame,
  type GameActionResult,
  type GameDetail,
  gameDetail,
  NO_GAME,
  rejectGame,
  SUBMITTER_ONLY,
  submitGame,
  withdrawGame,
} from "./service";
import { type FieldError, type GameInput, SLOTS, type Slot, type SlotInput } from "./validate";

const FIELDS = [
  ...SLOTS.flatMap((slot) => [slot, `${slot}Points`, `${slot}Sinks`]),
  "scoreA",
  "scoreB",
];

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
  return {
    playerId: parseId(values[slot]),
    points: wholeNumber(values[`${slot}Points`]),
    sinks: wholeNumber(values[`${slot}Sinks`]),
  };
}

function gameInput(values: GameFormValues): GameInput {
  return {
    scoreA: wholeNumber(values.scoreA),
    scoreB: wholeNumber(values.scoreB),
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

// The edit form's starting point: the game as it stands, team A's players in the first
// two places and team B's in the last two, as its page lists them.
function recordedForm(game: GameDetail): GameFormValues {
  const values: Record<string, string> = {
    scoreA: String(game.scoreA),
    scoreB: String(game.scoreB),
  };
  for (const [team, slots] of [
    ["A", ["a1", "a2"]],
    ["B", ["b1", "b2"]],
  ] as const) {
    const players = game.players.filter((player) => player.team === team);
    slots.forEach((slot, index) => {
      const player = players[index];
      values[slot] = player ? String(player.id) : "";
      values[`${slot}Points`] = player ? String(player.points) : "";
      values[`${slot}Sinks`] = player ? String(player.sinks) : "";
    });
  }
  return values;
}

function renderForm(
  c: Context<AppEnv>,
  status: 200 | 400 | 429,
  values: GameFormValues,
  errors: readonly FieldError[] = [],
  edit?: { gameId: number; revision: string },
) {
  c.status(status);
  return c.render(
    <GameForm
      players={listPlayers(c.var.league.sql)}
      rules={currentRules(c.var.league.sql).rules}
      values={values}
      errors={errors}
      edit={edit}
    />,
    { title: edit ? "Edit the game" : "Record a game", player: signedIn(c) },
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

function renderGame(
  c: Context<AppEnv>,
  status: 200 | 400 | 409 | 429,
  game: GameDetail,
  extra: {
    alert?: string;
    reason?: string;
    reasonError?: string;
    voidReason?: string;
    voidReasonError?: string;
  } = {},
) {
  const player = signedIn(c);
  c.status(status);
  return c.render(<GamePage game={game} viewer={player} {...extra} />, {
    title: gameTitle(game),
    player,
  });
}

// The game a path names, as its page shows it, or null if there is none.
function pathGame(c: Context<AppEnv>): GameDetail | null {
  const id = parseId(c.req.param("id"));
  return id === null ? null : gameDetail(c.var.league, id);
}

export const gamePage: Handler<AppEnv> = (c) => {
  const game = pathGame(c);
  if (!game) return c.text(NO_GAME, 404);
  return renderGame(c, 200, game);
};

// What an action answers. Success goes to the game's page. A conflict (409) shows that
// page as the game stands now, with why; refusals by who is asking answer as the route
// guard does.
function answer(
  c: Context<AppEnv>,
  gameId: number,
  result: GameActionResult,
  reason?: string,
): Response | Promise<Response> {
  if (result.ok) return c.redirect(`/games/${gameId}`, 303);
  if ("errors" in result) {
    const game = gameDetail(c.var.league, gameId);
    if (!game) return c.text(NO_GAME, 404);
    return renderGame(c, 400, game, { reason, reasonError: result.errors[0]?.message });
  }
  if (result.status === 409) {
    const game = gameDetail(c.var.league, gameId);
    if (!game) return c.text(NO_GAME, 404);
    return renderGame(c, 409, game, { alert: result.error, reason });
  }
  return c.text(result.error, result.status);
}

// Every action route sits behind the guard's per-game check, which refused a path that
// names no game; the service checks again in its transaction.
function pathGameId(c: Context<AppEnv>): number | null {
  return parseId(c.req.param("id"));
}

export const confirmGameAction: Handler<AppEnv> = async (c) => {
  const id = pathGameId(c);
  if (id === null) return c.text(NO_GAME, 404);
  const fields = await formFields(c);
  return answer(c, id, confirmGame(c.var.league, signedIn(c), id, parseId(fields.revision)));
};

export const rejectGameAction: Handler<AppEnv> = async (c) => {
  const id = pathGameId(c);
  if (id === null) return c.text(NO_GAME, 404);
  const fields = await formFields(c);
  const reason = typeof fields.reason === "string" ? fields.reason : "";
  const result = rejectGame(c.var.league, signedIn(c), id, parseId(fields.revision), reason);
  return answer(c, id, result, reason);
};

export const editGamePage: Handler<AppEnv> = (c) => {
  const game = pathGame(c);
  if (!game) return c.text(NO_GAME, 404);
  if (game.submitter.id !== signedIn(c).id) return c.text(SUBMITTER_ONLY, 403);
  const closed = closedReason(game.status);
  if (closed !== null) return renderGame(c, 409, game, { alert: closed });
  return renderForm(c, 200, recordedForm(game), [], {
    gameId: game.id,
    revision: String(game.revision),
  });
};

export const editGameAction: Handler<AppEnv> = async (c) => {
  const id = pathGameId(c);
  if (id === null) return c.text(NO_GAME, 404);
  const fields = await formFields(c);
  const values = entered(fields);
  const revision = typeof fields.revision === "string" ? fields.revision : "";
  const result = editGame(c.var.league, signedIn(c), id, parseId(revision), gameInput(values));
  // The service checked the revision before the game, so the form can post it back.
  if (!result.ok && result.status === 400) {
    return renderForm(c, 400, values, result.errors, { gameId: id, revision });
  }
  // The daily cap (§3.5): the form again, as entered, with why, as for a new game.
  if (!result.ok && result.status === 429) {
    const errors = [{ field: "form", message: result.error }];
    return renderForm(c, 429, values, errors, { gameId: id, revision });
  }
  return answer(c, id, result);
};

export const withdrawGameAction: Handler<AppEnv> = (c) => {
  const id = pathGameId(c);
  if (id === null) return c.text(NO_GAME, 404);
  return answer(c, id, withdrawGame(c.var.league, signedIn(c), id));
};

// An admin route: the guard checked the role, and the service checks it again. A refused
// reason, or the day's bound on voids, shows the page again with the void form as entered
// and why.
export const voidGameAction: Handler<AppEnv> = async (c) => {
  const id = pathGameId(c);
  if (id === null) return c.text(NO_GAME, 404);
  const fields = await formFields(c);
  const reason = typeof fields.reason === "string" ? fields.reason : "";
  const result = voidGame(c.var.league, signedIn(c), id, reason);
  if (result.ok || (result.status !== 400 && result.status !== 429)) return answer(c, id, result);
  const game = gameDetail(c.var.league, id);
  if (!game) return c.text(NO_GAME, 404);
  if ("errors" in result) {
    const voidReasonError = result.errors[0]?.message;
    return renderGame(c, 400, game, { voidReason: reason, voidReasonError });
  }
  return renderGame(c, 429, game, { alert: result.error, voidReason: reason });
};
