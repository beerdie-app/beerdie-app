// SPEC.md §3.4 "Recovery" in a real browser. scripts/browser-test.sh runs this pass after
// smoke.spec.ts, against the same league, once the container has been recreated with a
// new SETUP_TOKEN. Ada's passkey from that pass is gone with its browser, as if she had
// lost the device: a new device recovers admin with the new token.
import { type CDPSession, expect, type Page, type Request, test } from "@playwright/test";
import { deviceWithPasskeys } from "./device";

const BASE_URL = process.env.BASE_URL ?? "";
// The rotated throwaway token from scripts/browser-test.sh; never a real credential.
const SETUP_TOKEN = process.env.SETUP_TOKEN ?? "";
const COOKIE = "__Host-bd_session";

test.describe.configure({ mode: "serial" });

let page: Page;
let cdp: CDPSession;
let authenticatorId: string;
const errors: string[] = [];

test.beforeAll(async ({ browser }) => {
  expect(BASE_URL, "BASE_URL must be set").not.toBe("");
  expect(SETUP_TOKEN, "SETUP_TOKEN must be set").not.toBe("");
  ({ page, cdp, authenticatorId } = await deviceWithPasskeys(browser, BASE_URL, errors));
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

function nextPost(path: string): Promise<Request> {
  return page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === path,
  );
}

test("a rotated token recovers admin on a new device", async () => {
  await page.goto("/setup");
  await expect(page.getByRole("heading", { name: "Recover admin access" })).toBeVisible();
  await page.getByLabel("Setup token").fill(SETUP_TOKEN);
  await page.getByLabel("Display name").fill("Ada");
  const options = nextPost("/setup/options");
  const register = nextPost("/setup/register");
  await page.getByRole("button", { name: "Recover admin passkey" }).click();

  // Both steps carry the page's origin, which the browser sets, not app.js.
  for (const request of [options, register]) {
    expect((await (await request).allHeaders()).origin).toBe(new URL(BASE_URL).origin);
  }
  await expect(page).toHaveURL("/");
  await expect(page.getByText("Signed in as Ada (admin).")).toBeVisible();
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  expect(credentials.map(({ isResidentCredential }) => isResidentCredential)).toEqual([true]);
  const cookie = (await page.context().cookies()).find(({ name }) => name === COOKIE);
  expect(cookie).toMatchObject({ path: "/", httpOnly: true, secure: true, sameSite: "Lax" });
});

test("the audit log shows the recovery, and setup is closed again", async () => {
  await page.goto("/admin/audit");
  const latest = page.getByRole("row").nth(1);
  await expect(latest.getByRole("cell").nth(1)).toHaveText("setup token");
  await expect(latest.getByRole("cell").nth(2)).toHaveText("recovered admin access for Ada");

  expect((await page.request.get("/setup")).status()).toBe(404);
});
