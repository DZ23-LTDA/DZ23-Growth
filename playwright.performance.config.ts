import { defineConfig, devices } from "@playwright/test";

/**
 * F1-I4 — desempenho do shell no build de produção local.
 *
 * Gera um build próprio (fora de `dist/`, para não brigar com o `npm run build`) apontando a API
 * para um endereço local que nunca responde de verdade: todo pedido à API é atendido pelo
 * `page.route` do teste (`/api/auth/refresh` e `/api/auth/me` simulados). Nada sai da máquina.
 *
 *   npx playwright test -c playwright.performance.config.ts
 */
const port = 4183;
const outDir = "node_modules/.cache/dz23-perf-dist";
export const PERF_API_URL = "http://127.0.0.1:59983";

process.env.E2E_PERF_SHELL = "1";
process.env.E2E_PERF_API_URL = PERF_API_URL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /performance-shell\.spec\.ts$/u,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  outputDir: "test-results/performance",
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
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    env: { VITE_API_URL: PERF_API_URL, VITE_API_MODE: "api" },
    reuseExistingServer: false,
    timeout: 600_000,
  },
});
