// The browser smoke test (SPEC.md §5 "Browser"). Run it with `npm run test:browser`, which
// starts a fresh container and runs Chromium from the pinned Playwright image.
import { defineConfig, devices } from "@playwright/test";

// On a failure Playwright writes an accessibility snapshot of the page to
// error-context.md, copying input values, including the setup token. Set here
// rather than in the script, so it holds however the tests are run.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";

export default defineConfig({
  testDir: ".",
  // scripts/browser-test.sh runs the smoke pass, then recreates the container with a new
  // SETUP_TOKEN and runs the recovery pass, which needs the league the first one set up.
  testMatch: process.env.BROWSER_PASS === "recovery" ? "recovery.spec.ts" : "smoke.spec.ts",
  outputDir: "../../test-results/browser",
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: process.env.BASE_URL,
    // Traces would record the setup token from the form and the request body.
    trace: "off",
    video: "off",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
