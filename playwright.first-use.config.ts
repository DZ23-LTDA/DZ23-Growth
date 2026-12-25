import { defineConfig, devices } from "@playwright/test";

/**
 * F1-J2 — primeiro uso sem treinamento, ponta a ponta e LOCAL.
 *
 * Pilha de verdade, nada simulado no app:
 *   1. `e2e/stubs/first-use-stack.mjs`: backend local (`node dist`, NODE_ENV=development) contra o
 *      banco descartável indicado em DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL,
 *      com os provedores externos do cadastro falsos e locais (CNPJ, Stripe, Resend) e toda saída
 *      para fora da máquina recusada;
 *   2. build do app apontando para esse backend, servido por `vite preview` em localhost.
 * No navegador, todo pedido a host que não seja local é abortado pelo próprio teste.
 *
 *   npx playwright test -c playwright.first-use.config.ts
 *
 * Pré-requisitos (ver evidencias/F01/J2/README.md): banco migrado com os planos de cobrança,
 * `npm --prefix backend run build` e `openssl` no PATH (ou E2E_OPENSSL).
 */
const appPort = 4185;
const apiPort = 3399;
const outDir = "node_modules/.cache/dz23-j2-dist";

process.env.E2E_FIRST_USE = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /first-use(-recargas)?\.spec\.ts$/u,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  outputDir: "test-results/first-use",
  use: {
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    baseURL: `http://localhost:${appPort}`,
    headless: true,
    // O traço é gravado pelo próprio teste em partes, sem os passos que digitam a senha.
    trace: "off",
    screenshot: "only-on-failure",
    video: "on",
    serviceWorkers: "block",
    actionTimeout: 30_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"] } },
  ],
  webServer: [
    {
      command: "node e2e/stubs/first-use-stack.mjs",
      url: `http://127.0.0.1:${apiPort}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host localhost --port ${appPort} --strictPort`,
      url: `http://localhost:${appPort}`,
      env: { VITE_API_URL: `http://localhost:${apiPort}`, VITE_API_MODE: "api" },
      reuseExistingServer: false,
      timeout: 600_000,
    },
  ],
});
