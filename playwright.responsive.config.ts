import { defineConfig, devices } from "@playwright/test";

/**
 * F1-I3 — 390 px sem rolagem horizontal, no build de produção local.
 *
 * Mesmo molde do `playwright.a11y.config.ts` (I2): build próprio fora de `dist/` (em
 * `node_modules/.cache`), `vite preview` em 127.0.0.1 e a API apontada para um endereço local que
 * nunca responde de verdade — toda chamada é atendida pelo `page.route` do teste (dono e vendedor
 * da empresa A, ramos comércio e serviços). Qualquer host que não seja 127.0.0.1 é cortado.
 *
 * Os dois projetos rodam com o viewport forçado em 390×844: `mobile-chromium` (Pixel 7, toque e
 * agente de celular) e `chromium` (desktop com a janela estreita).
 *
 *   npx playwright test -c playwright.responsive.config.ts
 */
const port = 4185;
const outDir = "node_modules/.cache/dz23-responsive-dist";
export const RESPONSIVE_API_URL = "http://127.0.0.1:59985";
const VIEWPORT_390 = { width: 390, height: 844 };

process.env.E2E_RESPONSIVE = "1";
process.env.E2E_RESPONSIVE_API_URL = RESPONSIVE_API_URL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /responsive-390\.spec\.ts$/u,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  outputDir: "test-results/responsive",
  use: {
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    trace: "off",
    screenshot: "off",
    video: "off",
    serviceWorkers: "block",
  },
  projects: [
    { name: "mobile-chromium", use: { ...devices["Pixel 7"], viewport: VIEWPORT_390 } },
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: VIEWPORT_390 } },
  ],
  webServer: {
    command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    env: { VITE_API_URL: RESPONSIVE_API_URL, VITE_API_MODE: "api" },
    reuseExistingServer: false,
    timeout: 600_000,
  },
});
