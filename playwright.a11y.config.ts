import { defineConfig, devices } from "@playwright/test";

/**
 * F1-I2 — acessibilidade AA (axe) e navegação por teclado no build de produção local.
 *
 * Gera um build próprio (fora de `dist/`) apontando a API para um endereço local que nunca
 * responde de verdade: toda chamada à API é atendida pelo `page.route` do teste (dono A simulado,
 * ramos comércio e serviços). Qualquer host que não seja 127.0.0.1 é cortado.
 *
 *   npx playwright test -c playwright.a11y.config.ts
 */
const port = 4184;
const outDir = "node_modules/.cache/dz23-a11y-dist";
export const A11Y_API_URL = "http://127.0.0.1:59984";

process.env.E2E_A11Y = "1";
process.env.E2E_A11Y_API_URL = A11Y_API_URL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /(a11y|keyboard)\.spec\.ts$/u,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  outputDir: "test-results/a11y",
  use: {
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    viewport: { width: 1280, height: 900 },
    trace: "off",
    screenshot: "off",
    video: "off",
    serviceWorkers: "block",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  ],
  webServer: {
    command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    env: { VITE_API_URL: A11Y_API_URL, VITE_API_MODE: "api" },
    reuseExistingServer: false,
    timeout: 600_000,
  },
});
