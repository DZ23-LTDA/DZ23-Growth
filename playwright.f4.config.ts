import { defineConfig, devices } from "@playwright/test";

import { defaultReceivedIssuedAt } from "./e2e/helpers/f4-recebidas-data";

/**
 * F4-J2 — critério de pronto da F4 (notas fiscais e Reforma) em navegador real, ponta a ponta e LOCAL. A M9 reaproveita
 * esta configuração (acrescenta os specs dela em `testMatch` e as empresas em `F4_SPECS` da pilha).
 *
 * Pilha de verdade, nada simulado no app:
 *   1. `e2e/stubs/f4-stack.mjs`: simuladores fiscais do backend — Focus NFe na 4670 (FISCAL_SIMULATOR=on, a reserva) e
 *      open_notas_br na 4680 (OPEN_NOTAS_BR_MODE=simulador, o emissor padrão, DEC-69) —, stubs da F1, catálogo tributário e
 *      tabelas fiscais carregados pelos scripts do projeto, empresas de teste pelo seed do projeto (uma por spec e projeto,
 *      com CNPJ e certificado A1 SINTÉTICOS desta execução), o backend local (`node dist`, NODE_ENV=development) contra o
 *      banco descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL, com toda saída para fora da
 *      máquina recusada; a porta do app (localhost:4198) que serve o app e repassa `/api`; e a porta de controle (worker
 *      fiscal e do financeiro com o relógio fixo/adiantado só nele, regra de teste do simulador por referência, contagem
 *      do que chegou ao emissor, leitura no banco com o escopo da empresa);
 *   2. build do app apontando para esse backend, servido por `vite preview` em localhost:4199 (atrás da porta do app).
 * No navegador, todo pedido a host que não seja local é abortado pelo próprio teste.
 *
 * Relógio: o navegador e a API usam o relógio real (como na F3-J2); o relógio fixo vale no processo do worker fiscal
 * (`relogio-falso.mjs`, E2E_FAKE_NOW), que é onde a nota das 23h30 de 31/12/2026 é emitida (passo 5).
 *
 *   npm run e2e:f4        (= playwright test -c playwright.f4.config.ts)
 *
 * Pré-requisitos (evidencias/F04/J2/README.md): banco descartável migrado e `npm --prefix backend run build`.
 * E2E_F4_REUSE=1 reaproveita uma pilha e um `vite preview` já de pé (só para depurar).
 */
const appPort = 4198;
const previewPort = 4199;
const apiPort = 3404;
const outDir = "node_modules/.cache/dz23-f4-dist";
const reuse = process.env.E2E_F4_REUSE === "1";

process.env.E2E_F4 = "1";
// F5-J2B-FIX: emissão das notas recebidas do simulador = ontem (relógio real), para o prazo legal da ciência (10 dias) nunca
// vencer com o passar do tempo. Sem reuso, os workers e a pilha (subida depois, pelo webServer) herdam o valor; o spec de recebidas
// calcula as datas a partir dele. JUNCAO-O11 (TRIAGEM-J2BE T7): em modo de reuso (E2E_F4_REUSE=1) a pilha já está de pé e NÃO herda
// nada daqui: ela precisa ter sido subida com a MESMA variável, exportada também aqui (senão a nota gravada e o prazo calculado
// caem em datas diferentes). Sem ela, falha já na configuração.
if (reuse && !process.env.SIMULADOR_RECEBIDOS_EMISSAO) {
  throw new Error("E2E_F4_REUSE=1: exporte SIMULADOR_RECEBIDOS_EMISSAO (o mesmo valor da pilha já de pé; veja e2e/helpers/f4-recebidas-data.ts).");
}
process.env.SIMULADOR_RECEBIDOS_EMISSAO ||= defaultReceivedIssuedAt();

export default defineConfig({
  testDir: "./e2e",
  testMatch: /f4-(venda-nota-cancelamento|idempotencia-incerteza|nfse-dois-municipios|recebidas-manifestacao|reforma-cenarios|acesso-segredos|transporte-cte-mdfe|nfcom-nfgas-dce|modelos-sem-motor)\.spec\.ts$/u,
  timeout: 600_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: "playwright-report/f4", open: "never" }]],
  outputDir: "test-results/f4",
  use: {
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    baseURL: `http://localhost:${appPort}`,
    headless: true,
    // O traço é gravado pelo próprio teste depois do login e da configuração com segredos (senha, chave, certificado e
    // CSC nunca entram nele; o teste confere).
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
      command: "node e2e/stubs/f4-stack.mjs",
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
