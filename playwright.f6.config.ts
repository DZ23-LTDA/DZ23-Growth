import { defineConfig, devices } from "@playwright/test";

/**
 * F6-J2 — critério de pronto da F6 (relatórios e BI) em navegador real, ponta a ponta e LOCAL.
 *
 * Pilha de verdade (`e2e/stubs/f6-stack.mjs`): o servidor compilado (`backend/dist`) contra o banco descartável de DATABASE_URL /
 * DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL (dz23_f6_* ou *_e2e), com o relógio FIXO do plano (2026-12-21T11:00Z), e o app
 * servido por `vite preview` atrás da porta do app. Só o provedor de e-mail é simulado (mensagens na 4660,
 * REPORTS_EMAIL_PROVIDER=simulador); a prova com provedor real é BLOCKED_BY_EXTERNAL_DEPENDENCY (PEND-91). Nenhuma rota é simulada
 * no navegador, e pedido a host que não seja local é abortado pelo próprio teste.
 *
 *   npm run e2e:f6        (= playwright test -c playwright.f6.config.ts)
 *
 * Pré-requisitos (evidencias/F06/J2/README.md): banco descartável migrado e `npm --prefix backend run build`.
 * E2E_F6_REUSE=1 reaproveita uma pilha já de pé (só para depurar). E2E_F6_OUTPUT muda a pasta de vídeo e traço; E2E_F6_EVIDENCE
 * recebe as fotos.
 */
const appPort = 4206;
const previewPort = 4207;
const apiPort = 3406;
const outDir = "node_modules/.cache/dz23-f6-dist";
const reuse = process.env.E2E_F6_REUSE === "1";
const output = process.env.E2E_F6_OUTPUT ?? "test-results/f6";

process.env.E2E_F6 = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /f6-[a-z0-9-]+\.spec\.ts$/u,
  timeout: 600_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: `${output}-relatorio`, open: "never" }], ["json", { outputFile: `${output}-relatorio.json` }]],
  outputDir: output,
  use: {
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    baseURL: `http://localhost:${appPort}`,
    headless: true,
    // O traço é gravado pelo próprio teste depois do login (senha nunca entra nele; `closePeople` confere).
    trace: "off",
    screenshot: "only-on-failure",
    // Cada pessoa tem o próprio contexto: `openPerson` grava o vídeo dela.
    video: "off",
    serviceWorkers: "block",
    acceptDownloads: true,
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
      command: "node e2e/stubs/f6-stack.mjs",
      url: `http://127.0.0.1:${apiPort}/api/health`,
      reuseExistingServer: reuse,
      timeout: 420_000,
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
