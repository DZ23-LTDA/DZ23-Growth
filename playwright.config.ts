import { defineConfig, devices } from "@playwright/test";
import { alvoDoE2E } from "./scripts/lib/alvo-e2e.mjs";
import { argsSemRedeExterna } from "./scripts/lib/barreira-rede.mjs";

const localPort = parseLocalPort(process.env.E2E_LOCAL_PORT);
const localOrigin = `http://127.0.0.1:${localPort}`;
const outDir = "node_modules/.cache/dz23-e2e-dist";

/**
 * F1-FIX10 — nenhum portão local pede nada a produção.
 *
 * Sem VITE_API_URL explícito (com ou sem E2E_BASE_URL):
 *   - a API é um loopback que ninguém atende; sem E2E_BASE_URL o app é construído com ela e servido
 *     por `vite preview` local, e os specs locais simulam a API com `page.route` (a URL da API dos
 *     specs vem de `urlDaApiDoE2E()`, o mesmo endereço);
 *   - barreira de rede: navegador e `request` saem por um "proxy" que é um ralo em 127.0.0.1
 *     (e2e/barreira-rede.global-setup.ts) — host fora do loopback é recusado na máquina (o host do
 *     app escolhido em E2E_BASE_URL passa direto); no Chromium, além disso, nenhum outro nome resolve;
 *   - specs que dependem da API de produção pulam com o motivo (e2e/helpers/alvo-explicito.ts).
 * Com VITE_API_URL explícito, tudo como antes: o usuário escolheu para onde apontar.
 *
 * FIX10b: o alvo é recalculado do ambiente em cada processo (runner e workers); nada é gravado em
 * process.env, e um marcador herdado não desliga a barreira.
 */
const alvo = alvoDoE2E(process.env);
const chromiumSemRedeExterna = alvo.explicito
  ? {}
  : { launchOptions: { args: argsSemRedeExterna(alvo.hostsLiberados) } };

/**
 * DZ23 — Playwright smoke configuration.
 *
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
  globalSetup: "./e2e/barreira-rede.global-setup.ts",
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
    proxy: alvo.proxy,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], ...chromiumSemRedeExterna } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"], ...chromiumSemRedeExterna } },
    { name: "tablet-chromium", use: { ...devices["Galaxy Tab S9"], ...chromiumSemRedeExterna } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host 127.0.0.1 --port ${localPort} --strictPort`,
        url: localOrigin,
        env: { VITE_API_URL: alvo.apiUrl, VITE_API_MODE: "api" },
        reuseExistingServer: false,
        timeout: 600_000,
      },
});

function parseLocalPort(value: string | undefined): number {
  const port = value ? Number(value) : 4173;
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error("E2E_LOCAL_PORT must be an integer between 1024 and 65535.");
  }
  return port;
}
