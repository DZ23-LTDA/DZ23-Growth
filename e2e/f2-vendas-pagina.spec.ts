import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G5 — página Vendas no navegador real, com a API simulada (padrão de `f2-vendas-formulario.spec.ts`:
 * nada sai da máquina). Confere: conversão em 1 clique com clique duplo (UMA chamada), a venda criada
 * abrindo com a situação de cada título vinda da API, o envio do orçamento (link, WhatsApp e o 503 do
 * e-mail sem configuração), o 409 de parcela paga no cancelamento com o link ao Financeiro, o reajuste
 * proposto do contrato, o estado vazio com os três caminhos e 390 px sem rolagem lateral, com axe.
 *
 * Rota: `/dashboard/vendas` (junção do `registry.ts` da G5: a entrada `vendas` passa a `SalesPage`).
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

const CLIENTE_ID = "22222222-2222-4222-8222-222222222222";
const LINK = "http://127.0.0.1:9/orcamento/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

type Doc = Record<string, unknown> & { id: string; kind: string; number: number; status: string };

function baseDoc(overrides: Partial<Doc>): Doc {
  return {
    id: "orc-1", kind: "orcamento", number: 12, status: "enviado", partyId: CLIENTE_ID, salespersonId: "vend-1",
    issueDate: "2026-12-02", validUntil: "2026-12-17",
    items: [{ id: "l1", itemId: "item-1", description: "Arroz 5 kg", quantity: "3", unitPriceCents: 3000, lineTotalCents: 9000, allocatedDiscountCents: 0 }],
    discount: { type: "valor", value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: 9000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 9000 },
    installments: [
      { number: 1, dueDate: "2026-12-02", amountCents: 3000, method: "boleto" },
      { number: 2, dueDate: "2027-01-01", amountCents: 3000, method: "boleto" },
      { number: 3, dueDate: "2027-01-31", amountCents: 3000, method: "boleto" },
    ],
    origin: "manual", ownerId: "dono-a", isDemo: false, createdAt: "2026-12-02T12:00:00.000Z", updatedAt: "2026-12-02T12:00:00.000Z", version: "doc-v1",
    ...overrides,
  };
}

interface State {
  docs: Doc[];
  receivables: Record<string, unknown[]>;
  posts: Array<{ path: string; body: Record<string, unknown> }>;
  emailConfigured: boolean;
  contracts: boolean;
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

async function mockSales(page: Page, state: State) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (method === "GET" && path === "/api/sales/documents") {
      const items = state.docs.filter((doc) => doc.kind === url.searchParams.get("kind"));
      return fulfill(route, 200, { items, total: items.length, page: 1, pageSize: 50 });
    }
    const docMatch = /^\/api\/sales\/documents\/([^/]+)(?:\/([a-z-]+))?$/u.exec(path);
    if (docMatch) {
      const doc = state.docs.find((entry) => entry.id === docMatch[1]);
      if (!doc) return fulfill(route, 404, { code: "SALES_DOCUMENT_NOT_FOUND", message: "Documento não encontrado." });
      const action = docMatch[2];
      if (method === "GET" && !action) return fulfill(route, 200, { ...doc, receivables: state.receivables[doc.id] ?? [] });
      const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
      state.posts.push({ path, body });
      if (action === "convert") {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const existing = state.docs.find((entry) => entry.sourceDocumentId === doc.id);
        if (existing) return fulfill(route, 200, existing);
        doc.status = "convertido";
        const sale = baseDoc({ id: "venda-41", kind: "venda", number: 41, status: "confirmada", validUntil: undefined, sourceDocumentId: doc.id });
        state.docs.push(sale);
        state.receivables[sale.id] = [
          { installment: 1, receivableId: "rec-1", status: "paga", amountCents: 3000, paidCents: 3000, dueDate: "2026-12-02" },
          { installment: 2, receivableId: "rec-2", status: "aberta", amountCents: 3000, paidCents: 0, dueDate: "2027-01-01" },
          { installment: 3, receivableId: "rec-3", status: "vencida", amountCents: 3000, paidCents: 0, dueDate: "2027-01-31" },
        ];
        return fulfill(route, 200, sale);
      }
      if (action === "cancel") {
        return fulfill(route, 409, { code: "SALE_HAS_PAYMENTS", message: "Há parcela recebida. Estorne o recebimento no Financeiro primeiro." });
      }
      if (action === "share") return fulfill(route, 200, { url: LINK, expiresAt: "2026-12-17T23:59:59.000Z" });
      if (action === "send-email") {
        if (!state.emailConfigured) {
          return fulfill(route, 503, { code: "QUOTE_EMAIL_NOT_CONFIGURED", message: "O envio de e-mail ainda não está configurado. Copie o link e mande pelo WhatsApp, ou configure o e-mail em Integrações." });
        }
        return fulfill(route, 200, { sent: true });
      }
    }
    if (path.startsWith("/api/parties/")) return fulfill(route, 200, { id: path.split("/").pop(), name: "Maria Silva Comércio", roles: ["customer"] });
    if (path === "/api/parties") return fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 20 });
    if (path === "/api/salespeople") return fulfill(route, 200, { items: [{ id: "vend-1", name: "Joana Vendas", active: true }] });
    if (path === "/api/sales/contracts") {
      return fulfill(route, 200, { items: state.contracts ? [{ id: "contrato-1", number: 5, partyId: CLIENTE_ID, status: "ativo", billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2026-01-10", end: { mode: "sem_fim" }, paymentMethod: "boleto" }, billingsGenerated: 11, nextBillingDate: "2027-01-10", ownerId: "dono-a", createdAt: "", updatedAt: "", version: "contrato-v1" }] : [] });
    }
    if (path === "/api/sales/contracts/contrato-1") {
      return fulfill(route, 200, {
        id: "contrato-1", number: 5, partyId: CLIENTE_ID, status: "ativo", billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2026-01-10", end: { mode: "sem_fim" }, paymentMethod: "boleto" },
        billingsGenerated: 11, nextBillingDate: "2027-01-10", ownerId: "dono-a", createdAt: "", updatedAt: "", version: "contrato-v1", amountCents: 25000,
        items: [], billings: [], next: { dueDate: "2027-01-10", competence: "2027-01", amountCents: 26208, projected: true },
      });
    }
    if (path === "/api/sales/contracts/contrato-1/preview") {
      return fulfill(route, 200, { items: Array.from({ length: 12 }, (_, index) => ({ dueDate: `2027-${String(index + 1).padStart(2, "0")}-10`, competence: `2027-${String(index + 1).padStart(2, "0")}`, amountCents: 26208, projected: index === 0 })) });
    }
    if (path === "/api/sales/contracts/contrato-1/adjustments") {
      return fulfill(route, 200, { items: [{ id: "aj-1", contractId: "contrato-1", competence: "2027-01", mode: "indice", index: "ipca", accumulatedPercent: "4.832100", beforeCents: 25000, afterCents: 26208, status: "proposto", version: "reajuste-v1" }] });
    }
    if (path === "/api/sales/contracts/contrato-1/adjustments/aj-1/reject") {
      state.posts.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      return fulfill(route, 200, { id: "aj-1", contractId: "contrato-1", competence: "2027-01", mode: "indice", beforeCents: 25000, status: "recusado", version: "reajuste-v2" });
    }
    return route.fallback();
  });
}

function newState(partial: Partial<State> = {}): State {
  return { docs: [baseDoc({})], receivables: {}, posts: [], emailConfigured: false, contracts: true, ...partial };
}

async function axeOn(page: Page, selector: string) {
  const result = await new AxeBuilder({ page }).include(selector).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  return result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`);
}

test.describe("F2-G5 página Vendas (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("orçamento → venda em 1 clique (clique duplo = uma chamada) e títulos da venda vindos da API", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockSales(page, state);

    await openRoute(page, "/dashboard/vendas?aba=orcamentos");
    await expect(page.getByRole("heading", { level: 1, name: "Vendas" })).toBeVisible();
    const table = page.getByRole("table", { name: "Orçamentos" });
    await expect(table.getByText("Maria Silva Comércio")).toBeVisible();
    await expect(page.getByRole("region", { name: "Totais do filtro" })).toContainText("R$ 90,00");
    await capture(page, testInfo, "01-orcamentos-lista", true);

    await table.getByRole("row", { name: /Maria Silva/u }).click();
    const panel = page.getByRole("dialog", { name: "Orçamento nº 12" });
    await expect(panel.getByText("Válido até 17/12/2026")).toBeVisible();
    expect(await axeOn(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "02-orcamento-detalhe");

    await panel.getByRole("button", { name: "Converter em venda" }).dblclick();
    await expect(page).toHaveURL(/documento=venda-41/u);
    const sale = page.getByRole("dialog", { name: "Venda nº 41" });
    const parcelas = sale.getByRole("list", { name: "Parcelas" });
    await expect(parcelas).toContainText("Parcela 1/3 · paga");
    await expect(parcelas).toContainText("Parcela 2/3 · aberta");
    await expect(parcelas).toContainText("Parcela 3/3 · vencida");
    expect(state.posts.filter((post) => post.path.endsWith("/convert"))).toHaveLength(1);
    expect(state.posts[0]?.body).toMatchObject({ to: "venda", version: "doc-v1" });
    expect(String(state.posts[0]?.body.idempotencyKey)).toMatch(/^converter-venda_/u);
    await expect(page.getByRole("tab", { name: "Vendas", includeHidden: true })).toHaveAttribute("aria-selected", "true");
    await capture(page, testInfo, "03-venda-criada-titulos");

    // Cancelar com parcela paga: 409 com o link ao Financeiro.
    await sale.getByRole("button", { name: "Cancelar venda" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Cancelar a venda nº 41?" });
    await confirm.getByLabel("Motivo do cancelamento").fill("Cliente desistiu");
    await confirm.getByRole("button", { name: "Cancelar venda" }).click();
    const alert = sale.getByRole("alert");
    await expect(alert).toContainText("Há parcela recebida. Estorne o recebimento no Financeiro primeiro.");
    await expect(alert.getByRole("link", { name: "Abrir no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro?registro=rec-1");
    await capture(page, testInfo, "04-cancelar-parcela-paga");
    expect(external).toEqual([]);
  });

  test("enviar orçamento: link, WhatsApp e e-mail sem configuração (503)", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockSales(page, state);
    await openRoute(page, "/dashboard/vendas?documento=orc-1&enviar=1");
    const dialog = page.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await dialog.getByRole("button", { name: "Gerar link de aprovação" }).click();
    await expect(dialog.getByLabel("Link do orçamento")).toHaveValue(LINK);
    await expect(dialog.getByText(/Vale até 17\/12\/2026/u)).toBeVisible();
    const whatsapp = dialog.getByRole("link", { name: /Enviar pelo WhatsApp/u });
    const href = new URL((await whatsapp.getAttribute("href"))!);
    expect(href.host).toBe("wa.me");
    expect(href.searchParams.get("text")).toContain(LINK);
    await dialog.getByLabel("E-mail do cliente").fill("compras@cliente.test");
    await dialog.getByRole("button", { name: "Enviar por e-mail" }).click();
    await expect(dialog.getByRole("alert")).toContainText("O envio de e-mail ainda não está configurado.");
    await expect(dialog.getByLabel("Link do orçamento")).toHaveValue(LINK);
    expect(await axeOn(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "05-enviar-orcamento-503");
    expect(state.posts.find((post) => post.path.endsWith("/send-email"))?.body).toMatchObject({ to: "compras@cliente.test", url: LINK });
    expect(external).toEqual([]);
  });

  test("contrato: próxima cobrança, prévia de 12 meses e recusar reajuste proposto", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockSales(page, state);
    await openRoute(page, "/dashboard/vendas?contrato=contrato-1");
    const panel = page.getByRole("dialog", { name: "Contrato nº 5" });
    await expect(panel.getByText(/Próxima cobrança: 10\/01\/2027/u)).toBeVisible();
    await expect(panel.getByRole("table", { name: "Próximas 12 cobranças" }).getByRole("row")).toHaveCount(13);
    await expect(panel.getByText(/R\$ 250,00 → R\$ 262,08 \(IPCA 4,83 %\)/u)).toBeVisible();
    expect(await axeOn(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "06-contrato-reajuste");
    await panel.getByRole("button", { name: "Recusar reajuste" }).click();
    await expect.poll(() => state.posts.filter((post) => post.path.endsWith("/reject")).length).toBe(1);
    expect(state.posts.find((post) => post.path.endsWith("/reject"))?.body).toEqual({ version: "contrato-v1", adjustmentVersion: "reajuste-v1" });
    expect(external).toEqual([]);
  });

  test("vazio: três caminhos para o formulário único", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState({ docs: [] });
    await mockSales(page, state);
    await openRoute(page, "/dashboard/vendas");
    await expect(page.getByRole("heading", { name: "Nenhuma venda ainda" })).toBeVisible();
    await capture(page, testInfo, "07-vazio-tres-caminhos", true);
    await page.locator("section").filter({ hasText: "Nenhuma venda ainda" }).getByRole("link", { name: "Novo orçamento" }).click();
    await expect(page).toHaveURL(/\/dashboard\/vendas\/novo\?novo=orcamento$/u);
    await expect(page.getByRole("heading", { level: 1, name: "Novo orçamento" })).toBeVisible();
    expect(external).toEqual([]);
  });

  test("390 px: cartões, sem rolagem lateral e axe sem violações", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockSales(page, state);
    await openRoute(page, "/dashboard/vendas?aba=orcamentos");
    const list = page.getByRole("list", { name: "Orçamentos" });
    await expect(list).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(await axeOn(page, "main")).toEqual([]);
    await capture(page, testInfo, "08-orcamentos-390", true);
    await list.getByRole("button").first().click();
    await expect(page.getByRole("dialog", { name: "Orçamento nº 12" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await capture(page, testInfo, "09-detalhe-390");
    expect(external).toEqual([]);
  });
});
