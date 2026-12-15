import { defineConfig, devices } from "@playwright/test";

// A smoke test of a WebX stack that is already running (README.md). It starts nothing: `docker compose up` does that.
// The specs run one after the other, in the order of their names: the second signs a workspace up and the next ones use it.
// No retry: a spec that fails after its sign-up has used the workspace, and Studio counts sign-ups and sign-ins (10 from one
// address in 10 minutes), so a second try would only hide what went wrong first.
export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    // Unset: the Chromium that `npx playwright install chromium` fetches. "msedge" or "chrome" use the browser installed on
    // the machine, which downloads nothing.
    channel: process.env.SMOKE_BROWSER_CHANNEL || undefined,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
