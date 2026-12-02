import { defineConfig, devices } from "@playwright/test";

/**
 * F2-J2 — critério de pronto da F2 em navegador real, ponta a ponta e LOCAL.
 *
 * Pilha de verdade, nada simulado no app:
 *   1. `e2e/stubs/f2-stack.mjs`: base de CNPJ falsa (stub da F1), `serasa-simulador`
 *      (CREDIT_PROVIDER=simulador), `bcb-sgs-simulador` (INDEX_RATES_PROVIDER=simulador), empresas de
 *      teste pelo seed do projeto e o backend local (`node dist`, NODE_ENV=development) contra o banco
 *      descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL, com toda saída
 *      para fora da máquina recusada;
 *   2. build do app apontando para esse backend, servido por `vite preview` em localhost.
 * No navegador, todo pedido a host que não seja local é abortado pelo próprio teste.
 *
 *   npm run e2e:f2        (= playwright test -c playwright.f2.config.ts)
 *
 * Pré-requisitos (evidencias/F02/J2/README.md): banco migrado e `npm --prefix backend run build`.
 * E2E_F2_REUSE=1 reaproveita uma pilha e um `vite preview` já de pé (só para depurar).
 */
const appPort = 4187;
const apiPort = 3401;
const outDir = "node_modules/.cache/dz23-f2-dist";
const reuse = process.env.E2E_F2_REUSE === "1";

process.env.E2E_F2 = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /f2-(orcamento-venda-receber|contrato-recorrente|importacao|acesso-vendedor)\.spec\.ts$/u,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: "playwright-report/f2", open: "never" }]],
  outputDir: "test-results/f2",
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
      command: "node e2e/stubs/f2-stack.mjs",
      url: `http://127.0.0.1:${apiPort}/api/health`,
      reuseExistingServer: reuse,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host localhost --port ${appPort} --strictPort`,
      url: `http://localhost:${appPort}`,
      env: { VITE_API_URL: `http://localhost:${apiPort}`, VITE_API_MODE: "api" },
      reuseExistingServer: reuse,
      timeout: 600_000,
    },
  ],
});
