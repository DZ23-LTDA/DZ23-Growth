import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";

import { F2_MOVED_WORKSPACE_RESOURCES } from "../backend/api/src/workspace-records/moved-resources";
import type { BalancesPage } from "../src/features/inventory/api";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openShift } from "./helpers/f5-caixa";
import { mockPosShiftAndSale } from "./helpers/f5-caixa-simulado";
import { F5_SEED_LOCATION_ID } from "./helpers/f5-seed";
import { openRoute } from "./helpers/owner-session";
import { preparePersonaSession } from "./helpers/seller-session";

/**
 * F2-I4 — corte dos recursos antigos no front, no navegador real com a API simulada (nada sai da
 * máquina). A API simulada responde `410 RESOURCE_MOVED` (como o servidor depois da I3) para
 * `/api/{contacts,products,deals,contracts,pos-quotes,pos-commission-rules,pos-commissions}` e anota
 * a chamada; as telas tocadas pela I4 abrem com os dados dos domínios novos (pessoas, catálogo, funil,
 * vendas) e NENHUMA chama rota antiga. Cada tela passa no axe (WCAG 2.2 AA) dentro do `main`.
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const MOVED = new Set<string>(F2_MOVED_WORKSPACE_RESOURCES);

const NOW = "2026-12-02T12:00:00.000Z";
const PARTY = {
  id: "11111111-1111-4111-8111-111111111111", kind: "pj", roles: ["customer"], name: "Padaria Sol Ltda", tradeName: "Padaria Sol",
  taxpayerIndicator: "contribuinte", email: "contato@padaria.test", phone: "1133334444", tags: [], addresses: [], contacts: [],
  creditLimitCents: null, creditStatus: "sem_consulta", active: true, ownerId: "dono-a", isDemo: false, createdAt: NOW, updatedAt: NOW,
};
const SUPPLIER = { ...PARTY, id: "22222222-2222-4222-8222-222222222222", roles: ["supplier"], name: "Moinho Sul Ltda", tradeName: "Moinho Sul" };
const ITEM = {
  id: "33333333-3333-4333-8333-333333333333", type: "produto", format: "simples", name: "Pão francês", sku: "PAO-01", gtin: "7890000000001",
  unit: "UN", salePriceCents: 110, costPriceCents: 40, fiscal: { ncm: "19052090" }, variants: [], kit: null, active: true,
  ownerId: "dono-a", isDemo: false, createdAt: NOW, updatedAt: NOW,
};
const PIPELINE = {
  id: "44444444-4444-4444-8444-444444444444", name: "Funil padrão", isDefault: true, position: 0, createdAt: NOW, updatedAt: NOW,
  stages: [{ id: "55555555-5555-4555-8555-555555555555", pipelineId: "44444444-4444-4444-8444-444444444444", name: "Proposta", position: 0, probabilityBp: 5000, kind: "aberta", createdAt: NOW, updatedAt: NOW }],
};
const OPPORTUNITY = {
  id: "66666666-6666-4666-8666-666666666666", pipelineId: PIPELINE.id, stageId: PIPELINE.stages[0]!.id, partyId: PARTY.id, title: "Plano anual Padaria Sol",
  valueCents: 150000, ownerId: "dono-a", status: "aberta", position: 0, isDemo: false, createdAt: NOW, updatedAt: NOW,
};

const BALANCES: BalancesPage = {
  items: [{
    locationId: F5_SEED_LOCATION_ID, locationCode: "DEP1", businessUnitId: null, productId: ITEM.id, productName: ITEM.name, unit: "UN", lotId: null, lotCode: null,
    expiresOn: null, onHandMilli: 12000, reservedMilli: 0, blockedMilli: 0, availableMilli: 12000, companyQtyMilli: 12000, belowMinimum: false,
    stockValueCents: 480, averageUnitCost: "40.0000",
  }],
  page: 1, pageSize: 50, total: 1, costVisible: true,
};

interface Calls {
  moved: string[];
  all: string[];
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const body = await page.screenshot({ fullPage: true });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

async function fulfill(route: Route, status: number, data: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": route.request().headers().origin ?? "*", "access-control-allow-credentials": "true" },
    body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
  });
}

/** Primeiro segmento depois de `/api/` (ou de `/api/workspace-records/`). */
function resourceOf(path: string): string | null {
  const match = /^\/api\/(?:workspace-records\/)?([^/?]+)/u.exec(path);
  return match ? match[1]! : null;
}

async function mockNewDomains(page: Page, calls: Calls) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    calls.all.push(`${request.method()} ${path}`);
    const resource = resourceOf(path);
    if (resource && MOVED.has(resource)) {
      calls.moved.push(`${request.method()} ${path}`);
      return fulfill(route, 410, { code: "RESOURCE_MOVED", message: "Este cadastro mudou de lugar.", details: { resource } });
    }
    if (path === "/api/parties") {
      const role = url.searchParams.get("role");
      const items = role === "supplier" ? [SUPPLIER] : [PARTY];
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 100 });
    }
    if (path === `/api/parties/${PARTY.id}`) return fulfill(route, 200, PARTY);
    if (path === "/api/catalog/items") return fulfill(route, 200, { items: [ITEM], total: 1, page: 1, pageSize: 200 });
    if (path === "/api/catalog/categories") return fulfill(route, 200, []);
    if (path === "/api/crm/pipelines") return fulfill(route, 200, { items: [PIPELINE] });
    if (path === "/api/crm/opportunities") return fulfill(route, 200, { items: [OPPORTUNITY], total: 1 });
    if (path === "/api/sales/contracts") return fulfill(route, 200, { items: [] });
    // FIX-O10D: o Estoque da F5 lê o saldo por depósito do estoque novo (`/api/inventory/v2/balances`); o item é o do catálogo novo.
    if (path === "/api/inventory/v2/balances") return fulfill(route, 200, BALANCES);
    if (path === "/api/pos/register/current") {
      return fulfill(route, 200, { id: "reg-1", operator: "Caixa A", openedAt: NOW, initialAmount: 100, status: "aberto" });
    }
    // A Sofia abre com o cérebro "sem dados" (o padrão da simulação responde 503 e derruba a tela).
    if (path === "/api/observability/sofia") return fulfill(route, 200, { runtime: {} });
    if (path === "/api/pos/advanced") {
      return fulfill(route, 200, { audit: [], suspended: [], quotes: [], returns: [], commissionRules: [], commissions: [], operators: [] });
    }
    return route.fallback();
  });
}

async function axeMain(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(TAGS).include("main").analyze();
  return results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

test.describe("F2-I4 Corte dos recursos antigos no front (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta.");

  test("telas tocadas usam pessoas, catálogo e funil novos e nenhuma chama rota antiga", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    test.setTimeout(240_000);
    const external = await preparePersonaSession(context, apiUrl, "dono", "comercio");
    const calls: Calls = { moved: [], all: [] };
    await mockNewDomains(page, calls);
    await mockPosShiftAndSale(page, apiUrl);
    const axe: Record<string, string[]> = {};

    // Caixa: lista de produtos do catálogo novo e cliente do cadastro de pessoas. Desde a F5 o Caixa só vende com turno aberto
    // (FIX-O10D): o turno é aberto pela tela no terminal do seed, como o caixa faz, antes de procurar o produto.
    await openRoute(page, "/dashboard/caixa");
    await openShift(page, "100,00");
    await expect(page.getByText("Pão francês").first()).toBeVisible();
    await page.getByText("Pão francês").first().click();
    await expect(page.getByText("PAO-01").first()).toBeVisible();
    axe.caixa = await axeMain(page);
    await capture(page, testInfo, "01-caixa-catalogo-novo");

    // Estoque: o item do catálogo novo com o saldo do servidor. FIX-O10D: o aviso "Estoque mínimo e fornecedor voltam com o novo
    // módulo de estoque" valia até a F5; o estoque novo da F5 traz o saldo por depósito e o filtro do mínimo de volta.
    await openRoute(page, "/dashboard/estoque");
    const saldo = page.getByRole("table", { name: "Saldos" }).getByRole("row").filter({ hasText: "Pão francês" });
    await expect(saldo).toContainText("12 UN");
    await expect(page.getByRole("checkbox", { name: "Só abaixo do mínimo" })).toBeVisible();
    axe.estoque = await axeMain(page);
    await capture(page, testInfo, "02-estoque-saldo-das-movimentacoes");

    // Compras: fornecedor vinculado vem do cadastro de fornecedores.
    await openRoute(page, "/dashboard/compras?novo=1");
    await expect(page.getByRole("dialog")).toBeVisible();
    axe.compras = await axeMain(page);
    await capture(page, testInfo, "03-compras-fornecedor-cadastrado");
    await page.keyboard.press("Escape");

    // Agenda, Notas fiscais, Saúde do negócio, Sofia e Início.
    for (const [name, path] of [
      ["agenda", "/dashboard/agenda"],
      ["notas", "/dashboard/fiscal"],
      ["saude", "/dashboard/saude-negocio"],
      ["sofia", "/dashboard/sofia"],
      ["inicio", "/dashboard"],
    ] as const) {
      await openRoute(page, path);
      axe[name] = await axeMain(page);
      await capture(page, testInfo, `04-${name}`);
    }

    // Sofia: a oportunidade aberta sem tarefa vira sugestão.
    await openRoute(page, "/dashboard/sofia");
    await expect(page.getByText("Plano anual Padaria Sol").first()).toBeVisible();

    // Início: ações rápidas levam aos formulários novos.
    await openRoute(page, "/dashboard");
    const novoContato = page.getByRole("link", { name: /Novo contato/u }).first();
    if (await novoContato.count()) await expect(novoContato).toHaveAttribute("href", "/dashboard/contatos?novo=1");

    // Links antigos: /dashboard/contratos e o atalho N K redirecionam para Vendas › Contratos.
    await openRoute(page, "/dashboard/contratos");
    await expect(page).toHaveURL(/\/dashboard\/vendas\?aba=contratos$/u);
    await capture(page, testInfo, "05-contratos-redirecionado");
    await openRoute(page, "/dashboard/contratos?novo=1");
    await expect(page).toHaveURL(/\/dashboard\/vendas\/novo\?novo=contrato$/u);

    testInfo.annotations.push({ type: "axe", description: JSON.stringify(axe) });
    if (shotsDir) writeFileSync(join(shotsDir, "axe-por-tela.json"), JSON.stringify(axe, null, 2));
    if (shotsDir) writeFileSync(join(shotsDir, "chamadas-api.json"), JSON.stringify(calls, null, 2));

    expect(calls.moved, "nenhuma tela chama rota antiga").toEqual([]);
    expect(calls.all.some((call) => call.includes("/api/parties"))).toBe(true);
    expect(calls.all.some((call) => call.includes("/api/catalog/items"))).toBe(true);
    expect(calls.all.some((call) => call.includes("/api/crm/opportunities"))).toBe(true);
    expect(Object.fromEntries(Object.entries(axe).filter(([, v]) => v.length > 0)), "axe sem violação nas telas tocadas").toEqual({});
    expect(external).toEqual([]);
  });
});
