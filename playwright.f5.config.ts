import { defineConfig, devices } from "@playwright/test";

/**
 * F5-J2 — critério de pronto da F5 (compras, estoque, caixa, OS e agenda) em navegador real, ponta a ponta e LOCAL.
 *
 * Pilha de verdade, nada simulado no app (`e2e/stubs/f5-stack.mjs`):
 *   1. simuladores do backend — open_notas_br na 4680 (OPEN_NOTAS_BR_MODE=simulador, o emissor padrão, DEC-69), Focus NFe na
 *      4670 (a reserva) e a maquininha TEF na 4690 (TEF_PROVIDER=simulador) —, stubs da F1, catálogo tributário e tabelas
 *      fiscais pelos scripts do projeto, armazenamento local (MinIO desta execução), o backend local (`node dist`,
 *      NODE_ENV=development) contra o banco descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL, com
 *      toda saída para fora da máquina recusada; a porta do app (localhost:4196) que serve o app e repassa `/api`; e a porta de
 *      controle (empresa nova por spec, workers com o relógio fixo, nota de entrada SINTÉTICA, leitura no banco com o escopo da
 *      empresa, conferência de segredos e de dado de cartão nos logs);
 *   2. build do app apontando para esse backend, servido por `vite preview` em localhost:4197 (atrás da porta do app).
 * No navegador, todo pedido a host que não seja local é abortado pelo próprio teste.
 *
 * Relógio: o navegador e a API usam o relógio real (como na F3/F4-J2); o relógio FIXO vale nos workers (`relogio-falso.mjs`,
 * E2E_FAKE_NOW): alerta de validade às 12:00 do dia (a rotina só roda depois das 06:00) e a reconsulta do TEF 2 minutos depois.
 *
 *   npm run e2e:f5        (= playwright test -c playwright.f5.config.ts)
 *
 * Pré-requisitos (evidencias/F05/J2/README.md): banco descartável migrado e `npm --prefix backend run build`.
 * E2E_F5_REUSE=1 reaproveita uma pilha e um `vite preview` já de pé (só para depurar). E2E_F5_OUTPUT muda a pasta do vídeo e
 * do traço (a evidência oficial vai para evidencias/F05/J2).
 */
const appPort = 4196;
const previewPort = 4197;
const apiPort = 3405;
const outDir = "node_modules/.cache/dz23-f5-dist";
const reuse = process.env.E2E_F5_REUSE === "1";
const output = process.env.E2E_F5_OUTPUT ?? "test-results/f5";

process.env.E2E_F5 = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /f5-(compra-recebimento-xml-pagar|venda-pdv-estoque-financeiro-fiscal|pdv-offline-sem-duplicar|os-agenda-cobranca-nota|estoque-lote-inventario-custo|acesso|sessao-encerrada)\.spec\.ts$/u,
  timeout: 900_000,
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
    // O traço é gravado pelo próprio teste depois do login e da configuração com segredos (senha, chave, certificado e CSC
    // nunca entram nele; o teste confere, e confere também que nenhuma resposta da API no traço tem dado de cartão).
    trace: "off",
    screenshot: "only-on-failure",
    video: "on",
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
      command: "node e2e/stubs/f5-stack.mjs",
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
