import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import { SINTETICO_METRIC, sinteticoResult, sinteticoSummary } from "./test-utils";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ api: { get } }));

import {
  EXPORT_FORMATS, exportFileName, exportLibraryReport, getMetricDefinition, getOperationalSummary, isReportResult, listMetricCatalog,
  listReportLibrary, reportQueryParams, runLibraryReport, type ReportQuery,
} from "./api";

const QUERY: ReportQuery = { preset: "mes_atual", from: "", to: "", comparison: "nenhuma", page: 1, pageSize: 50, filters: { canal: "todos", agruparPor: "canal" } };

beforeEach(() => get.mockReset());

describe("api dos relatórios — só HTTP e conferência de formato", () => {
  it("a consulta usa preset, comparação e página; datas só no personalizado; filtros vazios não vão", () => {
    expect(reportQueryParams(QUERY)).toEqual({ preset: "mes_atual", comparison: "nenhuma", page: "1", pageSize: "50", canal: "todos", agruparPor: "canal" });
    expect(reportQueryParams({ ...QUERY, preset: "personalizado", from: "2026-12-01", to: "2026-12-10", filters: { data: "" } }))
      .toEqual({ preset: "personalizado", from: "2026-12-01", to: "2026-12-10", comparison: "nenhuma", page: "1", pageSize: "50" });
  });

  it("a exportação leva o período e os filtros da tela, sem página nem comparação (o arquivo traz tudo)", async () => {
    get.mockResolvedValue(new Blob(["x"]));
    await exportLibraryReport("vendas", "xlsx", { ...QUERY, comparison: "ano_anterior", page: 3 });
    expect(get).toHaveBeenCalledWith("/api/reports/library/vendas/export", expect.objectContaining({
      query: { format: "xlsx", preset: "mes_atual", canal: "todos", agruparPor: "canal" }, responseType: "blob",
    }));
  });

  it("os formatos de exportação são os que o servidor aceita: CSV, Excel e PDF (E2)", () => {
    expect(EXPORT_FORMATS.map((entry) => entry.format)).toEqual(["csv", "xlsx", "pdf"]);
    expect(EXPORT_FORMATS.map((entry) => entry.label)).toEqual(["Exportar CSV", "Exportar Excel (XLSX)", "Exportar PDF"]);
    expect(exportFileName("vendas", "csv", { from: "2026-12-01", to: "2026-12-21" })).toBe("vendas-2026-12-01-a-2026-12-21.csv");
  });

  it("lista a biblioteca, executa o relatório e lê o catálogo, tirando o envelope do servidor", async () => {
    get.mockResolvedValueOnce({ success: true, data: { items: [{ key: "vendas", title: "Vendas por canal", module: "crm" }] } });
    expect(await listReportLibrary()).toEqual([{ key: "vendas", title: "Vendas por canal", module: "crm" }]);
    expect(get).toHaveBeenLastCalledWith("/api/reports/library", expect.objectContaining({ skipGlobalErrorHandler: true }));

    get.mockResolvedValueOnce({ success: true, data: { report: sinteticoResult() } });
    expect((await runLibraryReport("vendas", QUERY)).totals.faturamentoCents).toBe(62000);
    expect(get).toHaveBeenLastCalledWith("/api/reports/library/vendas", expect.objectContaining({ query: expect.objectContaining({ preset: "mes_atual", canal: "todos" }) }));

    get.mockResolvedValueOnce({ success: true, data: { items: [SINTETICO_METRIC] } });
    expect(await listMetricCatalog()).toHaveLength(1);
    get.mockResolvedValueOnce({ success: true, data: { metric: SINTETICO_METRIC } });
    expect((await getMetricDefinition("vendas_faturamento")).label).toBe("Faturamento SINTETICO");
    expect(get).toHaveBeenLastCalledWith("/api/reports/metrics/vendas_faturamento", expect.anything());
  });

  it("resposta fora do contrato vira erro em português, nunca um número inventado", async () => {
    get.mockResolvedValueOnce({ success: true, data: { report: { reportKey: "vendas" } } });
    await expect(runLibraryReport("vendas", QUERY)).rejects.toMatchObject({ code: "parse" });
    get.mockResolvedValueOnce({ success: true, data: { items: "nada" } });
    await expect(listReportLibrary()).rejects.toBeInstanceOf(ApiError);
    get.mockResolvedValueOnce({ success: true, data: { summary: { blocks: 7 } } });
    await expect(getOperationalSummary({ preset: "ultimos_30_dias" })).rejects.toMatchObject({ code: "parse" });
  });

  it("isReportResult confere os campos que a tela usa", () => {
    expect(isReportResult(sinteticoResult())).toBe(true);
    expect(isReportResult({ ...sinteticoResult(), rows: "x" })).toBe(false);
    expect(isReportResult({ ...sinteticoResult(), reconciliation: null })).toBe(false);
    expect(isReportResult(null)).toBe(false);
  });

  it("o resumo operacional vem de /api/reports/indicators/operational-summary com o período pedido", async () => {
    get.mockResolvedValueOnce({ success: true, data: { summary: sinteticoSummary() } });
    const summary = await getOperationalSummary({ preset: "ultimos_30_dias" });
    expect(summary.blocks.financeiro?.receivedCents).toBe(30000);
    expect(get).toHaveBeenLastCalledWith("/api/reports/indicators/operational-summary", expect.objectContaining({ query: { preset: "ultimos_30_dias" } }));
  });
});
