import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import type { ReportQuery } from "./api";
import {
  exportErrorMessage, exportFailureText, exportFilters, isTooLargeForNow, listReportExports,
  openDownloadLink, reportExportDownloadLink, requestReportExport, saveBlobAs,
} from "./api-exports";
import { makeExport } from "./test-utils-envios";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocked = apiMock(api);

const QUERY: ReportQuery = { preset: "mes_anterior", from: "", to: "", comparison: "periodo_anterior", page: 3, pageSize: 50, filters: { canal: "todos", agruparPor: "canal", vazio: "" } };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("api-exports — rotas da D2 como o servidor responde", () => {
  it("lista: GET /api/reports/exports?limit=50 e devolve os itens e o fuso quando o servidor manda", async () => {
    routeApi(mocked, { get: () => ok({ items: [makeExport()], timeZone: "America/Manaus", capabilities: { seeAll: true } }) });
    const list = await listReportExports();
    expect(mocked.get).toHaveBeenCalledWith("/api/reports/exports", expect.objectContaining({ query: { limit: "50" } }));
    expect(list.items).toHaveLength(1);
    expect([list.capabilities, list.items[0]?.capabilities]).toEqual([{ seeAll: true }, { download: true }]);
    expect(list.items[0]?.rowCount).toBe(5001);
    expect(list.timeZone).toBe("America/Manaus");
  });

  it("lista sem fuso na resposta: o fuso fica nulo (a tela usa o padrão do produto e diz qual)", async () => {
    routeApi(mocked, { get: () => ok({ items: [], capabilities: { seeAll: false } }) });
    expect((await listReportExports()).timeZone).toBeNull();
  });

  it("resposta fora do contrato vira erro, nunca lista vazia", async () => {
    routeApi(mocked, { get: () => ok({ items: [{ id: "x", status: "inventado" }] }) });
    await expect(listReportExports()).rejects.toMatchObject({ code: "parse" });
    routeApi(mocked, { get: () => ok({ nada: true }) });
    await expect(listReportExports()).rejects.toBeInstanceOf(ApiError);
    // FIX-F6-RISCO c: sem o que o servidor permite, a tela não chuta.
    for (const data of [{ items: [makeExport()] }, { items: [{ ...makeExport(), capabilities: undefined }], capabilities: { seeAll: true } }]) {
      routeApi(mocked, { get: () => ok(data) });
      await expect(listReportExports()).rejects.toMatchObject({ code: "parse" });
    }
  });

  it("pedido em segundo plano: POST com fonte, formato, período e filtros da tela, sem página nem comparação", async () => {
    routeApi(mocked, { post: () => ok({ export: makeExport({ status: "pendente", rowCount: null }), replayed: false }) });
    const result = await requestReportExport({ reportKey: "vendas", format: "xlsx", query: QUERY, idempotencyKey: "relatorio-exportacao_chave-0001" });
    expect(mocked.post).toHaveBeenCalledWith("/api/reports/exports", {
      source: { kind: "biblioteca", reportKey: "vendas" },
      format: "xlsx",
      filters: { preset: "mes_anterior", canal: "todos", agruparPor: "canal" },
      idempotencyKey: "relatorio-exportacao_chave-0001",
    }, expect.anything());
    expect(result.export.status).toBe("pendente");
    expect(result.replayed).toBe(false);
  });

  it("período personalizado leva as duas datas; os demais não levam data nenhuma", () => {
    expect(exportFilters({ ...QUERY, preset: "personalizado", from: "2026-11-01", to: "2026-11-30" })).toEqual({ preset: "personalizado", from: "2026-11-01", to: "2026-11-30", canal: "todos", agruparPor: "canal" });
    expect(exportFilters(QUERY)).toEqual({ preset: "mes_anterior", canal: "todos", agruparPor: "canal" });
  });

  it("repetição com a mesma chave: o servidor responde replayed e a tela repassa", async () => {
    routeApi(mocked, { post: () => ok({ export: makeExport(), replayed: true }) });
    const result = await requestReportExport({ reportKey: "vendas", format: "csv", query: QUERY, idempotencyKey: "relatorio-exportacao_chave-0001" });
    expect(result.replayed).toBe(true);
  });

  it("download: pede o LINK em JSON (modo=link); o navegador nunca segue o 302 por fetch, que o storage de outra origem recusa", async () => {
    routeApi(mocked, { get: () => ok({ url: "https://arquivos.test/a.csv?assinatura=SINTETICO", expiresInSeconds: 300, expiresAt: "2026-12-22T13:35:00.000Z" }) });
    await expect(reportExportDownloadLink("aaaaaaaa-1111-4111-8111-111111111111")).resolves.toEqual({ url: "https://arquivos.test/a.csv?assinatura=SINTETICO", expiresAt: "2026-12-22T13:35:00.000Z" });
    expect(mocked.get).toHaveBeenCalledWith("/api/reports/exports/aaaaaaaa-1111-4111-8111-111111111111/download", expect.objectContaining({ query: { modo: "link" } }));
    expect(mocked.get.mock.calls[0]?.[1]).not.toHaveProperty("responseType");
  });

  it("link fora do contrato (sem endereço, sem vencimento ou que não é http/https) vira erro e nada é aberto", async () => {
    for (const data of [{}, { url: "https://arquivos.test/a.csv" }, { url: "javascript:alert(1)", expiresAt: "2026-12-22T13:35:00.000Z" }, { url: "/relativo.csv", expiresAt: "2026-12-22T13:35:00.000Z" }]) {
      routeApi(mocked, { get: () => ok(data) });
      await expect(reportExportDownloadLink("aaaaaaaa-1111-4111-8111-111111111111")).rejects.toMatchObject({ code: "parse" });
    }
  });

  it("abrir o link clica numa âncora para o endereço do storage (o nome do arquivo é o que o servidor mandou) e a tira da página", () => {
    const opened: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { opened.push(`${this.href} ${this.rel} ${String(this.isConnected)}`); });
    openDownloadLink("https://arquivos.test/a.csv?assinatura=SINTETICO");
    expect(opened).toEqual(["https://arquivos.test/a.csv?assinatura=SINTETICO noopener noreferrer true"]);
    expect(document.querySelector("a")).toBeNull();
    click.mockRestore();
  });
  it("salvar o arquivo cria o endereço temporário, clica no link e libera o endereço depois", () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => "blob:arquivo");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const blob = new Blob(["x"]);
    saveBlobAs(blob, "relatorio.csv");
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:arquivo");
    click.mockRestore();
    vi.useRealTimers();
  });
});

describe("api-exports — erros do servidor", () => {
  it("só o 422 'grande demais para baixar na hora' manda o pedido para o segundo plano", () => {
    expect(isTooLargeForNow(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "Mais de 5.000 linhas."))).toBe(true);
    expect(isTooLargeForNow(apiError(422, "REPORT_PERIOD_INVALID", "Período inválido."))).toBe(false);
    expect(isTooLargeForNow(new ApiError({ code: "validation", httpStatus: 422, message: "sem código" }))).toBe(false);
    expect(isTooLargeForNow(new Error("x"))).toBe(false);
  });

  it("a mensagem do servidor (em português, com a próxima ação) é a que aparece", () => {
    expect(exportErrorMessage(apiError(410, "REPORT_EXPORT_EXPIRED", "O arquivo desta exportação venceu (ele fica 7 dias). Peça a exportação de novo."))).toBe("O arquivo desta exportação venceu (ele fica 7 dias). Peça a exportação de novo.");
    expect(exportErrorMessage(new ApiError({ code: "network", message: "x" }))).toBe("Confira a internet e tente de novo.");
    expect(exportErrorMessage("qualquer coisa")).toBe("Não foi possível exportar agora. Tente de novo.");
  });

  it("motivo da falha: cada código conhecido tem texto próprio com o que fazer; código novo cai no texto geral", () => {
    expect(exportFailureText("REPORT_EXPORT_SEM_ACESSO")).toMatch(/Peça acesso a quem administra/u);
    expect(exportFailureText("REPORT_EXPORT_TOO_LARGE")).toMatch(/período menor/u);
    expect(exportFailureText("REPORT_TIMEOUT")).toMatch(/demorou demais/u);
    expect(exportFailureText("CODIGO_NOVO")).toMatch(/Peça de novo/u);
    expect(exportFailureText(null)).toMatch(/Peça de novo/u);
  });
});
