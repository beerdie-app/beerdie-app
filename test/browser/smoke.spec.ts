// SPEC.md §5 "Browser": what only a real browser does, on a fresh instance. The API tests
// drive every ceremony with the soft authenticator, but they choose the headers
// themselves; here Chromium does, with its virtual authenticator standing in for a
// device. The steps share one page and run in order, as a player would go.

import { readFile } from "node:fs/promises";
import { type CDPSession, expect, type Page, type Request, test } from "@playwright/test";
import { deviceWithPasskeys } from "./device";

const BASE_URL = process.env.BASE_URL ?? "";
// A throwaway token from scripts/browser-test.sh; never a real credential.
const SETUP_TOKEN = process.env.SETUP_TOKEN ?? "";
const COOKIE = "__Host-bd_session";

test.describe.configure({ mode: "serial" });

let page: Page;
let cdp: CDPSession;
let authenticatorId: string;
// The link the admin creates for Bo, opened by Bo's own browser later.
let inviteLink = "";
// Console errors and uncaught exceptions: a CSP violation, a failed request or an error in
// app.js. Each step must leave this empty.
const errors: string[] = [];
type Device = Awaited<ReturnType<typeof deviceWithPasskeys>>;
// The players who join to record a game, each on their own device, kept for the steps
// after it and closed at the end.
const devices = new Map<string, Device>();

test.beforeAll(async ({ browser }) => {
  expect(BASE_URL, "BASE_URL must be set").not.toBe("");
  expect(SETUP_TOKEN, "SETUP_TOKEN must be set").not.toBe("");
  ({ page, cdp, authenticatorId } = await deviceWithPasskeys(browser, BASE_URL, errors));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test.afterAll(async () => {
  for (const device of devices.values()) await device.page.context().close();
});

function deviceOf(name: string): Page {
  const device = devices.get(name);
  if (!device) throw new Error(`${name}'s device is missing`);
  return device.page;
}

// The record-a-game form's places, by legend: who plays there (null leaves it as it is)
// and their points.
type Entries = readonly (readonly [legend: string, name: string | null, points: string])[];

async function fillPlaces(entries: Entries) {
  const place = (legend: string) => page.getByRole("group", { name: legend });
  for (const [legend, name, points] of entries) {
    if (name)
      await place(legend).getByLabel("Player", { exact: true }).selectOption({ label: name });
    await place(legend).getByLabel("Points", { exact: true }).fill(points);
  }
}

// Ada (already in the first place) with Cy, against Eve and Fay: 7–5.
const SEVEN_FIVE: Entries = [
  ["Team A, player 1", null, "4"],
  ["Team A, player 2", "Cy", "3"],
  ["Team B, player 1", "Eve", "3"],
  ["Team B, player 2", "Fay", "2"],
];

async function sessionCookie(on = page) {
  return (await on.context().cookies()).find(({ name }) => name === COOKIE);
}

// The next request `on` sends to `path`.
function nextRequest(on: Page, path: string | RegExp): Promise<Request> {
  return on.waitForRequest((request) => {
    const { pathname } = new URL(request.url());
    return typeof path === "string" ? pathname === path : path.test(pathname);
  });
}

// A plain form post: the browser, not app.js, decides what Origin it carries.
async function expectPageOrigin(request: Promise<Request>) {
  const headers = await (await request).allHeaders();
  expect(headers.origin).toBe(new URL(BASE_URL).origin);
}

test("setup registers a passkey and lands signed in", async () => {
  await page.goto("/setup");
  // The page's other form starts from an export (S15; import.spec.ts).
  const form = page.getByRole("form", { name: "A new league" });
  await form.getByLabel("Setup token").fill(SETUP_TOKEN);
  await form.getByLabel("Display name").fill("Ada");
  await form.getByRole("button", { name: "Create admin passkey" }).click();

  await expect(page).toHaveURL("/");
  await expect(page.getByText("Signed in as Ada (admin).")).toBeVisible();
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(credentials.map(({ isResidentCredential }) => isResidentCredential)).toEqual([true]);
  // The browser kept the cookie with every attribute the server set.
  expect(await sessionCookie()).toMatchObject({
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  });
});

test("sign-out sends the page's origin and ends the session", async () => {
  const signOut = nextRequest(page, "/signout");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expectPageOrigin(signOut);

  await expect(page).toHaveURL("/signin");
  expect(await sessionCookie()).toBeUndefined();
  await page.goto("/");
  await expect(page).toHaveURL("/signin");
});

test("the passkey signs back in with no username", async () => {
  await page.goto("/signin");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();

  await expect(page).toHaveURL("/");
  await expect(page.getByText("Signed in as Ada (admin).")).toBeVisible();
  expect(await sessionCookie()).toBeDefined();
  // The virtual authenticator counts up, so the server's sign-count check saw a real value.
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(credentials[0]?.signCount).toBeGreaterThan(0);
});

test("an admin creates an invite link", async () => {
  await page.getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL("/admin");
  await page.getByLabel("Display name").fill("Bo");
  const post = nextRequest(page, "/admin/invites");
  await page.getByRole("button", { name: "Create invite link" }).click();
  await expectPageOrigin(post);

  inviteLink = await page.getByLabel("Invite link").inputValue();
  expect(inviteLink).toMatch(/^[^#]+\/invite#[A-Za-z0-9_-]{43}$/);
  expect(new URL(inviteLink).origin).toBe(new URL(BASE_URL).origin);
});

test("an admin revokes an unused invite", async () => {
  await page.goto("/admin");
  await page.getByLabel("Display name").fill("Cy");
  await page.getByRole("button", { name: "Create invite link" }).click();
  await expect(page.getByLabel("Invite link")).toBeVisible();

  await page.goto("/admin");
  const post = nextRequest(page, /^\/admin\/invites\/\d+\/revoke$/);
  await page.getByRole("row", { name: /Cy/ }).getByRole("button", { name: "Revoke" }).click();
  await expectPageOrigin(post);
  await expect(page).toHaveURL("/admin");
  await expect(page.getByRole("row", { name: /Cy/ })).toHaveCount(0);
  await expect(page.getByRole("row", { name: /Bo/ })).toHaveCount(1);
});

test("the invitee opens the link, creates a passkey and is signed in", async ({ browser }) => {
  // Bo's own device: no session, no passkey for this league.
  const bo = await deviceWithPasskeys(browser, BASE_URL, errors);
  try {
    const options = nextRequest(bo.page, "/invite/options");
    await bo.page.goto(inviteLink);
    // Once app.js has read the token, it leaves the address bar and the history entry.
    await expect(bo.page).toHaveURL("/invite");
    await bo.page.getByRole("button", { name: "Create passkey and join" }).click();
    // The token travels in the body, read from the fragment by app.js, never in a URL.
    const request = await options;
    expect(new URL(request.url()).search).toBe("");
    expect(request.postDataJSON()).toEqual({ token: new URL(inviteLink).hash.slice(1) });

    await expect(bo.page).toHaveURL("/");
    await expect(bo.page.getByText("Signed in as Bo.")).toBeVisible();
    expect(await sessionCookie(bo.page)).toBeDefined();
    const { credentials } = await bo.cdp.send("WebAuthn.getCredentials", {
      authenticatorId: bo.authenticatorId,
    });
    expect(credentials.map(({ isResidentCredential }) => isResidentCredential)).toEqual([true]);
  } finally {
    await bo.page.context().close();
  }
});

// Bo is player 2: Cy's invite was revoked, so Bo was the second to join.
function boRow() {
  return page.getByRole("row", { name: /Bo/ });
}

test("an admin promotes and demotes a player", async () => {
  await page.goto("/admin");
  const promote = nextRequest(page, "/admin/players/2/promote");
  await boRow().getByRole("button", { name: "Promote" }).click();
  await expectPageOrigin(promote);
  await expect(page).toHaveURL("/admin");
  await expect(boRow().getByRole("cell", { name: "Admin", exact: true })).toBeVisible();

  const demote = nextRequest(page, "/admin/players/2/demote");
  await boRow().getByRole("button", { name: "Demote" }).click();
  await expectPageOrigin(demote);
  await expect(page).toHaveURL("/admin");
  await expect(boRow().getByRole("cell", { name: "Player", exact: true })).toBeVisible();
});

test("a re-enroll link gives a player's new device a passkey", async ({ browser }) => {
  await page.goto("/admin");
  const post = nextRequest(page, "/admin/players/2/reenroll");
  await boRow().getByRole("button", { name: "Re-enroll link" }).click();
  await expectPageOrigin(post);
  const link = await page.getByLabel("Re-enroll link").inputValue();
  expect(link).toMatch(/^[^#]+\/invite#[A-Za-z0-9_-]{43}$/);

  // Bo's replacement device: no session, no passkey for this league.
  const bo = await deviceWithPasskeys(browser, BASE_URL, errors);
  try {
    await bo.page.goto(link);
    await expect(bo.page).toHaveURL("/invite");
    await bo.page.getByRole("button", { name: "Create passkey and join" }).click();
    await expect(bo.page).toHaveURL("/");
    await expect(bo.page.getByText("Signed in as Bo.")).toBeVisible();
    const { credentials } = await bo.cdp.send("WebAuthn.getCredentials", {
      authenticatorId: bo.authenticatorId,
    });
    expect(credentials.map(({ isResidentCredential }) => isResidentCredential)).toEqual([true]);
  } finally {
    await bo.page.context().close();
  }
});

test("an admin removes a player and anonymizes them", async () => {
  await page.goto("/admin");
  await boRow().getByRole("link", { name: "Remove…" }).click();
  await expect(page).toHaveURL("/admin/players/2/remove");
  await page.getByLabel("Also anonymize").check();
  const post = nextRequest(page, "/admin/players/2/remove");
  await page.getByRole("button", { name: "Remove Bo" }).click();
  const request = await post;
  expect(request.postData()).toBe("anonymize=1");
  await expectPageOrigin(Promise.resolve(request));

  await expect(page).toHaveURL("/admin");
  await expect(boRow()).toHaveCount(0);
  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(page).toHaveURL("/admin/audit");
  await expect(
    page.getByRole("cell", { name: "removed and anonymized Former player 2", exact: true }),
  ).toBeVisible();
});

test("an admin anonymizes a removed player later", async ({ browser }) => {
  // Di joins (player 3: Ada, then Bo), and is removed with the box left unticked.
  await page.goto("/admin");
  await page.getByLabel("Display name").fill("Di");
  await page.getByRole("button", { name: "Create invite link" }).click();
  const link = await page.getByLabel("Invite link").inputValue();
  const di = await deviceWithPasskeys(browser, BASE_URL, errors);
  try {
    await di.page.goto(link);
    await di.page.getByRole("button", { name: "Create passkey and join" }).click();
    await expect(di.page.getByText("Signed in as Di.")).toBeVisible();
  } finally {
    await di.page.context().close();
  }
  const diRow = () => page.getByRole("row", { name: /^Di / });
  await page.goto("/admin");
  await diRow().getByRole("link", { name: "Remove…" }).click();
  await page.getByRole("button", { name: "Remove Di" }).click();
  await expect(page).toHaveURL("/admin");

  // Still named, under Removed players, until anonymized.
  await expect(page.getByRole("heading", { name: "Removed players" })).toBeVisible();
  await diRow().getByRole("link", { name: "Anonymize…" }).click();
  await expect(page).toHaveURL("/admin/players/3/anonymize");
  const post = nextRequest(page, "/admin/players/3/anonymize");
  await page.getByRole("button", { name: "Anonymize Di" }).click();
  await expectPageOrigin(post);

  await expect(page).toHaveURL("/admin");
  await expect(diRow()).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Removed players" })).toHaveCount(0);
  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(
    page.getByRole("cell", { name: "anonymized Former player 3", exact: true }),
  ).toBeVisible();
});

test("a player records a game, and the others see it waiting", async ({ browser }) => {
  // Bo and Di were removed above, so three more players join, each on their own device.
  for (const name of ["Cy", "Eve", "Fay"]) {
    await page.goto("/admin");
    await page.getByLabel("Display name").fill(name);
    await page.getByRole("button", { name: "Create invite link" }).click();
    const link = await page.getByLabel("Invite link").inputValue();
    const device = await deviceWithPasskeys(browser, BASE_URL, errors);
    devices.set(name, device);
    await device.page.goto(link);
    await device.page.getByRole("button", { name: "Create passkey and join" }).click();
    await expect(device.page.getByText(`Signed in as ${name}.`)).toBeVisible();
  }

  await page.goto("/");
  await page.getByRole("link", { name: "Record a game" }).click();
  await expect(page).toHaveURL("/games/new");
  // Ada, the one recording it, is already in the first place.
  await expect(
    page.getByRole("group", { name: "Team A, player 1" }).getByLabel("Player", { exact: true }),
  ).toHaveValue("1");
  await fillPlaces(SEVEN_FIVE);
  await page.getByLabel("Team A score").fill("7");
  await page.getByLabel("Team B score").fill("5");
  const post = nextRequest(page, "/games");
  await page.getByRole("button", { name: "Record game" }).click();
  await expectPageOrigin(post);

  await expect(page).toHaveURL("/");
  await expect(page.locator("#open").getByRole("listitem")).toHaveText(
    /^Ada & Cy 7–5 Eve & Fay · submitted by Ada · .+ UTC · waiting for Cy, Eve and Fay$/,
  );
  await expect(page.getByRole("link", { name: "0 waiting" })).toBeVisible();

  const cy = deviceOf("Cy");
  await cy.goto("/");
  await expect(cy.locator("#waiting").getByRole("listitem")).toHaveText(
    /^Ada & Cy 7–5 Eve & Fay · submitted by Ada · .+ UTC$/,
  );
  await expect(cy.getByRole("link", { name: "1 waiting" })).toBeVisible();
});

test("players confirm, reject and edit a game until it is confirmed", async () => {
  const [cy, eve, fay] = [deviceOf("Cy"), deviceOf("Eve"), deviceOf("Fay")];

  // Cy opens the game from the waiting list and confirms it.
  await cy.goto("/");
  await cy.locator("#waiting").getByRole("link").click();
  await expect(cy).toHaveURL(/^[^?#]*\/games\/\d+$/);
  const game = new URL(cy.url()).pathname;
  const confirm = nextRequest(cy, `${game}/confirm`);
  await cy.getByRole("button", { name: "Confirm" }).click();
  await expectPageOrigin(confirm);
  await expect(cy).toHaveURL(game);
  await expect(cy.locator("#status")).toHaveText("Waiting for Eve and Fay");

  // Eve disputes it, with a reason.
  await eve.goto(game);
  await eve.getByLabel("Reason (optional)").fill("Fay had 3");
  const reject = nextRequest(eve, `${game}/reject`);
  await eve.getByRole("button", { name: "Reject" }).click();
  await expectPageOrigin(reject);
  await expect(eve).toHaveURL(game);
  await expect(eve.locator("#status")).toHaveText("Disputed by Eve: Fay had 3");

  // Ada corrects it to 8–6, which clears every confirmation but hers.
  await page.goto(game);
  await page.getByRole("link", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(`${game}/edit`);
  await fillPlaces([
    ["Team A, player 1", null, "5"],
    ["Team B, player 2", null, "3"],
  ]);
  await page.getByLabel("Team A score").fill("8");
  await page.getByLabel("Team B score").fill("6");
  const edit = nextRequest(page, `${game}/edit`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expectPageOrigin(edit);
  await expect(page).toHaveURL(game);
  await expect(page.locator("#status")).toHaveText("Waiting for Cy, Eve and Fay");

  for (const player of [cy, eve, fay]) {
    await player.goto(game);
    await player.getByRole("button", { name: "Confirm" }).click();
    await expect(player).toHaveURL(game);
  }
  await expect(fay.locator("#status")).toHaveText(/^Confirmed .+ UTC$/);
  await page.goto("/");
  await expect(page.locator("#recent").getByRole("listitem")).toHaveText(
    /^Ada & Cy 8–6 Eve & Fay · submitted by Ada · .+ UTC$/,
  );
});

test("the submitter withdraws an open game", async () => {
  await page.goto("/games/new");
  await fillPlaces(SEVEN_FIVE);
  await page.getByLabel("Team A score").fill("7");
  await page.getByLabel("Team B score").fill("5");
  await page.getByRole("button", { name: "Record game" }).click();
  await expect(page).toHaveURL("/");

  await page.locator("#open").getByRole("link").click();
  const withdraw = nextRequest(page, /^\/games\/\d+\/withdraw$/);
  await page.getByRole("button", { name: "Withdraw" }).click();
  await expectPageOrigin(withdraw);
  await expect(page.locator("#status")).toHaveText("Withdrawn by Ada");
  await page.goto("/");
  await expect(page.locator("#open")).toHaveText(/No other open games\./);
});

test("an admin changes the league rules", async () => {
  await page.goto("/admin");
  await expect(
    page.getByText("Current rules: first to 7, win by 2; sinks are a tally only."),
  ).toBeVisible();
  await page.getByLabel("Target score").fill("11");
  await page.getByLabel("Win by").selectOption("1");
  await page.getByLabel("Sinks", { exact: true }).selectOption({ label: "are worth points" });
  await page.getByLabel("Points per sink").fill("2");
  const post = nextRequest(page, "/admin/rules");
  await page.getByRole("button", { name: "Save rules" }).click();
  await expectPageOrigin(post);

  await expect(page).toHaveURL("/admin");
  await expect(
    page.getByText("Current rules: first to 11, win by 1; a sink is worth 2 points."),
  ).toBeVisible();
  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(
    page.getByRole("cell", {
      name: "changed the rules to first to 11, win by 1; a sink is worth 2 points",
      exact: true,
    }),
  ).toBeVisible();
});

// S11: starting a season is a plain form post, and the season picker a plain GET form. The
// 8–6 confirmed earlier stays in Season 1 and All time; the new season starts empty.
test("an admin starts a season, and the picker shows each period", async () => {
  await page.goto("/admin");
  await page.getByLabel("Season name").fill("Spring");
  const post = nextRequest(page, "/admin/seasons");
  await page.getByRole("button", { name: "Start season" }).click();
  await expectPageOrigin(post);

  await expect(page).toHaveURL("/admin");
  await expect(page.getByText(/^Current season: Spring, since .+ UTC\.$/)).toBeVisible();
  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(
    page.getByRole("cell", { name: "started the season Spring", exact: true }),
  ).toBeVisible();

  await page.goto("/standings");
  await expect(page.getByLabel("Season", { exact: true })).toHaveValue("2");
  await expect(page.getByText("No confirmed games yet.")).toBeVisible();
  await page.getByLabel("Season", { exact: true }).selectOption({ label: "All time" });
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page).toHaveURL("/standings?season=all");
  await expect(page.locator("#standings").getByRole("link", { name: "Ada" })).toHaveAttribute(
    "href",
    /^\/players\/\d+\?season=all$/,
  );
});

// S12: voiding is a plain form post on a confirmed game's page, for admins. The 8–6 is the
// league's only confirmed game, so voiding it empties All time.
test("an admin voids a confirmed game, and it leaves the standings", async () => {
  await page.goto("/");
  await page.locator("#recent").getByRole("link").click();
  await expect(page).toHaveURL(/^[^?#]*\/games\/\d+$/);
  const game = new URL(page.url()).pathname;

  // A refused reason (400) isn't tried here: Chromium logs the status as a console error,
  // which every step must leave empty. test/void.test.ts covers it.
  await page.getByLabel("Reason for voiding").fill("Entered twice");
  const post = nextRequest(page, `${game}/void`);
  await page.getByRole("button", { name: "Void game" }).click();
  await expectPageOrigin(post);
  await expect(page).toHaveURL(game);
  await expect(page.locator("#status")).toHaveText(/^Voided .+ UTC by Ada: Entered twice$/);
  await expect(page.getByRole("button", { name: "Void game" })).toHaveCount(0);

  await page.goto("/standings?season=all");
  await expect(page.getByText("No confirmed games yet.")).toBeVisible();
  await page.goto("/admin/audit");
  await expect(
    page.getByRole("cell", { name: `voided game ${game.split("/").at(-1)}`, exact: true }),
  ).toBeVisible();
});

// S14: the export is a plain link on the admin page. The server refuses one that another
// site opens, by the Sec-Fetch-Site header, which only a browser sets, so this checks that
// the link's own request is let through and saved as a download.
test("an admin downloads the export from the admin page", async () => {
  await page.goto("/admin");
  const request = nextRequest(page, "/admin/export");
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download the export" }).click();
  expect((await (await request).allHeaders())["sec-fetch-site"]).toBe("same-origin");
  const saved = await download;
  expect(saved.suggestedFilename()).toMatch(/^beerdie-export-\d{4}-\d{2}-\d{2}\.json$/);
  const path = await saved.path();
  const file = JSON.parse(await readFile(path, "utf8"));
  await saved.delete();
  expect(file.format).toBe("beerdie-export");
  expect(file.seasons.map((season: { name: string }) => season.name)).toContain("Spring");
  expect(file.games.map((game: { status: string }) => game.status)).toContain("voided");
  // The page stays where it was: a download doesn't navigate.
  await expect(page).toHaveURL("/admin");
});

// S13 (SPEC.md §3.8 "Service worker", §5 "PWA"): app.js registered the service worker on
// the first page of this run, and it has kept a copy of each member page Ada opened since.

// What this page's caches hold, as "<cache> <path>" for each entry.
async function cachedEntries(on: Page): Promise<string[]> {
  return on.evaluate(async () => {
    const entries: string[] = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) {
        const { pathname, search } = new URL(request.url);
        entries.push(`${name} ${pathname}${search}`);
      }
    }
    return entries.sort();
  });
}

// Takes Ada's device off the network, or puts it back. context.setOffline() blocks every
// request, the service worker's included, but in this Chromium it leaves
// navigator.onLine, which app.js reads, true: CDP's Network.overrideNetworkState sets
// that (its replacement for the deprecated Network.emulateNetworkConditions).
async function setOffline(offline: boolean) {
  await page.context().setOffline(offline);
  await cdp.send("Network.overrideNetworkState", {
    offline,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
}

// 11–9 under the rules Ada set above (first to 11, win by 1).
const ELEVEN_NINE: Entries = [
  ["Team A, player 1", null, "6"],
  ["Team A, player 2", "Cy", "5"],
  ["Team B, player 1", "Eve", "5"],
  ["Team B, player 2", "Fay", "4"],
];

test("Chrome reports the app installable", async () => {
  await page.goto("/");
  const origin = new URL(BASE_URL).origin;
  // Registered from /sw.js with the whole site in scope.
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  expect(scope).toBe(`${origin}/`);
  const manifest = await cdp.send("Page.getAppManifest");
  expect(manifest.url).toBe(`${origin}/manifest.webmanifest`);
  expect(manifest.errors).toEqual([]);
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
  expect(installabilityErrors).toEqual([]);
});

test("the app badge shows the waiting count", async () => {
  const cy = deviceOf("Cy");
  // Records what app.js asks of the Badging API: a browser test has no home screen to see.
  await cy.context().addInitScript(() => {
    const calls: number[] = [];
    Object.defineProperty(window, "badgeCalls", { value: calls });
    navigator.setAppBadge = async (count = 0) => {
      calls.push(count);
    };
    navigator.clearAppBadge = async () => {
      calls.push(0);
    };
  });
  const badgeCalls = () => cy.evaluate(() => Reflect.get(window, "badgeCalls") as number[]);

  await page.goto("/games/new");
  await fillPlaces(ELEVEN_NINE);
  await page.getByLabel("Team A score").fill("11");
  await page.getByLabel("Team B score").fill("9");
  await page.getByRole("button", { name: "Record game" }).click();
  await expect(page).toHaveURL("/");
  await cy.goto("/");
  await expect(cy.getByRole("link", { name: "1 waiting" })).toBeVisible();
  expect(await badgeCalls()).toEqual([1]);

  await page.locator("#open").getByRole("link").click();
  await page.getByRole("button", { name: "Withdraw" }).click();
  await expect(page.locator("#status")).toHaveText("Withdrawn by Ada");
  await cy.goto("/");
  await expect(cy.getByRole("link", { name: "0 waiting" })).toBeVisible();
  expect(await badgeCalls()).toEqual([0]);
});

// S13's security review: kept pages mustn't outlive the session that fetched them. A
// session that lapses (or is revoked) sends its next page to /signin, and every sign-in,
// invite and setup starts on a page with no session; such a page clears them.
test("a page without a session clears the kept pages", async () => {
  const cy = deviceOf("Cy");
  await cy.goto("/standings");
  expect(await cachedEntries(cy)).toEqual(expect.arrayContaining(["pages /", "pages /standings"]));

  // As if the session had lapsed: the browser no longer sends it.
  await cy.context().clearCookies();
  await cy.goto("/standings");
  await expect(cy).toHaveURL("/signin");
  await expect(cy.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
  await expect
    .poll(async () => (await cachedEntries(cy)).filter((entry) => !entry.startsWith("shell ")))
    .toEqual([]);
});

test("offline, a cached member page shows the 'as of' banner", async () => {
  await page.goto("/standings");
  const banner = page.locator("#offline");
  await expect(banner).toBeHidden();
  const renderedAt = (await banner.locator("time").getAttribute("datetime")) ?? "";
  expect(renderedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  await setOffline(true);
  try {
    await page.goto("/standings");
    await expect(page.getByRole("heading", { name: "Standings" })).toBeVisible();
    await expect(banner).toBeVisible();
    await expect(banner).toHaveText(/^Offline — showing data as of \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    // The copy kept when the page was last opened, not a new one.
    await expect(banner.locator("time")).toHaveAttribute("datetime", renderedAt);

    // A page never opened here has no copy, so the offline page answers.
    await page.goto("/players/999");
    await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
  } finally {
    await setOffline(false);
  }
});

test("write forms are disabled offline", async () => {
  await page.goto("/standings");
  await setOffline(true);
  try {
    // The cached copy, opened offline: its one write form, sign-out, is disabled.
    await page.goto("/standings");
    await expect(page.getByRole("button", { name: "Sign out" })).toBeDisabled();
    await expect(page.getByText("Needs a connection")).toBeVisible();
    // The season picker only reads (a GET form), so it stays usable.
    await expect(page.getByRole("button", { name: "Show" })).toBeEnabled();
  } finally {
    await setOffline(false);
  }
  await expect(page.getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect(page.getByText("Needs a connection")).toHaveCount(0);

  // Losing the connection with a form open disables it until the connection is back.
  await page.goto("/games/new");
  const record = page.getByRole("button", { name: "Record game" });
  const form = page.locator('form[action="/games"]');
  await expect(record).toBeEnabled();
  await setOffline(true);
  try {
    await expect(record).toBeDisabled();
    await expect(form.getByText("Needs a connection")).toBeVisible();
  } finally {
    await setOffline(false);
  }
  await expect(record).toBeEnabled();
  await expect(form.getByText("Needs a connection")).toHaveCount(0);
});

test("sign-out clears every cache", async () => {
  await page.goto("/standings");
  const before = await cachedEntries(page);
  expect(before).toEqual(
    expect.arrayContaining(["pages /", "pages /standings", "shell /offline.html"]),
  );

  const signOut = nextRequest(page, "/signout");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expectPageOrigin(signOut);
  await expect(page).toHaveURL("/signin");
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();

  // No member page is left. The shell cache went too: the sign-in page put back only the
  // files it loaded itself, and the offline page isn't one of them.
  const after = await cachedEntries(page);
  expect(after.filter((entry) => !entry.startsWith("shell "))).toEqual([]);
  expect(after).not.toContain("shell /offline.html");
});

test("insecure context shows the passkeys-need-HTTPS page", async ({ browser }) => {
  // localhost is always a secure context, so the override stands in for plain HTTP on a
  // LAN address; the manual checklist covers the real thing.
  const device = await deviceWithPasskeys(browser, BASE_URL, errors);
  try {
    await device.page.addInitScript(() => {
      Object.defineProperty(window, "isSecureContext", { value: false });
    });
    for (const path of ["/signin", "/invite"]) {
      await device.page.goto(path);
      await expect(
        device.page.getByRole("heading", { name: "Passkeys need HTTPS" }),
        path,
      ).toBeVisible();
      await expect(
        device.page.getByRole("link", { name: "the HTTPS recipes" }),
        path,
      ).toHaveAttribute("href", /\/docs\/self-hosting\.md#https$/);
      // The passkey form is hidden: it can't work here.
      await expect(device.page.getByRole("button"), path).toHaveCount(0);
    }
  } finally {
    await device.page.context().close();
  }

  // A secure context never shows it. Ada signed out above.
  await page.goto("/signin");
  await expect(page.getByRole("heading", { name: "Passkeys need HTTPS" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
});
