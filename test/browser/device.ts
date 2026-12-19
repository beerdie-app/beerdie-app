// A device for the browser tests: a page in a browser context of its own (its own
// cookies), with a platform authenticator with user verification, as on a phone or
// laptop. Console errors and uncaught exceptions (a CSP violation, a failed request or an
// error in app.js) are pushed to `errors`, which each test expects to stay empty.
import type { Browser } from "@playwright/test";

export async function deviceWithPasskeys(browser: Browser, baseURL: string, errors: string[]) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`${message.location().url}: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`uncaught: ${error.name}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { page, cdp, authenticatorId };
}
