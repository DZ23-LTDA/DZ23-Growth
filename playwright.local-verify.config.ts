import { defineConfig, devices } from "@playwright/test";

// Verificação local: o build de dist/ é servido em 127.0.0.1:8443 e o Chromium
// resolve app.dz23.com.br para lá. A Origin continua sendo a real, então a API
// de produção aceita o login; só o HTML/JS vem do build local.
export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  outputDir: "/home/ubuntu/dz23-mission/verify/test-results",
  use: {
    // The product is Brazilian; auditing it in a browser defaulting to en-US
    // reports date fields as mm/dd/yyyy, which is the harness talking, not
    // the product. Locale and timezone are part of the environment under test.
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    baseURL: "https://app.dz23.com.br",
    headless: true,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
    trace: "off",
    screenshot: "only-on-failure",
    video: "off",
    serviceWorkers: "block",
    launchOptions: {
      args: ["--host-resolver-rules=MAP app.dz23.com.br 127.0.0.1:8443"],
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
