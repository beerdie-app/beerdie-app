// SPEC.md §3.9 "Import" in a real browser. scripts/browser-test.sh runs this pass last, on a
// fresh volume with a new SETUP_TOKEN, since an import needs an instance where setup hasn't
// run. The API tests post the file themselves; here app.js reads it from the file input and
// posts it with both steps, and the browser sets the headers.
import { expect, type Page, type Request, test } from "@playwright/test";
import { deviceWithPasskeys } from "./device";

const BASE_URL = process.env.BASE_URL ?? "";
// A fresh throwaway token from scripts/browser-test.sh; never a real credential.
const SETUP_TOKEN = process.env.SETUP_TOKEN ?? "";

test.describe.configure({ mode: "serial" });

let page: Page;
const errors: string[] = [];

test.beforeAll(async ({ browser }) => {
  expect(BASE_URL, "BASE_URL must be set").not.toBe("");
  expect(SETUP_TOKEN, "SETUP_TOKEN must be set").not.toBe("");
  ({ page } = await deviceWithPasskeys(browser, BASE_URL, errors));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

function nextPost(path: string): Promise<Request> {
  return page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === path,
  );
}

const DAY = 86_400_000;

// A small league as an export holds it, written out here: Ada (admin), Bo, Cy and Di, and
// A(Ada, Bo) 7–5 B(Cy, Di), confirmed by all four, a day ago by the container's clock.
function smallExport() {
  const now = Date.now();
  const at = now - DAY;
  const names = ["Ada", "Bo", "Cy", "Di"];
  return {
    format: "beerdie-export",
    version: 1,
    exported_at: now - 60_000,
    players: names.map((name, index) => ({
      id: index + 1,
      display_name: name,
      display_name_key: name.toLowerCase(),
      is_admin: index === 0 ? 1 : 0,
      status: "active",
      anonymized: 0,
      created_at: at - DAY,
      removed_at: null,
    })),
    rules: [
      {
        id: 1,
        target: 7,
        win_by: 2,
        sink_rule: "tally",
        sink_points: null,
        created_by: 1,
        created_at: at - DAY,
      },
    ],
    seasons: [{ id: 1, name: "Season 1", started_at: at - DAY, started_by: 1 }],
    games: [
      {
        id: 1,
        status: "confirmed",
        revision: 1,
        submitted_by: 1,
        season_id: 1,
        rules_id: 1,
        played_at: at,
        updated_at: at,
        expires_at: at + 7 * DAY,
        score_a: 7,
        score_b: 5,
        winner: "A",
        dispute_by: null,
        dispute_reason: null,
        confirmed_at: at + 60_000,
        voided_by: null,
        voided_at: null,
        void_reason: null,
      },
    ],
    game_players: [
      [1, "A", 4],
      [2, "A", 3],
      [3, "B", 3],
      [4, "B", 2],
    ].map(([player, team, points]) => ({
      game_id: 1,
      player_id: player,
      team,
      points,
      sinks: 0,
    })),
    confirmations: [1, 2, 3, 4].map((player) => ({
      game_id: 1,
      player_id: player,
      revision: 1,
      confirmed_at: at + player * 1_000,
    })),
    audit_log: [],
  };
}

test("a file that isn't JSON is refused on the device", async () => {
  await page.goto("/setup");
  const form = page.getByRole("form", { name: "Start from an export" });
  await form.getByLabel("Setup token").fill(SETUP_TOKEN);
  await form.getByLabel("Export file").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("not an export"),
  });
  await form.getByLabel("Your display name in the export").fill("Ada");
  await form.getByRole("button", { name: "Import and create admin passkey" }).click();
  await expect(form.getByRole("status")).toHaveText(
    "That file isn't an export: it can't be read as JSON.",
  );
});

test("setup imports an export, and the importer lands signed in as admin", async () => {
  await page.goto("/setup");
  const form = page.getByRole("form", { name: "Start from an export" });
  await form.getByLabel("Setup token").fill(SETUP_TOKEN);
  await form.getByLabel("Export file").setInputFiles({
    name: "beerdie-export.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(smallExport())),
  });
  await form.getByLabel("Your display name in the export").fill("Ada");
  const options = nextPost("/setup/import/options");
  const register = nextPost("/setup/import/register");
  await form.getByRole("button", { name: "Import and create admin passkey" }).click();

  // Both steps carry the page's origin, which the browser sets, not app.js, and the file
  // goes with each, as the JSON it holds.
  const [first, second] = [await options, await register];
  for (const request of [first, second]) {
    expect((await request.allHeaders()).origin).toBe(new URL(BASE_URL).origin);
  }
  expect(first.postDataJSON()).toMatchObject({
    displayName: "Ada",
    file: { format: "beerdie-export", version: 1 },
  });
  expect(second.postDataJSON()).toMatchObject({
    credential: { type: "public-key" },
    file: { format: "beerdie-export", version: 1 },
  });

  await expect(page).toHaveURL("/");
  await expect(page.getByText("Signed in as Ada (admin).")).toBeVisible();
});

test("the imported game is in the standings, and setup is closed", async () => {
  await page.goto("/standings?season=all");
  const standings = page.locator("#standings");
  await expect(standings.getByRole("row", { name: /Ada/ })).toContainText("1016");
  await expect(standings.getByRole("row", { name: /Di/ })).toContainText("984");
  expect((await page.request.get("/setup")).status()).toBe(404);
});
