import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";

import type { ReportQuery } from "./api";
import { ACCESS, makeExport, renderReports } from "./test-utils-envios";

const exportLibraryReport = vi.hoisted(() => vi.fn());
const formats = vi.hoisted(() => ({ list: [{ format: "csv", label: "Exportar CSV" }, { format: "xlsx", label: "Exportar Excel (XLSX)" }] as Array<{ format: string; label: string }> }));
vi.mock("./api", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api")>();
  return { ...original, exportLibraryReport, get EXPORT_FORMATS() { return formats.list; } };
});
const requestReportExport = vi.hoisted(() => vi.fn());
vi.mock("./api-exports", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-exports")>()), requestReportExport }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const accessState = vi.hoisted(() => ({ access: null as EffectiveAccess | null }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...real, useAccess: () => ({ access: accessState.access, status: "ready" as const, can: (resource: AccessResource, action: AccessAction = "view") => real.canAccess(accessState.access, resource, action) }) };
});

import { ExportButton } from "./ExportButton";

const QUERY: ReportQuery = { preset: "mes_atual", from: "", to: "", comparison: "nenhuma", page: 1, pageSize: 50, filters: { canal: "todos", agruparPor: "canal" } };
const PERIOD = { from: "2026-12-01", to: "2026-12-21" };

function mount(props: { query?: ReportQuery; period?: typeof PERIOD | null; disabled?: boolean } = {}) {
  return renderReports(<ExportButton reportKey="vendas" query={QUERY} period={PERIOD} {...props} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.access = ACCESS.dono;
  formats.list = [{ format: "csv", label: "Exportar CSV" }, { format: "xlsx", label: "Exportar Excel (XLSX)" }];
  exportLibraryReport.mockResolvedValue(new Blob(["a;b"], { type: "text/csv" }));
  requestReportExport.mockResolvedValue({ export: makeExport({ status: "pendente", rowCount: null }), replayed: false });
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:relatorio"), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  setViewport(1280);
});

describe("ExportButton — exportar pelo servidor (REQ-F6-016)", () => {
  it("os botões vêm da lista de formatos da tela: CSV e Excel, e nenhum PDF enquanto a lista não o tiver", () => {
    mount();
    const group = screen.getByRole("group", { name: "Exportar" });
    expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual(["Exportar CSV", "Exportar Excel (XLSX)"]);
    expect(screen.queryByRole("button", { name: /PDF/iu })).toBeNull();
  });

  it("quando a junção do PDF põe uma linha na lista, o botão aparece sozinho e pede o formato pdf ao servidor", async () => {
    formats.list = [...formats.list, { format: "pdf", label: "Exportar PDF" }];
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar PDF" }));
    await waitFor(() => expect(exportLibraryReport).toHaveBeenCalledWith("vendas", "pdf", QUERY));
  });

  it("clicar baixa na hora o arquivo do servidor, com o mesmo período e filtros da tela, e avisa", async () => {
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(exportLibraryReport).toHaveBeenCalledWith("vendas", "csv", QUERY));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Arquivo gerado pelo servidor e salvo no seu aparelho.");
    expect(requestReportExport).not.toHaveBeenCalled();
  });

  it("mais de 5.000 linhas: pede em segundo plano e diz 'Vamos gerar em segundo plano', com o caminho para a aba Exportações", async () => {
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "O relatório tem mais de 5.000 linhas para baixar na hora."));
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar Excel (XLSX)" }));

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("Vamos gerar em segundo plano");
    expect(notice).toHaveTextContent("7 dias");
    expect(within(notice).getByRole("link", { name: "Ver exportações" })).toHaveAttribute("href", "/dashboard/relatorios?aba=exportacoes");
    expect(requestReportExport).toHaveBeenCalledWith(expect.objectContaining({ reportKey: "vendas", format: "xlsx", query: QUERY, idempotencyKey: expect.stringMatching(/^[\x21-\x7e]{16,128}$/u) }));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("pedir de novo o mesmo arquivo reaproveita a chave de repetição (o servidor devolve o mesmo pedido)", async () => {
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "Grande demais."));
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Exportar Excel (XLSX)" }));
    await screen.findByRole("status");
    await user.click(screen.getByRole("button", { name: "Exportar Excel (XLSX)" }));
    await waitFor(() => expect(requestReportExport).toHaveBeenCalledTimes(2));
    const keys = requestReportExport.mock.calls.map(([input]) => (input as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it.each(["falhou", "expirado", "pronto"] as const)("FIX-F6-W5: a chave antiga devolveu um pedido já encerrado (%s) → faz um pedido NOVO; nunca diz que vai gerar sem gerar", async (status) => {
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "Grande demais."));
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await screen.findByRole("status");
    requestReportExport.mockResolvedValueOnce({ export: makeExport({ status }), replayed: true });
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(requestReportExport).toHaveBeenCalledTimes(3));
    const keys = requestReportExport.mock.calls.map(([input]) => (input as { idempotencyKey: string }).idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(await screen.findByRole("status")).toHaveTextContent("Vamos gerar em segundo plano");
  });

  it("FIX-F6-W5: o dia virou e a mesma chave passou a ser outro período (409) → pede de novo com chave nova, sem erro", async () => {
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "Grande demais."));
    mount();
    requestReportExport.mockRejectedValueOnce(apiError(409, "REPORT_IDEMPOTENCY_CONFLICT", "Essa chave de repetição já foi usada num pedido diferente."));
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar CSV" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Vamos gerar em segundo plano");
    expect(requestReportExport).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("o servidor recusou o pedido em segundo plano: mostra a mensagem dele e não diz que vai gerar", async () => {
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "Grande demais."));
    requestReportExport.mockRejectedValue(new ApiError({ code: "server", httpStatus: 503, message: "O armazenamento de arquivos não está disponível, então nada foi exportado." }));
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("O armazenamento de arquivos não está disponível, então nada foi exportado."));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("outro erro do servidor (ex.: período inválido) mostra a mensagem dele com a próxima ação", async () => {
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_PERIOD_INVALID", "A DRE é por mês inteiro. Escolha o mês anterior."));
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A DRE é por mês inteiro. Escolha o mês anterior."));
    expect(requestReportExport).not.toHaveBeenCalled();
  });

  it("os botões ficam desligados enquanto o relatório da tela não está pronto (disabled)", () => {
    mount({ disabled: true });
    expect(screen.getByRole("button", { name: "Exportar CSV" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Exportar Excel (XLSX)" })).toBeDisabled();
  });

  it("quem não tem 'relatórios: ver' não vê nenhum botão de exportar (R-F6-18)", () => {
    accessState.access = ACCESS.semRelatorios;
    mount();
    expect(screen.queryByRole("group", { name: "Exportar" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Exportar/u })).toBeNull();
  });

  it("acessível e em 390 px: botões de 44 px, um embaixo do outro", async () => {
    setViewport(390);
    exportLibraryReport.mockRejectedValue(apiError(422, "REPORT_EXPORT_TOO_LARGE_SYNC", "Grande demais."));
    const { container } = mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Exportar CSV" }));
    await screen.findByRole("status");
    expect(screen.getByRole("button", { name: "Exportar CSV" }).className).toMatch(/\bh-11\b/u);
    expect(screen.getByRole("group", { name: "Exportar" }).className).toMatch(/\bflex-col\b/u);
    await expectNoAxeViolations(container);
  });
});
