import { expect, test, type Browser, type Route } from "@playwright/test";
import { opcoesDeContextoDaBarreira } from "./helpers/alvo-explicito";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * F1-I4 (A07) — shell pronto, com o acesso efetivo carregado, em menos de 2 s.
 *
 * Roda só pelo `playwright.performance.config.ts`: build de produção local servido pelo
 * `vite preview`, API simulada pelo `page.route` (nada sai da máquina). Ambiente de referência
 * da rubrica: dono da empresa A, cache frio (contexto novo a cada carga), rede sem limite e CPU
 * 4× mais lenta. Mede de `navigationStart` (origem do `performance.now()`) até
 * `body[data-shell-ready="true"]` em `/dashboard` e em 3 rotas de módulo; p95 de 10 cargas < 2 000 ms.
 *
 * `E2E_PERF_ROUNDS` muda o número de cargas; `E2E_PERF_RESULT` grava os números em JSON.
 */

const enabled = process.env.E2E_PERF_SHELL === "1";
const apiUrl = process.env.E2E_PERF_API_URL ?? "";
const rounds = Number(process.env.E2E_PERF_ROUNDS ?? 10);
const META_MS = 2_000;
const ROTAS = ["/dashboard", "/dashboard/contatos", "/dashboard/financeiro", "/dashboard/vendas"];

const COMPANY_A = { id: "empresa-a", name: "Empresa A Teste" };
const SESSION_ID = "sessao-perf-a";

const ownerAccess = {
  profileId: "preset-dono",
  profileName: "Dono",
  isOwner: true,
  grants: [
    "customers", "products", "sales", "purchases", "inventory", "pos", "finance_receivables",
    "finance_payables", "bank_accounts", "fiscal", "reports", "inbox", "tasks", "calendar",
    "documents", "contracts", "sofia", "settings", "users", "audit",
  ].map((resource) => ({ resource, actions: ["view", "create", "edit", "delete", "approve"], ownOnly: false })),
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

/** Corpo do `/api/auth/me` como o servidor devolve depois da C5: acesso junto, numa chamada só. */
const meBody = {
  success: true,
  data: {
    sessionId: SESSION_ID,
    effectiveRole: "tenant_owner",
    user: { userId: "dono-a", email: "dono.a@teste.local", name: "Dono A", status: "active" },
    tenant: { tenantId: "tenant-a" },
    companies: [{ id: COMPANY_A.id, companyId: COMPANY_A.id, tenantId: "tenant-a", name: COMPANY_A.name, businessBranch: "comercio", role: "company_owner" }],
    activeCompanyId: COMPANY_A.id,
    memberships: { tenantRole: "tenant_owner", companyRole: "company_owner", status: "active", roles: ["tenant_owner"] },
    permissions: [],
    access: ownerAccess,
    onboardingRequired: false,
    nextRoute: null,
  },
};

/**
 * Primeiro acesso deste navegador: só o id da sessão; o token vem do `/api/auth/refresh` simulado.
 * As cargas medidas usam o que o próprio app salva depois desse primeiro acesso (como quem volta
 * ao DZ23 já logado): cache HTTP frio, mas sessão no `localStorage`.
 */
const primeiraSessao = JSON.stringify({ state: { sessionId: SESSION_ID, selectedCompanyId: COMPANY_A.id }, version: 3 });

function percentil(valores: number[], p: number): number {
  const ordenados = [...valores].sort((a, b) => a - b);
  return ordenados[Math.min(ordenados.length - 1, Math.ceil((p / 100) * ordenados.length) - 1)];
}

async function responderApi(route: Route, contagem: Map<string, number>) {
  const url = new URL(route.request().url());
  // Pedido com credenciais: o CORS precisa ecoar a origem (não vale "*").
  const cors = {
    "access-control-allow-origin": route.request().headers().origin ?? "*",
    "access-control-allow-credentials": "true",
  };
  if (route.request().method() !== "OPTIONS") contagem.set(url.pathname, (contagem.get(url.pathname) ?? 0) + 1);
  const json = (status: number, body: unknown) =>
    route.fulfill({ status, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
  if (route.request().method() === "OPTIONS") {
    return route.fulfill({
      status: 204,
      headers: {
        ...cors,
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE",
        "access-control-allow-headers": route.request().headers()["access-control-request-headers"] ?? "*",
      },
    });
  }
  if (url.pathname === "/api/auth/refresh") {
    return json(200, {
      success: true,
      data: { accessToken: "token-perf", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), sessionId: SESSION_ID, onboardingRequired: false, nextRoute: null },
    });
  }
  if (url.pathname === "/api/auth/me") return json(200, meBody);
  // Demais telas: lista vazia. O shell não depende delas para ficar pronto.
  return json(200, { success: true, data: [] });
}

async function medirCarga(browser: Browser, rota: string, persistedAuth: string) {
  const context = await browser.newContext({ ...opcoesDeContextoDaBarreira(), serviceWorkers: "block" });
  const page = await context.newPage();
  const contagem = new Map<string, number>();
  const externos: string[] = [];
  // Barreira: só o próprio preview (127.0.0.1) e a API simulada. Qualquer outro host é cortado.
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (apiUrl && url.origin === new URL(apiUrl).origin) return responderApi(route, contagem);
    if (url.hostname === "127.0.0.1" || url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    externos.push(url.origin);
    return route.abort();
  });
  await page.addInitScript((auth: string) => {
    localStorage.setItem("dz23.auth", auth);
    const w = window as Window & { __shellReadyAt?: number };
    new MutationObserver(() => {
      if (w.__shellReadyAt === undefined && document.body?.dataset.shellReady === "true") w.__shellReadyAt = performance.now();
    }).observe(document, { attributes: true, subtree: true, attributeFilter: ["data-shell-ready"] });
  }, persistedAuth);

  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  await page.goto(rota, { waitUntil: "commit" });
  await expect(page.locator('body[data-shell-ready="true"]')).toBeAttached({ timeout: 30_000 });
  // Quantos /me terminaram ANTES do shell ficar pronto: o acesso tem de vir no primeiro, sem
  // chamada própria nem segundo /me no caminho crítico.
  const { ms, meAntesDoPronto, refreshAteMe } = await page.evaluate(() => {
    const pronto = (window as Window & { __shellReadyAt?: number }).__shellReadyAt ?? Number.NaN;
    const me = performance
      .getEntriesByType("resource")
      .filter((entrada) => new URL(entrada.name).pathname === "/api/auth/me")
      .filter((entrada) => (entrada as PerformanceResourceTiming).responseEnd <= pronto);
    // Intervalo entre o fim do refresh e a saída do /me: mostra se algum render ficou no meio.
    const recurso = (caminho: string) =>
      performance.getEntriesByType("resource").find((entrada) => new URL(entrada.name).pathname === caminho) as PerformanceResourceTiming | undefined;
    const refresh = recurso("/api/auth/refresh");
    const primeiroMe = recurso("/api/auth/me");
    const refreshAteMe = refresh && primeiroMe ? primeiroMe.startTime - refresh.responseEnd : Number.NaN;
    return { ms: pronto, meAntesDoPronto: me.length, refreshAteMe };
  });
  const caminho = new URL(page.url()).pathname;
  const sessaoSalva = await page.evaluate(() => localStorage.getItem("dz23.auth"));
  await context.close();
  return { ms, caminho, sessaoSalva, meAntesDoPronto, refreshAteMe: Math.round(refreshAteMe), chamadasMe: contagem.get("/api/auth/me") ?? 0, externos };
}

test.describe("F1-I4 shell pronto em menos de 2 s (build local, /me simulado)", () => {
  test.skip(!enabled || !apiUrl, "Rode com: npx playwright test -c playwright.performance.config.ts");

  test("p95 de 10 cargas frias até data-shell-ready < 2 000 ms em /dashboard e 3 módulos", async ({ browser }) => {
    const preparo = await medirCarga(browser, "/dashboard", primeiraSessao);
    expect(preparo.sessaoSalva, "o app salva a sessão depois do primeiro acesso").toBeTruthy();
    const sessaoSalva = preparo.sessaoSalva as string;
    const resultado: Record<string, { cargas: number[]; totalMe: number[]; refreshAteMe: number[]; p50: number; p95: number; max: number }> = {};
    for (const rota of ROTAS) {
      const cargas: number[] = [];
      const totalMe: number[] = [];
      const refreshAteMe: number[] = [];
      for (let i = 0; i < rounds; i += 1) {
        const carga = await medirCarga(browser, rota, sessaoSalva);
        expect(carga.caminho, `a rota ${rota} não pode cair em login/onboarding`).toBe(rota);
        expect(carga.meAntesDoPronto, "o acesso chega no mesmo /me: uma chamada só até o shell ficar pronto").toBe(1);
        totalMe.push(carga.chamadasMe);
        refreshAteMe.push(carga.refreshAteMe);
        expect(carga.externos, "nenhum pedido sai para fora da máquina").toEqual([]);
        expect(Number.isFinite(carga.ms)).toBe(true);
        cargas.push(Math.round(carga.ms));
      }
      resultado[rota] = { cargas, totalMe, refreshAteMe, p50: percentil(cargas, 50), p95: percentil(cargas, 95), max: Math.max(...cargas) };
      console.log(`${rota.padEnd(24)} p50=${resultado[rota].p50} ms  p95=${resultado[rota].p95} ms  max=${resultado[rota].max} ms  cargas=${cargas.join(",")}  /me por carga=${totalMe.join(",")}  refresh→/me ms=${refreshAteMe.join(",")}`);
    }
    if (process.env.E2E_PERF_RESULT) {
      mkdirSync(dirname(process.env.E2E_PERF_RESULT), { recursive: true });
      writeFileSync(process.env.E2E_PERF_RESULT, JSON.stringify({ metaMs: META_MS, cpuThrottling: 4, rounds, resultado }, null, 2));
    }
    for (const rota of ROTAS) {
      expect(resultado[rota].p95, `p95 de ${rota}`).toBeLessThan(META_MS);
    }
  });
});
