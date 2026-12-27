import { defineConfig, devices } from "@playwright/test";

/**
 * F3-J2 — critério de pronto da F3 em navegador real, ponta a ponta e LOCAL.
 *
 * Pilha de verdade, nada simulado no app:
 *   1. `e2e/stubs/f3-stack.mjs`: simuladores do backend (Open Finance, Pix do BCB, parceiro de cobrança e
 *      lote, Stripe Checkout do cartão, mensagens da régua) com OPEN_FINANCE_PROVIDER, PAYMENT_PIX_PROVIDER,
 *      PAYMENT_BOLETO_PROVIDER, PAYMENT_BATCH_PROVIDER, PAYMENT_CARD_PROVIDER e SMS_PROVIDER = simulador; empresas
 *      de teste pelo seed do projeto; o backend local (`node dist`, NODE_ENV=development) contra o banco
 *      descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL, com toda saída para fora da
 *      máquina recusada; a porta do app (localhost:4188) que serve o app e repassa `/api` ao backend; e a porta de
 *      controle (worker do financeiro com o relógio fixo/adiantado só nele, ações "do outro lado" nos simuladores);
 *   2. build do app apontando para esse backend, servido por `vite preview` em localhost:4189 (atrás da porta do app).
 * No navegador, todo pedido a host que não seja local é abortado pelo próprio teste.
 *
 *   npm run e2e:f3        (= playwright test -c playwright.f3.config.ts)
 *
 * Pré-requisitos (evidencias/F03/J2/README.md): banco migrado e `npm --prefix backend run build`.
 * E2E_F3_REUSE=1 reaproveita uma pilha e um `vite preview` já de pé (só para depurar).
 */
const appPort = 4188;
const previewPort = 4189;
const apiPort = 3402;
const outDir = "node_modules/.cache/dz23-f3-dist";
const reuse = process.env.E2E_F3_REUSE === "1";

process.env.E2E_F3 = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /f3-(dre-fluxo-saldo|conciliacao-estorno|cobranca-baixa|cobranca-em-conferencia|lote-alcada|acesso|migracao-legado)\.spec\.ts$/u,
  timeout: 420_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: "playwright-report/f3", open: "never" }]],
  outputDir: "test-results/f3",
  use: {
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    baseURL: `http://localhost:${appPort}`,
    headless: true,
    // O traço é gravado pelo próprio teste depois do login (a senha não entra nele).
    trace: "off",
    screenshot: "only-on-failure",
    video: "on",
    serviceWorkers: "block",
    actionTimeout: 30_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    // 390 px de largura (Pixel 7 tem 412): o critério de pronto pede 390.
    { name: "mobile-chromium", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: [
    {
      command: "node e2e/stubs/f3-stack.mjs",
      url: `http://127.0.0.1:${apiPort}/api/health`,
      reuseExistingServer: reuse,
      timeout: 300_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host localhost --port ${previewPort} --strictPort`,
      url: `http://localhost:${appPort}`,
      env: { VITE_API_URL: `http://localhost:${apiPort}`, VITE_API_MODE: "api" },
      reuseExistingServer: reuse,
      timeout: 600_000,
    },
  ],
});
