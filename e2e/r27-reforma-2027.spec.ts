import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";

import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { fiscalFixtureFor } from "./helpers/fiscal-fixtures";
import { FISCAL_SEED_DOCUMENT_ID } from "./helpers/fiscal-seed";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * R27 — venda com CBS e IBS por fora até a devolução, e a ajuda, no navegador real a 360 px e no computador, com a API
 * SIMULADA (nada sai da máquina; os valores são os que o servidor falso devolve: a tela não calcula). Não prova o
 * servidor, o banco nem o emissor, e não passa pela emissão da nota: a nota ligada à venda já vem pronta.
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const CLIENTE_ID = "22222222-2222-4222-8222-222222222222";
const SALE_ID = "doc-e2e-r27";
const AGREED_CENTS = 2000;
const ON_TOP_CENTS = 172;
const TOTAL_CENTS = AGREED_CENTS + ON_TOP_CENTS;

interface State {
  salePosts: Array<Record<string, unknown>>;
  returnPosts: Array<{ path: string; body: Record<string, unknown> }>;
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const body = await page.screenshot();
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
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

const savedSale = (body: Record<string, unknown>) => ({
  id: SALE_ID, kind: "venda", number: 41, status: "confirmada", partyId: CLIENTE_ID, issueDate: body.issueDate,
  items: [{ id: "linha-1", itemId: ITEM_ID, description: "Arroz 5 kg", quantity: "2", unitPriceCents: 1000, discountCents: 0, lineTotalCents: AGREED_CENTS }],
  discount: { type: "valor", value: 0 }, freightCents: 0, otherCostsCents: 0,
  totals: { itemsCents: AGREED_CENTS, discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: ON_TOP_CENTS, totalCents: TOTAL_CENTS },
  installments: [{ number: 1, dueDate: "2027-03-10", amountCents: TOTAL_CENTS, method: "pix" }],
  receivables: [], origin: "manual", ownerId: "dono-a", isDemo: false, createdAt: "2027-03-02T12:00:00.000Z", updatedAt: "2027-03-02T12:00:00.000Z", version: "v1",
});

const note = {
  id: FISCAL_SEED_DOCUMENT_ID, type: "nfe", status: "autorizada", number: "123", series: "1", accessKey: "35261211222333000181550010000001231000001230",
  origin: { kind: "venda", id: SALE_ID }, totals: { documentCents: TOTAL_CENTS }, factDate: "2027-03-02", legallyValid: true, environment: "producao",
};

const returnPreview = {
  previewHash: "a".repeat(64), factDate: "2027-03-05",
  original: { source: "emitida", documentId: FISCAL_SEED_DOCUMENT_ID, accessKey: note.accessKey, model: "nfe" },
  operationRule: { id: "regra-devolucao", name: "Devolução de venda SINTETICO", version: 1 },
  capability: { available: true, reason: null },
  consequences: ["Sai uma NF-e de devolução referenciando a chave da nota original."],
  preview: { purpose: "devolucao", result: { totals: { productsCents: 1000, documentCents: 1086 } }, items: [{ itemId: "linha-1", cfop: "1202", taxes: [] }], warnings: [] },
  items: [{ itemId: "linha-1", description: "Arroz 5 kg", invoicedQuantity: "2", alreadyReturned: "0", available: "2", quantity: "1", unitCents: 1000, grossCents: 1000 }],
};

async function mockApi(page: Page, state: State) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/sales/settings" && method === "GET") {
      return fulfill(route, 200, { settings: { maxDiscountBp: 1000, defaultValidityDays: 15, defaultInstallments: 1, defaultIntervalDays: 30, quoteFooter: null, priceTaxMode: "sem", nextNumbers: { orcamento: 10, pedido: 1, venda: 41, contrato: 3 } } });
    }
    if (path === "/api/sales/settings/price-tax") {
      return fulfill(route, 200, { guide: { applies: true, onTop: { available: true, reason: null }, unchanged: { openQuotes: 0, contracts: 0, priceLists: 0 },
        example: { priceCents: 100000, icmsPercent: 18, includedTaxesCents: 7928, includedNetCents: 92072, onTopPayableCents: 108610 } } });
    }
    if (path === "/api/parties" && method === "GET") return fulfill(route, 200, { items: [{ id: CLIENTE_ID, name: "Maria Silva Comércio", roles: ["customer"] }], total: 1, page: 1, pageSize: 20 });
    if (path === "/api/catalog/items" && method === "GET") {
      return fulfill(route, 200, { total: 1, page: 1, pageSize: 20,
        items: [{ id: ITEM_ID, type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN", salePriceCents: 1000, fiscal: {}, variants: [], kit: null, active: true, ownerId: "dono-a", isDemo: false, createdAt: "", updatedAt: "" }] });
    }
    if (path === "/api/pricing/unit-price") return fulfill(route, 200, { unitPriceCents: 1000, source: "item" });
    if (path === "/api/price-lists" || path === "/api/salespeople") return fulfill(route, 200, { items: [] });
    if (path === "/api/sales/rules") return fulfill(route, 200, { rules: { maxDiscountBp: 1000, defaultValidityDays: 15, priceTaxMode: "sem" } });
    if (path === "/api/finance-categories" || path === "/api/finance-cost-centers") return fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 100 });
    if (path === "/api/sales/documents" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.salePosts.push(body);
      if (body.expectedTotalCents !== TOTAL_CENTS) {
        return fulfill(route, 409, { code: "SALES_TOTAL_CHANGED", message: "Confira o total com o cliente antes de confirmar.", details: { agreedCents: AGREED_CENTS, taxesOnTopCents: ON_TOP_CENTS, totalCents: TOTAL_CENTS } });
      }
      return fulfill(route, 201, savedSale(body));
    }
    if (path === "/api/sales/documents") return fulfill(route, 200, { items: [savedSale({ issueDate: "2027-03-02" })], total: 1, page: 1, pageSize: 50 });
    if (path === `/api/sales/documents/${SALE_ID}`) return fulfill(route, 200, savedSale({ issueDate: "2027-03-02" }));
    if (path === `/api/sales/${SALE_ID}/fiscal-documents`) return fulfill(route, 200, { documents: [note], live: [note] });
    if (path === "/api/fiscal/v2/sale-note-marks") return fulfill(route, 200, { marks: [] });
    if (path === "/api/fiscal/v2/models") {
      return fulfill(route, 200, { branch: "comercio", subtype: null, primary: ["nfe"], more: [], notice: null, provider: { id: "open_notas_br", mode: "simulador", simulated: true },
        items: [{ model: "nfe", label: "NF-e", engine: "open_notas_br", availability: "disponivel", placement: "principal", issuer: { id: "open_notas_br", label: "Emissor fiscal", simulated: true },
          actions: { cancel: true, correctionLetter: false, voidNumbers: false, pdf: false, eventXml: false, deliveryProof: false, cancelDeliveryProof: false, close: false, includeDriver: false, includeDfe: false, returnNote: true, complementary: false } }] });
    }
    // A nota aberta é a desta venda: mesma origem, data e valor (o resto é o da nota fictícia comum dos e2e).
    if (path === `/api/fiscal/v2/documents/${FISCAL_SEED_DOCUMENT_ID}` && method === "GET") {
      const seed = fiscalFixtureFor(path, "comercio") as { document: Record<string, unknown> };
      return fulfill(route, 200, { document: { ...seed.document, origin: note.origin, factDate: note.factDate, totals: { documentCents: TOTAL_CENTS, withheldCents: 0, expectedNetCents: TOTAL_CENTS } } });
    }
    const returns = `/api/fiscal/v2/documents/${FISCAL_SEED_DOCUMENT_ID}/returns`;
    if (path === returns && method === "GET") return fulfill(route, 200, { items: [], balanceUnavailable: null, balance: [{ itemId: "linha-1", description: "Arroz 5 kg", invoiced: "2", returned: "0", available: "2" }] });
    if (path.startsWith(returns) && method === "POST") {
      state.returnPosts.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      if (path.endsWith("/preview")) return fulfill(route, 200, { preview: returnPreview });
      return fulfill(route, 201, { request: { id: "pedido-1", kind: "devolucao" }, replayed: false, document: { ...note, id: "nota-devolucao-1", purpose: "devolucao", number: "124" } });
    }
    return route.fallback();
  });
}

const noSideScroll = async (page: Page, width: number) => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

const axe = async (page: Page, include: string) => {
  const result = await new AxeBuilder({ page }).include(include).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`)).toEqual([]);
};

test.describe("R27 — venda até devolução e ajuda (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta.");

  for (const viewport of [{ width: 360, height: 740 }, { width: 1280, height: 900 }]) {
    test(`${viewport.width} px: ajuda sobre CBS e IBS aberta pelo teclado`, async ({ page, context }, testInfo) => {
      await page.setViewportSize(viewport);
      const external = await prepareOwnerSession(context, apiUrl, "comercio");
      await mockApi(page, { salePosts: [], returnPosts: [] });
      await openRoute(page, "/dashboard/configuracoes/vendas?aba=impostos");
      const summary = page.getByText("Ajuda: o que muda com CBS e IBS em 2027");
      expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByText("A cobrança começa em 1º de março de 2027.", { exact: false })).toBeVisible();
      await expect(page.getByRole("form", { name: "Preço e impostos" })).toBeVisible();
      await noSideScroll(page, viewport.width);
      await axe(page, "main");
      await capture(page, testInfo, `${viewport.width}-01-ajuda`);
      expect(external).toEqual([]);
    });

    test(`${viewport.width} px: venda mostra o que o cliente paga e a nota ligada devolve um item`, async ({ page, context }, testInfo) => {
      await page.setViewportSize(viewport);
      const external = await prepareOwnerSession(context, apiUrl, "comercio");
      const state: State = { salePosts: [], returnPosts: [] };
      await mockApi(page, state);

      await openRoute(page, "/dashboard/vendas/novo?novo=venda");
      const form = page.getByRole("form", { name: "Nova venda" });
      await form.getByLabel("Cliente *", { exact: true }).fill("Maria");
      await form.getByRole("button", { name: /Maria Silva Comércio/u }).click();
      await form.getByRole("button", { name: "Adicionar item" }).click();
      await form.getByLabel("Item 1", { exact: true }).fill("arroz");
      await form.getByRole("button", { name: /Arroz 5 kg/u }).click();
      await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("10,00");
      await form.getByLabel("Quantidade do item 1").fill("2");
      await expect(form.getByText(/^Total sem os impostos:/u)).toContainText("R$ 20,00");

      // O servidor diz o total com o imposto por fora; a pessoa confere "Cliente paga" e só então confirma.
      await form.getByRole("button", { name: "Salvar", exact: true }).click();
      const confirm = form.getByRole("button", { name: /^Confirmar por R\$\s21,72$/u });
      await expect(confirm).toBeVisible();
      await expect(form.getByRole("alert")).toContainText(/Cliente paga\s*R\$\s21,72/u);
      await noSideScroll(page, viewport.width);
      await axe(page, "form");
      await capture(page, testInfo, `${viewport.width}-02-confirmar`);
      await confirm.click();

      const sale = page.getByRole("dialog", { name: "Venda nº 41" });
      await expect(sale.getByRole("region", { name: "Itens" })).toContainText(/Cliente paga\s*R\$\s21,72/u);
      expect(state.salePosts.map((body) => body.expectedTotalCents)).toEqual([undefined, TOTAL_CENTS]);
      await noSideScroll(page, viewport.width);
      await axe(page, '[role="dialog"]');
      await capture(page, testInfo, `${viewport.width}-03-venda`);

      await sale.getByRole("link", { name: "Abrir a nota" }).click();
      await page.getByRole("group", { name: "Ações da nota" }).getByRole("button", { name: "Devolver" }).click();
      const dialog = page.getByRole("dialog", { name: "Devolver itens da nota" });
      await dialog.getByRole("textbox").first().fill("1");
      const issue = dialog.getByRole("button", { name: "Confirmar devolução" });
      await expect(issue).toBeEnabled();
      await expect(dialog).toContainText(/R\$\s10,86/u);
      await noSideScroll(page, viewport.width);
      await axe(page, '[role="dialog"]');
      await capture(page, testInfo, `${viewport.width}-04-devolucao-previa`);
      await issue.click();
      await expect.poll(() => state.returnPosts.filter((post) => !post.path.endsWith("/preview")).length).toBe(1);
      expect(state.returnPosts.at(-1)!.body).toMatchObject({ lines: [{ itemId: "linha-1", quantity: "1" }], previewHash: returnPreview.previewHash });
      await capture(page, testInfo, `${viewport.width}-05-devolucao-feita`);
      expect(external).toEqual([]);
    });
  }
});
