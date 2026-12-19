// SPEC.md §3.13 #11: wherever a name is entered (setup, an invite), it is normalized, may
// not hide characters, and must be unique by a key that folds case, width and composed
// form. Non-ASCII in names is written as escapes, so nothing invisible hides in this file
// and no editor can normalize it away.
import { expect, it } from "vitest";
import {
  acceptInvite,
  adminLeague,
  createInvite,
  freshLeague,
  randomToken,
  setupAdmin,
  startSetup,
} from "./helpers/league";

const TAKEN = "That display name is already in use.";
const INVALID =
  "display name must be 1 to 24 characters, with no control, zero-width or bidi characters";
// "Zoë" with a precomposed ë, and with an e followed by a combining diaeresis.
const ZOE_COMPOSED = "Zo\u00EB";
const ZOE_DECOMPOSED = "Zoe\u0308";

it("display names are normalized: trimmed, NFC, inner whitespace collapsed", async () => {
  // At setup: a no-break space and an ideographic space collapse with the others.
  const token = randomToken();
  const league = await freshLeague({ SETUP_TOKEN: token });
  const admin = await setupAdmin(league, {
    token,
    displayName: "  Ada \u00A0\u3000 Lovelace\t",
  });
  expect(admin.response.status).toBe(200);
  expect(await league.query("SELECT display_name, display_name_key FROM players")).toEqual([
    { display_name: "Ada Lovelace", display_name_key: "ada lovelace" },
  ]);

  // In an invite. The length is counted after collapsing.
  const names: [entered: string, stored: string][] = [
    [ZOE_DECOMPOSED, ZOE_COMPOSED],
    [" Bo   Jack ", "Bo Jack"],
    [`${"x".repeat(12)}     ${"y".repeat(11)}`, `${"x".repeat(12)} ${"y".repeat(11)}`],
  ];
  for (const [entered] of names) {
    const { response } = await createInvite(league, admin.cookie, entered);
    expect(response.status, JSON.stringify(entered)).toBe(200);
  }
  expect(await league.query("SELECT display_name FROM invites ORDER BY id")).toEqual(
    names.map(([, stored]) => ({ display_name: stored })),
  );
  const tooLong = await createInvite(league, admin.cookie, `${"x".repeat(12)} ${"y".repeat(12)}`);
  expect(tooLong.response.status).toBe(400);
  expect(tooLong.html).toContain(INVALID);
});

it("duplicate display name differing only in case, width or composed form is rejected", async () => {
  // Ada is a player; Zoë holds an open invite, which reserves the name.
  const { league, admin } = await adminLeague();
  expect((await createInvite(league, admin.cookie, ZOE_COMPOSED)).response.status).toBe(200);

  const duplicates = {
    "same name": "Ada",
    "ASCII case": "ADA",
    "full width": "\uFF41\uFF44\uFF41",
    // Mathematical bold capital A has no lowercase form: only NFKC turns it into "A".
    "compatibility capital": "\u{1D400}da",
    "non-ASCII case": "ZO\u00CB",
    "decomposed form": ZOE_DECOMPOSED,
    "case and decomposed form": "ZOE\u0308",
    // An emoji variation selector shows nothing after a letter.
    "emoji variation selector": "Ada\u{FE0F}",
    "emoji variation selector after a space": "Ada \u{FE0F}",
  };
  for (const [label, name] of Object.entries(duplicates)) {
    const { response, html } = await createInvite(league, admin.cookie, name);
    expect(response.status, label).toBe(409);
    expect(html, label).toContain(TAKEN);
  }

  // Different names are fine.
  for (const name of ["Adam", "Zoe"]) {
    expect((await createInvite(league, admin.cookie, name)).response.status, name).toBe(200);
  }
  expect(await league.query("SELECT display_name FROM invites ORDER BY id")).toEqual([
    { display_name: ZOE_COMPOSED },
    { display_name: "Adam" },
    { display_name: "Zoe" },
  ]);
});

// Unicode category C: control, format (zero-width and bidi), private use, unassigned. Then
// the other default-ignorable characters, which show nothing either, and the blank braille
// pattern.
const HIDDEN = {
  "zero-width space": "Bo\u200B",
  "zero-width non-joiner": "B\u200Co",
  "zero-width joiner": "B\u200Do",
  "word joiner": "B\u2060o",
  "right-to-left override": "\u202EoB",
  "left-to-right isolate": "Bo\u2066",
  "right-to-left mark": "\u200FBo",
  "emoji joined by a zero-width joiner": "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
  "tag character": "Bo\u{E0001}",
  "private use": "\uE000Bo",
  unassigned: "Bo\u0378",
  "next-line control": "B\u0085o",
  "Hangul filler alone": "\u{3164}",
  "halfwidth Hangul filler": "Bo\u{FFA0}",
  "Hangul choseong filler": "\u{115F}Bo",
  "combining grapheme joiner": "Bo\u{34F}",
  "variation selector 1": "Bo\u{FE00}",
  "variation selector 17": "Bo\u{E0100}",
  "Mongolian variation selector": "Bo\u{180B}",
  "Khmer inherent vowel": "Bo\u{17B4}",
  "blank braille pattern": "Bo\u{2800}",
  "blank braille pattern alone": "\u{2800}",
  "emoji variation selector alone": "\u{FE0F}",
};

it("display name with zero-width or bidi characters is rejected", async () => {
  const { league, admin } = await adminLeague();
  for (const [label, name] of Object.entries(HIDDEN)) {
    const { response, html } = await createInvite(league, admin.cookie, name);
    expect(response.status, label).toBe(400);
    expect(html, label).toContain(INVALID);
  }
  expect(await league.query("SELECT * FROM invites")).toEqual([]);

  // Setup too. A lone surrogate can only arrive in JSON: a form encodes it as U+FFFD.
  const token = randomToken();
  const fresh = await freshLeague({ SETUP_TOKEN: token });
  for (const [label, name] of Object.entries({ ...HIDDEN, "lone surrogate": "Bo\uD800" })) {
    const response = await startSetup(fresh, token, name);
    expect(await response.json(), label).toEqual({ error: INVALID });
    expect(response.status, label).toBe(400);
  }

  // A single emoji is fine, also with a variation selector or a skin tone.
  for (const name of ["\u{1F37A} Bo", "\u2764\uFE0F", "\u{1F44D}\u{1F3FD}"]) {
    expect((await createInvite(league, admin.cookie, name)).response.status, name).toBe(200);
  }
});

it("a display name in the form Former player N is rejected", async () => {
  // SPEC.md §3.13 #18: anonymizing renames a player to "Former player N", so no player or
  // invite may take a name of that form, however it is cased, spaced or written.
  const RESERVED = "display names of the form Former player N are reserved for removed players";
  const reserved = [
    "Former player 3",
    "former PLAYER 12",
    " Former   player 7 ",
    "Former player \uFF13",
    "\uFF26ormer player 4",
    "Former player 0",
  ];
  const { league, admin } = await adminLeague();
  for (const name of reserved) {
    const { response, html } = await createInvite(league, admin.cookie, name);
    expect(response.status, JSON.stringify(name)).toBe(400);
    expect(html, JSON.stringify(name)).toContain(RESERVED);
  }
  expect(await league.query("SELECT * FROM invites")).toEqual([]);

  const token = randomToken();
  const fresh = await freshLeague({ SETUP_TOKEN: token });
  for (const name of reserved) {
    const response = await startSetup(fresh, token, name);
    expect(await response.json(), JSON.stringify(name)).toEqual({ error: RESERVED });
    expect(response.status, JSON.stringify(name)).toBe(400);
  }

  // Names that only start the same way are fine.
  for (const name of [
    "Former player",
    "Former player 3a",
    "Former player 3 (2)",
    "Former players 3",
    "Former player N",
  ]) {
    expect((await createInvite(league, admin.cookie, name)).response.status, name).toBe(200);
  }
});

it("display name with markup renders escaped", async () => {
  const name = "<script>Bo</script>";
  const escaped = "&lt;script&gt;Bo&lt;/script&gt;";
  const { league, admin } = await adminLeague();

  const created = await createInvite(league, admin.cookie, name);
  expect(created.response.status).toBe(200);
  const adminPage = await (
    await league.fetch("/admin", { headers: { Cookie: admin.cookie } })
  ).text();
  const bo = await acceptInvite(league, created.token);
  expect(bo.options.user.displayName).toBe(name);
  const pages = {
    "invite created": created.html,
    "admin page": adminPage,
    home: await (await league.fetch("/", { headers: { Cookie: bo.cookie } })).text(),
    players: await (await league.fetch("/players", { headers: { Cookie: bo.cookie } })).text(),
  };
  for (const [label, html] of Object.entries(pages)) {
    expect(html, label).toContain(escaped);
    expect(html, label).not.toContain("<script>Bo");
  }
});
