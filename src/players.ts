// Players: display names (SPEC.md §3.13 #11) and the rows that setup and invites create.
import type { RegisteredCredential } from "./auth/webauthn";

export const MAX_DISPLAY_NAME_LENGTH = 24;

export const DISPLAY_NAME_ERROR =
  "display name must be 1 to 24 characters, with no control, zero-width or bidi characters";

// Characters that show nothing, so two names could differ only by one:
// - Unicode category C: control, format (zero-width and bidi marks, ZWJ, tags), surrogate,
//   private use, unassigned. Single emoji are fine; emoji joined by a ZWJ are not.
// - The other default-ignorable code points: Hangul fillers, the combining grapheme joiner,
//   variation selectors. All but the emoji ones, U+FE0E and U+FE0F, so that a name can be
//   an emoji such as a red heart; displayNameKey drops those two.
// - The blank braille pattern, U+2800.
const HIDDEN = /[\p{C}\u{2800}]|(?!\u{FE0E}|\u{FE0F})\p{Default_Ignorable_Code_Point}/u;
const EMOJI_VARIATION_SELECTORS = /[\u{FE0E}\u{FE0F}]/gu;

// A name as entered, normalized, or null if it isn't allowed: trimmed, NFC, runs of inner
// whitespace collapsed to one space, then 1-24 characters (code points). Hidden characters
// are rejected before collapsing, so a tab or newline inside a name is refused, not
// spaced. A name of emoji variation selectors alone has an empty key, and is refused.
export function parseDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().normalize("NFC");
  if (HIDDEN.test(trimmed)) return null;
  const name = trimmed.replace(/\s+/gu, " ");
  const length = [...name].length;
  return length >= 1 && length <= MAX_DISPLAY_NAME_LENGTH && displayNameKey(name) !== ""
    ? name
    : null;
}

// What uniqueness is checked on: names that differ only in case (non-ASCII too), width,
// composed form or an emoji variation selector share a key.
// - NFKC comes first as well as last: some compatibility characters have no lowercase form
//   and only become a capital under NFKC (𝐀 → A, ℃ → °C).
// - The emoji variation selectors show nothing after a letter or a space, so they go, and
//   the whitespace around where they were is collapsed again.
// Migration 6 holds a frozen copy for its backfill.
export function displayNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(EMOJI_VARIATION_SELECTORS, "")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim();
}

export function keyInUse(sql: SqlStorage, key: string): boolean {
  return sql.exec("SELECT 1 FROM players WHERE display_name_key = ?", key).toArray().length > 0;
}

export interface NewPlayer {
  // Already parsed by parseDisplayName.
  displayName: string;
  webauthnUserId: Uint8Array;
  isAdmin: boolean;
  passkey: RegisteredCredential;
  now: number;
}

// A player with their first passkey. Every player row is inserted here, so every row has
// its display_name_key. Synchronous, for the transactionSync it belongs to.
export function createPlayer(sql: SqlStorage, player: NewPlayer): number {
  const { id } = sql
    .exec<{ id: number }>(
      `INSERT INTO players (display_name, display_name_key, webauthn_user_id, is_admin, created_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
      player.displayName,
      displayNameKey(player.displayName),
      player.webauthnUserId,
      player.isAdmin ? 1 : 0,
      player.now,
    )
    .one();
  const { passkey } = player;
  sql.exec(
    `INSERT INTO passkeys (player_id, credential_id, public_key_jwk, alg, sign_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    passkey.id,
    JSON.stringify(passkey.publicKeyJwk),
    passkey.alg,
    passkey.signCount,
    player.now,
  );
  return id;
}

export interface ListedPlayer {
  id: number;
  displayName: string;
  isAdmin: boolean;
}

// Active players, alphabetically by key, so case doesn't split the order.
export function listPlayers(sql: SqlStorage): ListedPlayer[] {
  return sql
    .exec<{ id: number; display_name: string; is_admin: number }>(
      `SELECT id, display_name, is_admin FROM players
       WHERE status = 'active' ORDER BY display_name_key, id`,
    )
    .toArray()
    .map((row) => ({ id: row.id, displayName: row.display_name, isAdmin: row.is_admin === 1 }));
}
