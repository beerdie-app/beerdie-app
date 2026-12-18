// SPEC.md §5 "Browser": what only a real browser does, on a fresh instance. The API tests
// drive every ceremony with the soft authenticator, but they choose the headers
// themselves; here Chromium does, with its virtual authenticator standing in for a
// device. The steps share one page and run in order, as a player would go.
import { type CDPSession, expect, type Page, test } from "@playwright/test";

const BASE_URL = process.env.BASE_URL ?? "";
// A throwaway token from scripts/browser-test.sh; never a real credential.
const SETUP_TOKEN = process.env.SETUP_TOKEN ?? "";
const COOKIE = "__Host-bd_session";

test.describe.configure({ mode: "serial" });

let page: Page;
let cdp: CDPSession;
let authenticatorId: string;
// Console errors and uncaught exceptions: a CSP violation, a failed request or an error in
// app.js. Each step must leave this empty.
const errors: string[] = [];

test.beforeAll(async ({ browser }) => {
  expect(BASE_URL, "BASE_URL must be set").not.toBe("");
  expect(SETUP_TOKEN, "SETUP_TOKEN must be set").not.toBe("");
  const context = await browser.newContext({ baseURL: BASE_URL });
  page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`${message.location().url}: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`uncaught: ${error.name}`));

  // A platform authenticator with user verification, as on a phone or laptop.
  cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  }));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

async function sessionCookie() {
  return (await page.context().cookies()).find(({ name }) => name === COOKIE);
}

test("setup registers a passkey and lands signed in", async () => {
  await page.goto("/setup");
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Display name").fill("Ada");
  await page.getByRole("button", { name: "Create admin passkey" }).click();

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
  // A plain form post: the browser, not app.js, decides what Origin it carries.
  const signOut = page.waitForRequest((request) => new URL(request.url()).pathname === "/signout");
  await page.getByRole("button", { name: "Sign out" }).click();
  const headers = await (await signOut).allHeaders();
  expect(headers.origin).toBe(new URL(BASE_URL).origin);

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
