import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, ok } from "@/test/parties";

import {
  downloadSalesReportCsv,
  financeRecordHref,
  getSalesReport,
  listPartyReceivablesPage,
  monthToDate,
  saleDocumentHref,
  saleOriginOf,
  salesReportKeys,
} from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);

const REPORT = {
  from: "2026-12-01",
  to: "2026-12-02",
  groupBy: "dia",
  kind: "venda",
  totals: { count: 2, grossCents: 31000, discountCents: 1000, netCents: 30000, averageTicketCents: 15000, receivableOpenCents: 20000, receivedCents: 10000 },
  groups: [{ key: "2026-12-01", label: "01/12/2026", count: 2, netCents: 30000 }],
  reconciliation: { salesNetCents: 30000, receivablesCents: 30000, differenceCents: 0 },
  restricted: false,
  generatedAt: "2026-12-02T12:00:00.000Z",
  source: "vendas confirmadas + contas a receber vinculadas",
};

describe("api do relatório de vendas (F2-G8)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mocked)) fn.mockReset();
  });

  it("pede o resumo com período e agrupamento e devolve só o data", async () => {
    mocked.get.mockResolvedValue(ok(REPORT));
    const report = await getSalesReport({ from: "2026-12-01", to: "2026-12-02", groupBy: "vendedor" });
    expect(report.totals.netCents).toBe(30000);
    expect(mocked.get).toHaveBeenCalledWith("/api/sales/reports/summary", expect.objectContaining({
      query: { from: "2026-12-01", to: "2026-12-02", groupBy: "vendedor", kind: "venda" },
    }));
  });

  it("resposta fora do contrato (sem totais/grupos) vira erro, nunca tela quebrada nem zero inventado", async () => {
    mocked.get.mockResolvedValue({ data: [] });
    await expect(getSalesReport({ from: "2026-12-01", to: "2026-12-02", groupBy: "dia" })).rejects.toMatchObject({ code: "parse" });
    mocked.get.mockResolvedValue(ok({ ...REPORT, totals: { ...REPORT.totals, netCents: "100" } }));
    await expect(getSalesReport({ from: "2026-12-01", to: "2026-12-02", groupBy: "dia" })).rejects.toMatchObject({ code: "parse" });
  });

  it("CSV: mesma consulta na rota .csv, como arquivo (blob)", async () => {
    const blob = new Blob(["x"]);
    mocked.get.mockResolvedValue(blob);
    await expect(downloadSalesReportCsv({ from: "2026-12-01", to: "2026-12-02", groupBy: "mes" })).resolves.toBe(blob);
    expect(mocked.get).toHaveBeenCalledWith("/api/sales/reports/summary.csv", expect.objectContaining({
      query: { from: "2026-12-01", to: "2026-12-02", groupBy: "mes", kind: "venda" },
      responseType: "blob",
    }));
  });

  it("títulos da pessoa: rota própria da F2-FIX7, paginada, sem filtrar no navegador", async () => {
    mocked.get.mockResolvedValue(ok({
      items: [{ id: "f1", description: "Venda nº 12 · parcela 1/1", amountCents: 15990, paidCents: 0, openCents: 15990, dueDate: "2026-12-10", status: "aberta", origin: "venda", saleId: "s-12", saleNumber: 12, installment: 1, installments: 1 }],
      total: 21,
      page: 2,
      pageSize: 20,
    }));
    const page = await listPartyReceivablesPage("p/1", { page: 2, pageSize: 20 });
    expect(mocked.get).toHaveBeenCalledWith("/api/parties/p%2F1/receivables", expect.objectContaining({ query: { page: 2, pageSize: 20 } }));
    expect(page.total).toBe(21);
    expect(page.items[0]).toMatchObject({ saleId: "s-12", saleNumber: 12, dueDate: "2026-12-10" });
  });

  it("origem venda: lê origin/saleId/saleNumber do título e ignora o resto", () => {
    expect(saleOriginOf({ origin: "venda", saleId: "s-1", saleNumber: 123 })).toEqual({ saleId: "s-1", saleNumber: 123 });
    expect(saleOriginOf({ origin: "venda", saleId: "s-1", saleNumber: "123" })).toEqual({ saleId: "s-1", saleNumber: 123 });
    expect(saleOriginOf({ origin: "venda", saleId: "s-1" })).toEqual({ saleId: "s-1", saleNumber: null });
    expect(saleOriginOf({ origin: "manual", saleId: "s-1", saleNumber: 1 })).toBeNull();
    expect(saleOriginOf({ origin: "venda" })).toBeNull();
    expect(saleOriginOf(null)).toBeNull();
  });

  it("links: venda abre no detalhe de Vendas; título abre no Financeiro", () => {
    expect(saleDocumentHref("a b")).toBe("/dashboard/vendas?documento=a%20b");
    expect(financeRecordHref("f/1")).toBe("/dashboard/financeiro?registro=f%2F1");
  });

  it("período padrão: do dia 1 do mês até hoje (Brasília)", () => {
    expect(monthToDate(new Date("2026-12-02T15:00:00.000Z"), "America/Sao_Paulo")).toEqual({ from: "2026-12-01", to: "2026-12-02" });
    // 23h30 de 30/11 em Brasília ainda é novembro (UTC já é dezembro).
    expect(monthToDate(new Date("2026-12-01T02:30:00.000Z"), "America/Sao_Paulo")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("chaves levam a empresa: trocar de empresa não mostra o relatório da anterior", () => {
    const params = { from: "2026-12-01", to: "2026-12-02", groupBy: "dia" as const };
    expect(salesReportKeys.summary("A", params)).not.toEqual(salesReportKeys.summary("B", params));
  });
});
