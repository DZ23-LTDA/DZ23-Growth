import type { BrowserContext, Page, Route } from "@playwright/test";
import { ACCESS_ACTIONS, ACCESS_RESOURCES } from "../../backend/shared/src/access-control";
import type { BusinessBranch } from "../../backend/shared/src/business-branch";
import { missionSetFor } from "../../backend/shared/src/onboarding-missions";
// F5-J2 (triagem T4 da J1): a mesma chave da tela do Caixa, sem cópia à mão (módulo sem importações, lido também pelos scripts).
import { posLastShiftStorageKey } from "../../src/features/pos/storage-keys";
import { F5_TERMINAL_ID, f5FixtureFor } from "./f5-fixtures";
import { F5_SEED_SHIFT_ID } from "./f5-seed";
import { fiscalFixtureFor } from "./fiscal-fixtures";

/**
 * Sessão simulada do dono da empresa A (F1-I2; mesmo molde do `performance-shell.spec.ts` da I4).
 *
 * O app roda do build local (`vite preview`) e toda chamada à API cai no `page.route`: refresh,
 * `/me` com o acesso efetivo e listas vazias para o resto. Qualquer host que não seja 127.0.0.1 é
 * cortado — nada sai da máquina.
 */
/** Os quatro ramos (F1-J1 passou a usar indústria e misto também). */
export type OwnerBranch = BusinessBranch;

/**
 * Tema da página. O `index.html` serve `<html class="dark">` para todo mundo: "escuro" é o app
 * como ele é entregue hoje. "claro" tira a classe do HTML antes de o app rodar, para conferir os
 * tokens do tema claro (que existem em `theme.css`, mas nenhuma tela oferece para a pessoa).
 */
export type PageTheme = "claro" | "escuro";

export const OWNER_SESSION_ID = "sessao-a11y-a";
const COMPANY_A = { id: "empresa-a", name: "Empresa A Teste" };

const ownerAccess = {
  profileId: "preset-dono",
  profileName: "Dono",
  isOwner: true,
  grants: ACCESS_RESOURCES.map((resource) => ({ resource, actions: [...ACCESS_ACTIONS], ownOnly: false })),
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

function meBody(branch: OwnerBranch) {
  return {
    success: true,
    data: {
      sessionId: OWNER_SESSION_ID,
      effectiveRole: "tenant_owner",
      user: { userId: "dono-a", email: "dono.a@teste.local", name: "Dono A", status: "active" },
      tenant: { tenantId: "tenant-a" },
      companies: [{ id: COMPANY_A.id, companyId: COMPANY_A.id, tenantId: "tenant-a", name: COMPANY_A.name, businessBranch: branch, role: "company_owner" }],
      activeCompanyId: COMPANY_A.id,
      memberships: { tenantRole: "tenant_owner", companyRole: "company_owner", status: "active", roles: ["tenant_owner"] },
      // JUNCAO-W6 (F2B): o que o servidor devolve ao dono em relação a dados da empresa.
      permissions: ["company:read", "workspace:data:read", "workspace:data:write"],
      access: ownerAccess,
      onboardingRequired: false,
      nextRoute: null,
    },
  };
}

/** Funil padrão com as etapas que o servidor cria (`CRM_DEFAULT_STAGES`, F2-C7). */
const DEFAULT_PIPELINE = {
  id: "funil-padrao-a", name: "Funil de vendas", isDefault: true, position: 0,
  createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
  stages: [
    ["Novo lead", 1000, "aberta"], ["Qualificado", 3000, "aberta"], ["Proposta", 6000, "aberta"],
    ["Fechado ganho", 10000, "ganha"], ["Perdido", 0, "perdida"],
  ].map(([name, probabilityBp, kind], position) => ({
    id: `etapa-padrao-${position}`, pipelineId: "funil-padrao-a", name, position, probabilityBp, kind,
    createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
  })),
};

/** Token (43 caracteres, formato da E1) e cobrança fictícia da página pública `/cobranca/<token>` (F3-J1). */
export const PUBLIC_CHARGE_TOKEN = "cobranca-publica-de-teste-0123456789-abcdef";
const PUBLIC_CHARGE = {
  companyName: "Empresa A Teste",
  payerFirstName: "Maria",
  description: "Parcela 2/3 · Prestação de serviços",
  amountCents: 40000,
  dueDate: "2026-12-20",
  status: "ativa",
  pixCopiaECola: "00020126580014br.gov.bcb.pix0136a11y-teste-pix-copia-e-cola5204000053039865406400.005802BR5911EmpresaTeste6009SaoPaulo62070503***6304ABCD",
  linhaDigitavel: "23793.38128 60000.000003 00000.000400 1 99990000040000",
  checkoutUrl: null,
};

/**
 * Endpoints que devolvem objeto (e não lista): a tela quebra se receber `[]`. Valores de uma
 * empresa recém-criada: primeira missão feita, caixa fechado, perfil do dono.
 */
const OBJECT_FIXTURES: Record<string, (branch: OwnerBranch) => unknown> = {
  "/api/onboarding/missions": (branch) => {
    const ids = missionSetFor(branch);
    const missions = ids.map((id, index) => ({ id, status: index === 0 ? "feita" : "a_fazer" }));
    return { missions, done: 1, total: missions.length };
  },
  "/api/pos/register/current": () => null,
  // F3 (lote 18): empresa nova — fluxo de caixa sem movimento e conferido com o razão (o app recusa relatório sem corpo).
  "/api/finance/cash-flow": () => ({
    granularity: "mes", from: "2026-12", to: "2026-12", rows: [], partial: false,
    overdue: { inCents: 0, outCents: 0 }, ledgerCheck: { ledgerCashCents: 0, differenceCents: 0 },
  }),
  // F2-J1: a empresa nova já tem o funil padrão (o servidor cria na primeira leitura, F2-C7).
  "/api/crm/pipelines": () => ({ items: [DEFAULT_PIPELINE] }),
  // JUNCAO-W6 (F2B): as listas dizem o que a pessoa pode criar; os botões de Relatórios seguem `capabilities`.
  "/api/reports/definitions": () => ({ items: [], capabilities: { create: true, saveView: true } }),
  "/api/reports/views": () => ({ items: [], capabilities: { create: true, saveView: true } }),
  "/api/profile": () => ({
    name: "Dono A",
    email: "dono.a@teste.local",
    phone: "",
    role: "Dono",
    avatarDataUrl: null,
    language: "pt-BR",
    timezone: "America/Sao_Paulo",
    updatedAt: "2026-12-01T12:00:00.000Z",
  }),
};

/** Serviços externos que o ambiente local não tem: respondem 503 e a tela mostra "não verificado". */
const UNAVAILABLE = new Set(["/api/observability/sofia", "/api/dashboard/summary", "/api/dashboard/insight"]);

/** Responde um pedido à API simulada (exportado na F1-I3 para o `verificar-responsividade.mjs`). */
export async function answerApi(route: Route, branch: OwnerBranch) {
  const request = route.request();
  const url = new URL(request.url());
  const cors = {
    "access-control-allow-origin": request.headers().origin ?? "*",
    "access-control-allow-credentials": "true",
  };
  if (request.method() === "OPTIONS") {
    return route.fulfill({
      status: 204,
      headers: {
        ...cors,
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE",
        "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "*",
      },
    });
  }
  const json = (status: number, body: unknown) =>
    route.fulfill({ status, contentType: "application/json", headers: cors, body: JSON.stringify(body) });
  if (url.pathname === "/api/auth/refresh") {
    return json(200, {
      success: true,
      data: { accessToken: "token-a11y", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), sessionId: OWNER_SESSION_ID, onboardingRequired: false, nextRoute: null },
    });
  }
  if (url.pathname === "/api/auth/me") return json(200, meBody(branch));
  if (UNAVAILABLE.has(url.pathname)) {
    return json(503, { success: false, error: { code: "SERVICE_UNAVAILABLE", message: "Serviço indisponível no ambiente de teste." } });
  }
  // Menu por ramo (decisão de 08/12/2026): `useBranchProfile` lê o ramo das configurações da empresa; sem esta resposta o menu
  // cairia em "ramo não definido" e o teste conferiria o menu errado.
  if (url.pathname === `/api/companies/${COMPANY_A.id}/settings`) {
    return json(200, { success: true, data: { tenantId: "tenant-a", companyId: COMPANY_A.id, businessBranch: branch, branchSource: "manual", businessTimezone: "America/Sao_Paulo" } });
  }
  // F3-J1: página pública da cobrança (sem sessão): boleto com Pix de uma parcela, sem documento nem contato da pessoa.
  if (url.pathname.startsWith("/api/public/charges/")) {
    return json(200, { success: true, data: PUBLIC_CHARGE });
  }
  // F4-J1: a nota fiscal do seed (lista, detalhe) e o que as telas fiscais leem para abrir (modelos, estabelecimento, contadores).
  const fiscal = fiscalFixtureFor(url.pathname, branch);
  if (fiscal !== undefined) return json(200, { success: true, data: fiscal });
  // F5-J1: o seed da F5 (depósito com saldo e custo, pedido de compra, OS, agenda e turno fechado). Só leituras.
  if (request.method() === "GET") {
    const f5 = f5FixtureFor(url.pathname, url.searchParams);
    if (f5 !== undefined) return json(200, { success: true, data: f5 });
  }
  const fixture = OBJECT_FIXTURES[url.pathname];
  if (fixture) return json(200, { success: true, data: fixture(branch) });
  // Demais telas: lista vazia (estado "vazio" real de uma empresa recém-criada).
  return json(200, { success: true, data: [] });
}

/**
 * Prepara o contexto: barreira de rede, API simulada e sessão salva no `localStorage`.
 * Devolve a lista de hosts externos que alguma página tentou alcançar (deve ficar vazia).
 */
export async function prepareOwnerSession(
  context: BrowserContext,
  apiUrl: string,
  branch: OwnerBranch,
  theme: PageTheme = "escuro",
): Promise<string[]> {
  const external: string[] = [];
  const apiOrigin = new URL(apiUrl).origin;
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === apiOrigin) return answerApi(route, branch);
    if (theme === "claro" && url.hostname === "127.0.0.1" && route.request().resourceType() === "document") {
      const response = await route.fetch();
      const html = (await response.text()).replace(/(<html\b[^>]*?)\sclass="dark"/u, "$1");
      return route.fulfill({ response, body: html });
    }
    if (url.hostname === "127.0.0.1" || url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    external.push(url.origin);
    return route.abort();
  });
  const auth = JSON.stringify({ state: { sessionId: OWNER_SESSION_ID, selectedCompanyId: COMPANY_A.id }, version: 3 });
  await context.addInitScript((value: string) => {
    localStorage.setItem("dz23.auth", value);
  }, auth);
  // F5-J1: o Caixa lembra, neste aparelho, o último turno de cada terminal; o do seed (já fechado) aparece nas abas Vendas do turno e Turno.
  await context.addInitScript(([key, shiftId]: string[]) => {
    localStorage.setItem(key, shiftId);
  }, [posLastShiftStorageKey(COMPANY_A.id, F5_TERMINAL_ID), F5_SEED_SHIFT_ID]);
  return external;
}

/** Abre a rota e espera o shell (ou a tela avulsa) ficar pronto e sem indicador de carregamento. */
export async function openRoute(page: Page, path: string): Promise<void> {
  await page.goto(path, { waitUntil: "domcontentloaded" });
  if (path.startsWith("/dashboard")) {
    await page.locator('body[data-shell-ready="true"]').waitFor({ state: "attached", timeout: 30_000 });
  }
  await page.locator("main, [role='main']").first().waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForLoadState("networkidle").catch(() => undefined);
  // Telas com esqueleto: espera os indicadores de carregamento saírem (sem falhar se ficarem).
  await page
    .waitForFunction(() => document.querySelectorAll('[aria-busy="true"]').length === 0, undefined, { timeout: 10_000 })
    .catch(() => undefined);
}
