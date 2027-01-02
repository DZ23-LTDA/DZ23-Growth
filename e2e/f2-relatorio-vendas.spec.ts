import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute } from "./helpers/owner-session";
import { preparePersonaSession } from "./helpers/seller-session";

/**
 * F2-G8 — relatório de vendas (F2-C8) e ligação Financeiro ↔ venda (F2-C5) no navegador real, com
 * a API simulada por `page.route` (nada sai da máquina). Cada GET do relatório é registrado para
 * conferir o contrato (período, agrupamento, `kind=venda`).
 */

const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

async function axe(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(TAGS);
  const result = await (include ? builder.include(include) : builder).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

interface State {
  differenceCents: number;
  restricted: boolean;
  gets: string[];
}

const GROUPS: Record<string, Array<{ key: string; label: string; count: number; netCents: number }>> = {
  dia: [
    { key: "2026-12-01", label: "01/12/2026", count: 2, netCents: 90_000 },
    { key: "2026-12-02", label: "02/12/2026", count: 1, netCents: 30_000 },
  ],
  vendedor: [
    { key: "v1", label: "Ana Souza", count: 2, netCents: 100_000 },
    { key: "v2", label: "Bruno Lima", count: 1, netCents: 20_000 },
  ],
};

function report(state: State, groupBy: string, from: string, to: string) {
  const net = 120_000;
  return {
    from, to, groupBy, kind: "venda",
    totals: {
      count: 3, grossCents: 125_050, discountCents: 5_050, netCents: net, averageTicketCents: 40_000,
      receivableOpenCents: state.restricted ? null : 80_000, receivedCents: state.restricted ? null : 40_000,
    },
    groups: GROUPS[groupBy] ?? GROUPS.dia,
    reconciliation: state.restricted
      ? { salesNetCents: net, receivablesCents: null, differenceCents: null }
      : { salesNetCents: net, receivablesCents: net - state.differenceCents, differenceCents: state.differenceCents },
    restricted: state.restricted,
    generatedAt: "2026-12-02T12:00:00.000Z",
    source: "vendas confirmadas + contas a receber vinculadas",
  };
}

// F3-J3: o Financeiro passou ao domínio novo (F3-I1/C6): a lista vem de GET /api/finance/titles e a edição de
// GET /api/finance/documents/:id. Os dados abaixo seguem esses contratos (src/features/finance/api.ts).
const DOC_VENDA = "eeeeeeee-0000-4000-8000-0000000000a1";
const DOC_MANUAL = "eeeeeeee-0000-4000-8000-0000000000a2";
const PARTY = "dddddddd-0000-4000-8000-0000000000a1";
function title(id: string, documentId: string, extra: Record<string, unknown>) {
  return {
    installmentId: id, documentId, direction: "receber", number: 1, installments: 1, partyId: PARTY, partyName: "Padaria Sol",
    documentNumber: null, competenceDate: "2026-12-01", dueDate: "2026-12-10", amountCents: 5_000, paidCents: 0, openCents: 5_000,
    status: "aberta", overdue: false, origin: "manual", originRef: null, originLabel: "Lançamento manual", documentStatus: "ativo",
    categoryIds: [], categoryNames: [], costCenterIds: [], costCenterNames: [], ownerId: "usuario-1", expectedBankAccountId: null,
    paymentMethod: null, dunningPaused: false, paidOn: null, createdAt: "2026-12-01T12:00:00.000Z", ...extra,
  };
}
const TITLES = [
  title("ffffffff-0000-4000-8000-0000000000a1", DOC_VENDA, {
    description: "Venda nº 123 · parcela 1/3", number: 1, installments: 3, amountCents: 33_334, openCents: 33_334,
    origin: "venda", originRef: "venda-123", originLabel: "Venda", documentNumber: "123",
  }),
  title("ffffffff-0000-4000-8000-0000000000a2", DOC_MANUAL, { description: "Aluguel do espaço", partyName: "Mercado Bom" }),
];
const SALE_DETAIL = {
  document: {
    id: DOC_VENDA, direction: "receber", partyId: PARTY, description: "Venda nº 123 · parcela 1/3", documentNumber: "123", competenceDate: "2026-12-01",
    origin: "venda", originRef: "venda-123", totalCents: 100_000, installmentsCount: 3, fineBp: 200, interestMonthlyBp: 100, status: "ativo",
    renegotiationId: null, ownerId: "usuario-1", notes: null, createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
    createdBy: "usuario-1", updatedBy: null,
  },
  originLabel: "Venda",
  locked: true,
  lockedMessage: "Este título veio da Venda nº 123. Altere pela venda.",
  allocations: [],
  installments: [{
    id: "ffffffff-0000-4000-8000-0000000000a1", documentId: DOC_VENDA, number: 1, dueDate: "2026-12-10", amountCents: 33_334, discountCents: 0,
    discountUntil: null, status: "aberta", paidCents: 0, openCents: 33_334, expectedBankAccountId: null, paymentMethod: null, ownerId: "usuario-1",
    dunningPaused: false, cancelledAt: null, cancelReason: null, createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
    createdBy: "usuario-1", updatedBy: null,
  }],
  settlements: [],
  attachments: [],
  historyPath: `/api/audit/records/fin_documents/${DOC_VENDA}`,
};

async function fulfill(route: Route, status: number, data: unknown) {
  const origin = route.request().headers().origin ?? "*";
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": origin, "access-control-allow-credentials": "true" },
    body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
  });
}

async function mockApi(page: Page, state: State) {
  await page.route(`${apiUrl}/api/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fallback();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/sales/reports/summary" && request.method() === "GET") {
      state.gets.push(url.search);
      const groupBy = url.searchParams.get("groupBy") ?? "dia";
      return fulfill(route, 200, report(state, groupBy, url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? ""));
    }
    if (path === "/api/sales/reports/summary.csv" && request.method() === "GET") {
      state.gets.push(`csv${url.search}`);
      return route.fulfill({
        status: 200,
        contentType: "text/csv; charset=utf-8",
        headers: {
          "access-control-allow-origin": request.headers().origin ?? "*",
          "access-control-allow-credentials": "true",
          "content-disposition": 'attachment; filename="vendas.csv"',
        },
        body: "﻿Grupo;Vendas;Valor líquido (R$)\r\n01/12/2026;2;900,00\r\n02/12/2026;1;300,00\r\nTotal;3;1200,00\r\n",
      });
    }
    if (request.method() === "GET" && path === "/api/finance/titles") {
      const totals = { amountCents: TITLES.reduce((sum, item) => sum + item.amountCents, 0), paidCents: 0, openCents: TITLES.reduce((sum, item) => sum + item.openCents, 0), overdueCents: 0 };
      return fulfill(route, 200, { items: TITLES, total: TITLES.length, page: 1, pageSize: 50, totals, partial: false });
    }
    if (request.method() === "GET" && path === `/api/finance/documents/${DOC_VENDA}`) return fulfill(route, 200, { document: SALE_DETAIL });
    if (request.method() === "GET" && path === "/api/finance/settings") return fulfill(route, 200, { settings: {} });
    if (request.method() === "GET" && path === `/api/parties/${PARTY}`) return fulfill(route, 200, { id: PARTY, name: "Padaria Sol", kind: "pj" });
    if (request.method() === "GET" && path.startsWith("/api/finance/")) return fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 50 });
    return route.fallback();
  });
}

async function openReports(page: Page, state: State, contextSetup: () => Promise<string[]>) {
  const external = await contextSetup();
  await mockApi(page, state);
  await openRoute(page, "/dashboard/relatorios");
  const section = page.getByRole("region", { name: "Vendas" });
  await expect(section.getByRole("group", { name: "Valor líquido" })).toContainText("R$ 1.200,00");
  return { section, external };
}

test.describe("F2-G8 relatório de vendas e Financeiro ↔ venda (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("dono: totais do servidor, diferença em alerta, agrupar por vendedor, tabela equivalente e CSV", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop; 390 px tem teste próprio abaixo.");
    const state: State = { differenceCents: 1, restricted: false, gets: [] };
    const { section, external } = await openReports(page, state, () => preparePersonaSession(context, apiUrl, "dono", "comercio"));

    expect(state.gets[0]).toMatch(/from=\d{4}-\d{2}-01&to=\d{4}-\d{2}-\d{2}&groupBy=dia&kind=venda/u);
    await expect(section.getByRole("group", { name: "A receber em aberto" })).toContainText("R$ 800,00");
    const alerta = section.getByRole("alert");
    await expect(alerta).toContainText("As vendas e as contas a receber não batem");
    await expect(alerta).toContainText("diferença de R$ 0,01");
    await expect(alerta.getByRole("link", { name: "Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro");
    await expect(section.getByRole("table", { name: "Vendas por dia" }).getByRole("row", { name: /01\/12\/2026/u })).toContainText("R$ 900,00");
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "01-relatorio-vendas-dono", true);

    await section.getByLabel("Agrupar por").selectOption("vendedor");
    const tabela = section.getByRole("table", { name: "Vendas por vendedor" });
    await expect(tabela.getByRole("row", { name: /Ana Souza/u })).toContainText("R$ 1.000,00");
    expect(state.gets.at(-1)).toContain("groupBy=vendedor");
    await capture(page, testInfo, "02-relatorio-por-vendedor", true);

    // Período invertido: aviso no campo, nada pedido.
    const antes = state.gets.length;
    await section.getByLabel("De", { exact: true }).fill("2026-12-30");
    await section.getByLabel("Até", { exact: true }).fill("2026-12-01");
    await expect(section.getByText("A data inicial vem depois da final.")).toBeVisible();
    await expect(section.getByRole("button", { name: "Exportar CSV" })).toBeDisabled();
    expect(state.gets.length).toBe(antes);
    await section.getByLabel("De", { exact: true }).fill("2026-11-01");

    // CSV vem do servidor, com o mesmo período e agrupamento.
    const downloadPromise = page.waitForEvent("download");
    await section.getByRole("button", { name: "Exportar CSV" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("vendas-2026-11-01-a-2026-12-01.csv");
    const csv = readFileSync((await download.path())!, "utf-8");
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("Grupo;Vendas;Valor líquido (R$)");
    expect(state.gets.at(-1)).toBe("csv?from=2026-11-01&to=2026-12-01&groupBy=vendedor&kind=venda");
    expect(external).toEqual([]);
  });

  // O preset "vendedor" não abre Relatórios (sem `reports`); quem decide o "restrito" é o servidor
  // (`restricted: true` para quem não vê TODAS as contas a receber). Aqui a resposta restrita é simulada.
  test("recebíveis restritos pelo servidor aparecem como '—', sem alerta falso", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const state: State = { differenceCents: 0, restricted: true, gets: [] };
    const { section, external } = await openReports(page, state, () => preparePersonaSession(context, apiUrl, "dono", "comercio"));
    for (const name of ["A receber em aberto", "Recebido"]) {
      const group = section.getByRole("group", { name });
      await expect(group).toContainText("—");
      await expect(group).toContainText("Restrito ao seu perfil");
    }
    await expect(section.getByRole("alert")).toHaveCount(0);
    await expect(section.getByText("A conferência com as contas a receber não aparece para o seu perfil.")).toBeVisible();
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "03-relatorio-recebiveis-restritos", true);
    expect(external).toEqual([]);
  });

  test("Financeiro: título da venda mostra 'Venda nº 123', não se exclui e trava valor e cliente", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Roda no projeto desktop.");
    const external = await preparePersonaSession(context, apiUrl, "dono", "comercio");
    await mockApi(page, { differenceCents: 0, restricted: false, gets: [] });
    await openRoute(page, "/dashboard/financeiro");
    await page.getByRole("tab", { name: "A receber" }).click();
    const tabela = page.getByTestId("finance-desktop-table");
    const linha = tabela.getByRole("row", { name: /Venda nº 123 · parcela 1\/3/u });
    await expect(linha.getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    await expect(tabela.getByRole("row", { name: /Aluguel do espaço/u }).getByRole("link")).toHaveCount(0);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "04-financeiro-titulo-da-venda", true);

    // Tela nova (F3-I1): sem menu "Ações"; título da venda não tem "Excluir" (o manual tem) e a edição trava valor e cliente.
    await expect(linha.getByRole("button", { name: /^Excluir /u })).toHaveCount(0);
    await expect(tabela.getByRole("row", { name: /Aluguel do espaço/u }).getByRole("button", { name: "Excluir Aluguel do espaço" })).toBeVisible();
    await linha.getByRole("button", { name: "Editar Venda nº 123 · parcela 1/3" }).click();
    const dialogo = page.getByRole("dialog", { name: "Editar lançamento" });
    await expect(dialogo.getByText("Este título veio da Venda nº 123. Altere pela venda.")).toBeVisible();
    await expect(dialogo.getByLabel("Valor (R$)")).toBeDisabled();
    await expect(dialogo.getByLabel("Cliente")).toBeDisabled();
    await expect.poll(() => dialogo.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
    expect(await axe(page, '[role="dialog"]')).toEqual([]);
    await capture(page, testInfo, "05-financeiro-edicao-travada");
    expect(external).toEqual([]);
  });

  test("390 px: relatório e Financeiro sem rolagem lateral, axe limpo", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const state: State = { differenceCents: 2_500, restricted: false, gets: [] };
    const { section, external } = await openReports(page, state, () => preparePersonaSession(context, apiUrl, "dono", "comercio"));
    await expect(section.getByRole("alert")).toContainText("diferença de R$ 25,00");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "06-relatorio-390", true);

    await openRoute(page, "/dashboard/financeiro");
    await page.getByRole("tab", { name: "A receber" }).click();
    const lista = page.getByTestId("finance-mobile-list");
    await expect(lista.getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "07-financeiro-390", true);
    expect(external).toEqual([]);
  });
});
