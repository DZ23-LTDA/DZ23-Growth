import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G3 — formulário único (orçamento, venda e venda recorrente) no navegador real, com a API
 * simulada (padrão de `f2-catalogo.spec.ts`: nada sai da máquina). Determinístico: o estado vive na
 * memória do teste e cada pedido às APIs de vendas, preços, pessoas, catálogo e contratos é
 * registrado para conferir o contrato (centavos, chave de idempotência, override de crédito só
 * depois do 409, parcelas que fecham ao centavo, recorrência N vezes).
 *
 * Rota: `/dashboard/vendas/novo` (trecho de junção do router da G3).
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const CLIENTE_ID = "22222222-2222-4222-8222-222222222222";
const LISTA_ID = "33333333-3333-4333-8333-333333333333";

interface SalesState {
  documentPosts: Array<Record<string, unknown>>;
  contractPosts: Array<Record<string, unknown>>;
  activations: Array<{ path: string; body: unknown }>;
  unitPriceQueries: string[];
  /** Responde 409 de crédito no 1º POST de venda sem override. */
  creditLimit: boolean;
}

async function fulfill(route: Route, status: number, data: unknown) {
  const origin = route.request().headers().origin ?? "*";
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": origin, "access-control-allow-credentials": "true" },
    body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
  });
}

async function mockSales(page: Page, state: SalesState) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/api/parties" && method === "GET") {
      return fulfill(route, 200, { items: [{ id: CLIENTE_ID, name: "Maria Silva Comércio", roles: ["customer"], defaultPriceListId: LISTA_ID }], total: 1, page: 1, pageSize: 20 });
    }
    if (path === "/api/catalog/items" && method === "GET") {
      return fulfill(route, 200, {
        items: [{ id: ITEM_ID, type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN", salePriceCents: 2990, costPriceCents: 500, fiscal: {}, variants: [], kit: null, active: true, ownerId: "dono-a", isDemo: false, createdAt: "", updatedAt: "" }],
        total: 1, page: 1, pageSize: 20,
      });
    }
    if (path === "/api/pricing/unit-price") {
      state.unitPriceQueries.push(url.search);
      return fulfill(route, 200, { unitPriceCents: 1000, source: "lista_item", priceListId: LISTA_ID });
    }
    if (path === "/api/price-lists") return fulfill(route, 200, { items: [{ id: LISTA_ID, name: "Atacado", active: true }] });
    if (path === "/api/salespeople") return fulfill(route, 200, { items: [{ id: "vend-1", name: "Joana Vendas", active: true }] });
    if (path === "/api/sales/rules") return fulfill(route, 200, { rules: { maxDiscountBp: 1000, defaultValidityDays: 15 } });
    if (path === "/api/finance-categories" || path === "/api/finance-cost-centers") return fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 100 });
    if (path === "/api/sales/documents" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.documentPosts.push(body);
      if (state.creditLimit && body.overrideCreditLimit !== true) {
        return fulfill(route, 409, {
          code: "CREDIT_LIMIT_EXCEEDED",
          message: "Esta venda passa do limite de crédito do cliente. Receba as contas em aberto, diminua o valor ou peça a quem aprova vendas para liberar.",
          details: { openCents: 80000, limitCents: 100000, reason: "limite_excedido" },
        });
      }
      return fulfill(route, 201, {
        id: "doc-e2e-1", kind: body.kind, number: 41, status: body.kind === "orcamento" ? "rascunho" : "confirmada", partyId: body.partyId,
        issueDate: body.issueDate, items: [], discount: { type: "valor", value: 0 }, freightCents: 0, otherCostsCents: 0,
        totals: { itemsCents: 3000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 3000 }, installments: body.installments,
        origin: "manual", ownerId: "dono-a", isDemo: false, createdAt: "", updatedAt: "", version: "doc-v1",
      });
    }
    if (path === "/api/sales/contracts" && method === "POST") {
      state.contractPosts.push(request.postDataJSON() as Record<string, unknown>);
      return fulfill(route, 201, { id: "contrato-e2e-1", number: 5, status: "rascunho", version: "contrato-v1" });
    }
    if (/^\/api\/sales\/contracts\/[^/]+\/activate$/u.test(path)) {
      state.activations.push({ path, body: request.postDataJSON() });
      return fulfill(route, 200, { id: "contrato-e2e-1", number: 5, status: "ativo", version: "contrato-v2" });
    }
    return route.fallback();
  });
}

function newState(creditLimit = false): SalesState {
  return { documentPosts: [], contractPosts: [], activations: [], unitPriceQueries: [], creditLimit };
}

async function escolherClienteEItem(page: Page, quantidade: string) {
  const form = page.getByRole("form");
  await form.getByLabel("Cliente *", { exact: true }).fill("Maria");
  await form.getByRole("button", { name: /Maria Silva Comércio/u }).click();
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel("Item 1", { exact: true }).fill("arroz");
  await form.getByRole("button", { name: /Arroz 5 kg/u }).click();
  await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("10,00");
  await form.getByLabel("Quantidade do item 1").fill(quantidade);
}

test.describe("F2-G3 formulário único de vendas (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("orçamento → venda: preço da tabela, parcelas ao centavo, 409 de crédito e aprovação", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio abaixo.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState(true);
    await mockSales(page, state);

    await openRoute(page, "/dashboard/vendas/novo?novo=orcamento");
    await expect(page.getByRole("heading", { level: 1, name: "Novo orçamento" })).toBeVisible();
    await expect(page.getByRole("radio", { name: "Orçamento" })).toBeChecked();
    await capture(page, testInfo, "01-orcamento-vazio", true);

    await escolherClienteEItem(page, "3");
    const form = page.getByRole("form", { name: "Novo orçamento" });
    await expect(form.getByText("Preço da tabela Atacado")).toBeVisible();
    expect(state.unitPriceQueries[0]).toContain(`partyId=${CLIENTE_ID}`);
    await expect(form.getByText("Custo R$ 5,00 · Margem 50,0 %")).toBeVisible();
    await expect(form.getByText(/Em branco: vale 15 dias/u)).toBeVisible();
    await capture(page, testInfo, "02-orcamento-com-item", true);

    // Teclado: seta para a direita no seletor troca Orçamento → Venda, sem perder o item.
    await page.getByRole("radio", { name: "Orçamento" }).focus();
    await page.keyboard.press("ArrowRight");
    const venda = page.getByRole("form", { name: "Nova venda" });
    await expect(page.getByRole("heading", { level: 1, name: "Nova venda" })).toBeVisible();
    await expect(venda.getByLabel("Item 1", { exact: true })).toHaveValue("Arroz 5 kg");
    await expect(venda.getByTestId("total-documento")).toHaveText("R$ 30,00");

    // Parcelas: 2× e um centavo a menos bloqueia salvar.
    await venda.getByText("Parcelado", { exact: true }).click();
    await venda.getByLabel("Número de parcelas").fill("2");
    await venda.getByRole("button", { name: "Editar parcelas" }).click();
    await expect(venda.getByLabel("Valor da parcela 1")).toHaveValue("15,00");
    await venda.getByLabel("Valor da parcela 2").fill("14,99");
    await expect(venda.getByText("Faltam R$ 0,01 para fechar o total.")).toBeVisible();
    await capture(page, testInfo, "03-parcelas-faltando-centavo");
    await venda.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(venda.getByLabel("Valor da parcela 2")).toBeFocused();
    expect(state.documentPosts).toHaveLength(0);
    await venda.getByLabel("Valor da parcela 2").fill("15,00");
    await expect(venda.getByText("As parcelas somam R$ 30,00, o total do documento.")).toBeVisible();

    // 409 de crédito: mostra em aberto × limite e libera só com aprovação.
    await venda.getByRole("button", { name: "Salvar", exact: true }).dblclick();
    const alerta = venda.getByRole("alert");
    await expect(alerta).toContainText("Em aberto: R$ 800,00 · Limite: R$ 1.000,00 · Esta venda: R$ 30,00");
    expect(state.documentPosts).toHaveLength(1);
    await capture(page, testInfo, "04-credito-409");
    await alerta.getByRole("button", { name: "Aprovar mesmo assim" }).click();
    await expect(page).toHaveURL(/\/dashboard\/vendas\?documento=doc-e2e-1$/u);
    expect(state.documentPosts).toHaveLength(2);
    expect(state.documentPosts[0]).toMatchObject({
      kind: "venda", partyId: CLIENTE_ID, priceListId: LISTA_ID,
      items: [{ itemId: ITEM_ID, quantity: "3", unitPriceCents: 1000 }],
      installments: [{ number: 1, amountCents: 1500 }, { number: 2, amountCents: 1500 }],
    });
    expect(state.documentPosts[0]).not.toHaveProperty("overrideCreditLimit");
    expect(state.documentPosts[1]).toMatchObject({ overrideCreditLimit: true });
    expect(String(state.documentPosts[1]?.idempotencyKey)).toMatch(/^venda_/u);
    expect(external).toEqual([]);
  });

  test("venda recorrente: N vezes com prévia, cria o contrato e ativa", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockSales(page, state);
    await openRoute(page, "/dashboard/vendas/novo?novo=contrato");
    await expect(page.getByRole("heading", { level: 1, name: "Nova venda recorrente" })).toBeVisible();
    await escolherClienteEItem(page, "1");
    const form = page.getByRole("form", { name: "Nova venda recorrente" });
    await form.getByLabel("Dia do vencimento").fill("10");
    await form.getByLabel("Início").fill("2027-01-01");
    await form.getByText("Número de vezes", { exact: true }).click();
    await form.getByLabel("Quantas cobranças").fill("3");
    const previa = form.getByRole("list", { name: "Prévia das cobranças" });
    await expect(previa.getByRole("listitem")).toHaveCount(3);
    await expect(previa).toContainText("10/03/2027");
    await capture(page, testInfo, "05-recorrente-previa", true);
    const axe = await new AxeBuilder({ page }).include("form").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.map((violation) => `${violation.id}: ${violation.nodes.length}`)).toEqual([]);
    await form.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard\/vendas\?contrato=contrato-e2e-1$/u);
    expect(state.contractPosts[0]).toMatchObject({
      partyId: CLIENTE_ID,
      items: [{ itemId: ITEM_ID, quantity: "1", unitPriceCents: 1000 }],
      billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2027-01-01", end: { mode: "n_vezes", count: 3 }, paymentMethod: "pix" },
      adjustment: null,
    });
    expect(String(state.contractPosts[0]?.idempotencyKey)).toMatch(/^contrato_/u);
    expect(state.activations).toEqual([{ path: "/api/sales/contracts/contrato-e2e-1/activate", body: { version: "contrato-v1" } }]);
    expect(state.documentPosts).toHaveLength(0);
    expect(external).toEqual([]);
  });

  test("390 px: sem rolagem lateral, itens em cartões e axe sem violações", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockSales(page, state);
    await openRoute(page, "/dashboard/vendas/novo?novo=venda");
    await escolherClienteEItem(page, "2");
    const form = page.getByRole("form", { name: "Nova venda" });
    await expect(form.getByRole("list", { name: "Itens" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "06-venda-390", true);
    const axe = await new AxeBuilder({ page }).include("form").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`)).toEqual([]);
    expect(external).toEqual([]);
  });
});
