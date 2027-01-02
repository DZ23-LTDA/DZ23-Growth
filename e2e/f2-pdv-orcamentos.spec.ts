import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openShift, payAndFinish } from "./helpers/f5-caixa";
import { mockPosShiftAndSale } from "./helpers/f5-caixa-simulado";
import { preparePersonaSession } from "./helpers/seller-session";

/**
 * F2-F2 — orçamentos do PDV pelo domínio de vendas, no navegador real com a API simulada (nada sai
 * da máquina). Fluxo: Avançado › Orçamentos › "Converter no caixa" leva o orçamento ao carrinho; a
 * venda é finalizada pelo caixa e SÓ ENTÃO o orçamento é marcado `convertido` com a venda
 * (`PATCH ... { status: "convertido", convertedSaleId }`). "Cancelar orçamento" manda `cancelado`
 * (o domínio não apaga). Nenhum DELETE.
 *
 * FIX-O10D: desde a F5 o Caixa só vende com turno aberto e grava a venda pela API v2
 * (`POST /api/pos/v2/sales`, com a prévia do servidor). O turno é aberto pela tela antes do fluxo
 * (helper `openShift`, com o turno e a venda simulados em `f5-caixa-simulado`); o `convertedSaleId`
 * tem de ser o id da venda que o servidor devolveu.
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const body = await page.screenshot({ fullPage: true });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

interface QuoteRow {
  id: string; number: string; createdAt: string; validUntil: string; clientName?: string; vendor?: string;
  items: Array<{ productId: string; name: string; quantity: number; unitPrice: number }>; discount: number; total: number;
  status: "aberto" | "convertido" | "expirado" | "cancelado"; convertedSaleId?: string;
}

interface State {
  quotes: QuoteRow[];
  calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }>;
}

function newState(): State {
  const base = { createdAt: "2026-12-02T12:00:00.000Z", validUntil: "2026-12-09", discount: 0 };
  return {
    quotes: [
      { ...base, id: "q-1", number: "0001", clientName: "Maria Cliente", vendor: "Lucas", items: [{ productId: "p-corte", name: "Corte", quantity: 1, unitPrice: 60 }], total: 60, status: "aberto" },
      { ...base, id: "q-2", number: "0002", items: [{ productId: "p-pomada", name: "Pomada", quantity: 2, unitPrice: 20 }], total: 40, status: "aberto" },
      { ...base, id: "q-3", number: "0003", items: [], total: 15, status: "cancelado" },
    ],
    calls: [],
  };
}

async function fulfill(route: Route, status: number, data: unknown) {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": route.request().headers().origin ?? "*", "access-control-allow-credentials": "true" },
    body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
  });
}

async function mockPos(page: Page, state: State) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body = (() => { try { return request.postDataJSON() as Record<string, unknown>; } catch { return null; } })();
    if (path.startsWith("/api/pos/")) state.calls.push({ method, path, body });
    if (path === "/api/pos/register/current") {
      return fulfill(route, 200, { id: "reg-1", operator: "Caixa A", openedAt: "2026-12-02T11:00:00.000Z", initialAmount: 100, status: "aberto" });
    }
    if (path === "/api/pos/advanced" && method === "GET") {
      return fulfill(route, 200, { audit: [], suspended: [], quotes: state.quotes, returns: [], commissionRules: [], commissions: [], operators: [] });
    }
    if (path === "/api/pos/advanced/audit" && method === "POST") return fulfill(route, 200, { id: "audit-1", ...body });
    const quotePatch = /^\/api\/pos\/advanced\/quotes\/([^/]+)$/u.exec(path);
    if (quotePatch && method === "PATCH") {
      const quote = state.quotes.find((row) => row.id === decodeURIComponent(quotePatch[1]!));
      if (!quote) return fulfill(route, 404, { code: "POS_ADVANCED_RECORD_NOT_FOUND", message: "Orçamento do PDV não encontrado." });
      quote.status = body?.status as QuoteRow["status"];
      if (typeof body?.convertedSaleId === "string") quote.convertedSaleId = body.convertedSaleId;
      return fulfill(route, 200, quote);
    }
    if (quotePatch && method === "DELETE") return fulfill(route, 500, { code: "UNEXPECTED_DELETE", message: "O PDV não deve apagar orçamento." });
    return route.fallback();
  });
}

test.describe("F2-F2 Orçamentos do PDV (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta.");

  test("converter no caixa: carrinho, venda finalizada e só então convertido com a venda; cancelar sem apagar", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await preparePersonaSession(context, apiUrl, "dono", "comercio");
    const state = newState();
    await mockPos(page, state);
    const pos = await mockPosShiftAndSale(page, apiUrl, state.calls);

    // Desde a F5 o Caixa só vende com turno aberto: abre pela tela (Caixa › Venda) antes do fluxo.
    await openShift(page, "100,00");
    await page.getByRole("tab", { name: "Avançado" }).click();
    await page.getByRole("tab", { name: "Orçamentos" }).click();
    const linha1 = page.getByRole("row", { name: /0001/u });
    await expect(linha1.getByText("Aberto")).toBeVisible();
    await expect(page.getByRole("row", { name: /0003/u }).getByText("Cancelado")).toBeVisible();
    await expect(page.getByRole("button", { name: /Excluir/u })).toHaveCount(0);
    const violations = (await new AxeBuilder({ page }).withTags(TAGS).include("main").analyze()).violations
      .filter((v) => v.nodes.some((n) => n.target.join(" ").includes("table")))
      .map((v) => v.id);
    expect(violations).toEqual([]);
    await capture(page, testInfo, "01-orcamentos-do-pdv");

    // Cancelar: PATCH cancelado (nenhum DELETE).
    await page.getByRole("row", { name: /0002/u }).getByRole("button", { name: "Cancelar orçamento" }).click();
    await expect.poll(() => state.calls.some((call) => call.method === "PATCH" && call.path.endsWith("/q-2") && call.body?.status === "cancelado")).toBe(true);

    // Converter: o orçamento vai para o carrinho; nada é marcado ainda.
    await linha1.getByRole("button", { name: "Converter no caixa" }).click();
    // Nome exato: desde a F5 há também as abas "Vendas do turno" e "Vendas suspensas".
    await expect(page.getByRole("tab", { name: "Venda", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("region", { name: "Origem da venda" })).toContainText("Orçamento 0001: o carrinho veio daqui.");
    await expect(page.getByText("Corte").first()).toBeVisible();
    expect(state.calls.some((call) => call.path.endsWith("/q-1"))).toBe(false);
    await capture(page, testInfo, "02-orcamento-no-carrinho");

    // Finaliza a venda no caixa → orçamento convertido com a venda.
    await payAndFinish(page, "dinheiro", "60,00");
    expect(pos.sales).toHaveLength(1);
    const saleId = pos.sales[0]!.id;
    await expect.poll(() => state.calls.find((call) => call.method === "PATCH" && call.path.endsWith("/q-1"))?.body ?? null)
      .toEqual({ status: "convertido", convertedSaleId: saleId });
    const finalize = state.calls.findIndex((call) => call.method === "POST" && call.path === "/api/pos/v2/sales");
    const patch = state.calls.findIndex((call) => call.method === "PATCH" && call.path.endsWith("/q-1"));
    expect(finalize).toBeGreaterThanOrEqual(0);
    expect(patch).toBeGreaterThan(finalize);
    expect(state.calls.some((call) => call.method === "DELETE")).toBe(false);
    await capture(page, testInfo, "03-venda-finalizada-orcamento-convertido");
    expect(external).toEqual([]);
  });
});
