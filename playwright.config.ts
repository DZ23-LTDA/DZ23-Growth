import { defineConfig, devices } from "@playwright/test";

const localPort = parseLocalPort(process.env.E2E_LOCAL_PORT);
const localOrigin = `http://127.0.0.1:${localPort}`;

/**
 * DZ23 — Playwright smoke configuration.
 *
 * Runs a single end-to-end happy path against the Vite dev server.
 * Use `npm run e2e` to execute and `npm run e2e:report` to open the
 * HTML report afterwards.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [
    ["list"],
    ["html", { outputFolder: process.env.PLAYWRIGHT_HTML_OUTPUT_DIR ?? "playwright-report", open: "never" }],
  ],
  use: {
    // The product is Brazilian; auditing it in a browser defaulting to en-US
    // reports date fields as mm/dd/yyyy, which is the harness talking, not
    // the product. Locale and timezone are part of the environment under test.
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    baseURL: process.env.E2E_BASE_URL ?? localOrigin,
    headless: true,
    viewport: { width: 1280, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    serviceWorkers: "block",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"] } },
    { name: "tablet-chromium", use: { ...devices["Galaxy Tab S9"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `npm run dev -- --host=127.0.0.1 --port=${localPort} --strictPort`,
        url: localOrigin,
        reuseExistingServer: false,
        timeout: 120_000,
      },
});

function parseLocalPort(value: string | undefined): number {
  const port = value ? Number(value) : 4173;
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error("E2E_LOCAL_PORT must be an integer between 1024 and 65535.");
  }
  return port;
}
