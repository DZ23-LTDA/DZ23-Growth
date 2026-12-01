import { defineConfig, devices } from "@playwright/test";

/**
 * F1-J1 — links do menu e nenhuma rota em branco, no build de produção local.
 *
 * Mesmo molde do `playwright.a11y.config.ts` (I2) e do `playwright.responsive.config.ts` (I3):
 * build próprio fora de `dist/` (em `node_modules/.cache`), `vite preview` em 127.0.0.1 e a API
 * apontada para um endereço local que nunca responde de verdade — toda chamada é atendida pelo
 * `page.route` do teste (dono, vendedor e contador da empresa A, nos quatro ramos). Qualquer host
 * que não seja 127.0.0.1 é cortado.
 *
 * Dois projetos: `chromium` (desktop, 1280 px, menu lateral) e `mobile-chromium` (Pixel 7 com o
 * viewport forçado em 390×844: barra de atalhos e gaveta "Mais").
 *
 *   npx playwright test -c playwright.menu-links.config.ts
 */
const port = 4186;
const outDir = "node_modules/.cache/dz23-menu-links-dist";
export const MENU_LINKS_API_URL = "http://127.0.0.1:59986";

process.env.E2E_MENU_LINKS = "1";
process.env.E2E_MENU_LINKS_API_URL = MENU_LINKS_API_URL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /menu-links\.spec\.ts$/u,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  outputDir: "test-results/menu-links",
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
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: {
    command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    env: { VITE_API_URL: MENU_LINKS_API_URL, VITE_API_MODE: "api" },
    reuseExistingServer: false,
    timeout: 600_000,
  },
});
