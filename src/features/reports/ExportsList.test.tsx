import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";

import { ACCESS, MEMBERS, exportsFor, makeExport, renderReports } from "./test-utils-envios";

const listReportExports = vi.hoisted(() => vi.fn());
const reportExportDownloadLink = vi.hoisted(() => vi.fn());
const getReportExport = vi.hoisted(() => vi.fn());
const openDownloadLink = vi.hoisted(() => vi.fn());
vi.mock("./api-exports", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-exports")>()), listReportExports, getReportExport, reportExportDownloadLink, openDownloadLink }));
const listReportLibrary = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), listReportLibrary }));
const teamList = vi.hoisted(() => vi.fn());
vi.mock("@/services/team.service", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/team.service")>()), TeamApiClient: { list: teamList } }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const accessState = vi.hoisted(() => ({ access: null as EffectiveAccess | null }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...real, useAccess: () => ({ access: accessState.access, status: "ready" as const, can: (resource: AccessResource, action: AccessAction = "view") => real.canAccess(accessState.access, resource, action) }) };
});

import { ExportsList } from "./ExportsList";

const ID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const ID_B = "bbbbbbbb-2222-4222-8222-222222222222";

function serve(items = [makeExport()], timeZone: string | null = "America/Sao_Paulo") {
  listReportExports.mockImplementation(async () => exportsFor(accessState.access, items, timeZone));
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.access = ACCESS.dono;
  listReportLibrary.mockResolvedValue([{ key: "vendas", title: "Vendas por canal", module: "crm" }]);
  teamList.mockResolvedValue(MEMBERS);
  reportExportDownloadLink.mockResolvedValue({ url: "https://arquivos.test/a.csv", expiresAt: "2026-12-22T13:35:00.000Z" });
  setViewport(1280);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ExportsList — pedidos de exportação (REQ-F6-016, REQ-F6-017)", () => {
  it("quem não tem 'relatórios: ver' vê a tela de sem permissão e nada é pedido ao servidor", async () => {
    accessState.access = ACCESS.semRelatorios;
    renderReports(<ExportsList />);
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(listReportExports).not.toHaveBeenCalled();
  });

  it("'Gerando' → 'Pronto': a lista mostra a situação do servidor e o botão de baixar só aparece quando está pronto", async () => {
    serve([makeExport({ id: ID_A, status: "gerando", rowCount: null, byteSize: null, finishedAt: null, expiresAt: null })]);
    renderReports(<ExportsList />);
    const table = await screen.findByRole("table", { name: "Exportações" });
    expect(within(table).getByText("Gerando")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Baixar/u })).toBeNull();

    serve([makeExport({ id: ID_A, status: "pronto" })]);
    await userEvent.setup().click(screen.getByRole("button", { name: "Atualizar a lista" }));
    expect(await within(table).findByText("Pronto")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Baixar Vendas por canal em CSV" })).toBeInTheDocument();
  });

  it("enquanto há pedido na fila ou gerando, a lista pergunta de novo ao servidor sozinha (a cada 5 segundos)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve([makeExport({ id: ID_A, status: "pendente", rowCount: null, finishedAt: null, expiresAt: null })]);
    renderReports(<ExportsList />);
    expect(await screen.findByText("Na fila")).toBeInTheDocument();
    expect(listReportExports).toHaveBeenCalledTimes(1);
    serve([makeExport({ id: ID_A, status: "pronto" })]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(await screen.findByText("Pronto")).toBeInTheDocument();
    expect(listReportExports.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("pronta: data e hora do pedido no fuso da empresa, linhas, vencimento e o fuso escrito", async () => {
    serve([makeExport({ id: ID_A })], "America/Sao_Paulo");
    renderReports(<ExportsList />);
    await screen.findByRole("table", { name: "Exportações" });
    expect(screen.getByText("22/12/2026 10:30")).toBeInTheDocument();
    expect(screen.getByText("5.001")).toBeInTheDocument();
    expect(screen.getByText("Vence em 29/12/2026")).toBeInTheDocument();
    expect(screen.getByText(/Horários no fuso America\/Sao_Paulo/u)).toBeInTheDocument();
  });

  it("usa o fuso que o servidor mandou: a mesma hora em Manaus é 09:30, e o fuso aparece na tela", async () => {
    serve([makeExport({ id: ID_A })], "America/Manaus");
    renderReports(<ExportsList />);
    await screen.findByRole("table", { name: "Exportações" });
    expect(screen.getByText("22/12/2026 09:30")).toBeInTheDocument();
    expect(screen.getByText(/Horários no fuso America\/Manaus/u)).toBeInTheDocument();
  });

  it("servidor sem fuso na lista: usa o padrão do produto e diz qual é (nunca esconde o fuso)", async () => {
    serve([makeExport({ id: ID_A })], null);
    renderReports(<ExportsList />);
    await screen.findByRole("table", { name: "Exportações" });
    expect(screen.getByText(/Horários no fuso America\/Sao_Paulo/u)).toBeInTheDocument();
  });

  it("expirada: 'Expirou em DD/MM/AAAA' e nenhum botão de baixar", async () => {
    serve([makeExport({ id: ID_A, status: "expirado", expiresAt: "2026-12-15T13:31:00.000Z" })]);
    renderReports(<ExportsList />);
    const table = await screen.findByRole("table", { name: "Exportações" });
    expect(within(table).getByText("Expirou em 15/12/2026")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Baixar/u })).toBeNull();
    expect(within(table).getByText(/Peça a exportação de novo/u)).toBeInTheDocument();
  });

  it("falhou: diz o motivo em português com o que fazer, sem botão de baixar", async () => {
    serve([makeExport({ id: ID_A, status: "falhou", errorCode: "REPORT_EXPORT_SEM_ACESSO", rowCount: null, expiresAt: null })]);
    renderReports(<ExportsList />);
    const table = await screen.findByRole("table", { name: "Exportações" });
    expect(within(table).getByText("Não foi gerado")).toBeInTheDocument();
    expect(within(table).getByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Baixar/u })).toBeNull();
  });

  it("baixar pede o arquivo ao servidor pela rota que reconfere o acesso e abre o link assinado que ela devolve", async () => {
    serve([makeExport({ id: ID_A })]);
    renderReports(<ExportsList />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Baixar Vendas por canal em CSV" }));
    await waitFor(() => expect(reportExportDownloadLink).toHaveBeenCalledWith(ID_A));
    await waitFor(() => expect(openDownloadLink).toHaveBeenCalledExactlyOnceWith("https://arquivos.test/a.csv"));
  });

  it("baixar depois de vencer (410) mostra a mensagem do servidor e atualiza a lista", async () => {
    serve([makeExport({ id: ID_A })]);
    reportExportDownloadLink.mockRejectedValue(apiError(410, "REPORT_EXPORT_EXPIRED", "O arquivo desta exportação venceu (ele fica 7 dias). Peça a exportação de novo."));
    renderReports(<ExportsList />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Baixar Vendas por canal em CSV" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("O arquivo desta exportação venceu (ele fica 7 dias). Peça a exportação de novo."));
    await waitFor(() => expect(listReportExports.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(openDownloadLink).not.toHaveBeenCalled();
  });

  it("relatório personalizado aparece como tal; o que a pessoa não abre aparece como 'Relatório sem acesso', nunca a chave interna nem em branco", async () => {
    serve([makeExport({ id: ID_A, sourceKind: "personalizado", reportKey: null, definitionId: "def-1", format: "xlsx" }), makeExport({ id: ID_B, reportKey: "novo_relatorio" })]);
    renderReports(<ExportsList />);
    const table = await screen.findByRole("table", { name: "Exportações" });
    expect(within(table).getByText("Relatório personalizado")).toBeInTheDocument();
    expect(await within(table).findByText("Relatório sem acesso")).toBeInTheDocument();
    expect(table).not.toHaveTextContent("novo_relatorio");
    expect(within(table).getByText("Excel")).toBeInTheDocument();
  });

  it("quem autoriza vê as exportações de toda a empresa, com 'Pedido por'; quem não autoriza não tem essa coluna", async () => {
    serve([makeExport({ id: ID_A, requestedBy: "u-dono" }), makeExport({ id: ID_B, requestedBy: "u-bruno" })]);
    const first = renderReports(<ExportsList />);
    const table = await screen.findByRole("table", { name: "Exportações" });
    expect(within(table).getByRole("columnheader", { name: "Pedido por" })).toBeInTheDocument();
    expect(within(table).getByText("Você")).toBeInTheDocument();
    expect(await within(table).findByText("Bruno Lima SINTETICO")).toBeInTheDocument();
    first.unmount();

    accessState.access = ACCESS.financeiro;
    serve([makeExport({ id: ID_A, requestedBy: "u-dono" })]);
    renderReports(<ExportsList />);
    const own = await screen.findByRole("table", { name: "Exportações" });
    expect(within(own).queryByRole("columnheader", { name: "Pedido por" })).toBeNull();
  });

  it("sem nenhuma exportação: estado vazio com o próximo passo", async () => {
    serve([]);
    renderReports(<ExportsList />);
    expect(await screen.findByText("Nenhuma exportação ainda")).toBeInTheDocument();
    expect(screen.getByText(/Relatórios pequenos baixam na hora/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir a biblioteca" })).toHaveAttribute("href", "/dashboard/relatorios?aba=biblioteca");
  });

  it("FIX-F6-W5: a frase do estado vazio não diz que o arquivo pequeno some (ele também fica na lista)", async () => {
    serve([]);
    renderReports(<ExportsList />);
    await screen.findByText("Nenhuma exportação ainda");
    expect(screen.queryByText(/não aparecem aqui/u)).toBeNull();
    expect(screen.getByText(/Todos aparecem nesta lista, e cada arquivo fica disponível por 7 dias/u)).toBeInTheDocument();
  });

  it("FIX-F6-W5: o link do e-mail (?id=) mostra aquele arquivo no alto, mesmo fora das 50 mais recentes, e baixa por ele", async () => {
    serve([makeExport({ id: ID_A, reportKey: "novo_relatorio" })]);
    getReportExport.mockResolvedValue(makeExport({ id: ID_B, format: "pdf" }));
    const { container } = renderReports(<ExportsList />, { route: `/dashboard/relatorios?aba=exportacoes&id=${ID_B}` });
    const linked = await screen.findByRole("region", { name: "Arquivo do link que você abriu" });
    expect(getReportExport).toHaveBeenCalledWith(ID_B);
    expect(await within(linked).findByText("Vendas por canal")).toBeInTheDocument();
    expect(within(linked).getByText("Vence em 29/12/2026")).toBeInTheDocument();
    await userEvent.setup().click(within(linked).getByRole("button", { name: "Baixar Vendas por canal em PDF" }));
    await waitFor(() => expect(reportExportDownloadLink).toHaveBeenCalledWith(ID_B));
    await expectNoAxeViolations(container);
  });

  it("FIX-F6-W5: link de arquivo que não é da pessoa ou é de outra empresa diz o que fazer; sem id nada é pedido", async () => {
    serve([]);
    getReportExport.mockRejectedValue(apiError(404, "REPORT_EXPORT_NOT_FOUND", "Exportação não encontrada nesta empresa. Confira a lista de exportações."));
    const first = renderReports(<ExportsList />, { route: `/dashboard/relatorios?aba=exportacoes&id=${ID_B}` });
    const linked = await screen.findByRole("region", { name: "Arquivo do link que você abriu" });
    expect(await within(linked).findByRole("alert")).toHaveTextContent(/não encontrada nesta empresa.*troque de empresa/iu);
    first.unmount();
    getReportExport.mockClear();
    renderReports(<ExportsList />);
    await screen.findByText("Nenhuma exportação ainda");
    expect(getReportExport).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Arquivo do link que você abriu" })).toBeNull();
  });

  it("FIX-F6-W5: perdeu o acesso no meio (403) → a tela mostra o motivo do servidor, não 'algo deu errado do nosso lado'", async () => {
    listReportExports.mockRejectedValueOnce(new ApiError({ code: "forbidden", httpStatus: 403, message: "O seu perfil não vê relatórios. Peça acesso a quem administra a empresa." }));
    renderReports(<ExportsList />);
    expect(await screen.findByText("Não foi possível carregar as exportações")).toBeInTheDocument();
    expect(screen.getByText("O seu perfil não vê relatórios. Peça acesso a quem administra a empresa.")).toBeInTheDocument();
  });
  it("erro ao ler a lista: mensagem com 'Tentar de novo', nunca lista vazia", async () => {
    serve([makeExport({ id: ID_A })]);
    listReportExports.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderReports(<ExportsList />);
    expect(await screen.findByText("Não foi possível carregar as exportações")).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma exportação ainda")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Exportações" })).toBeInTheDocument();
  });

  it("acessível e, em 390 px, cada exportação vira um cartão (sem tabela e sem rolagem lateral)", async () => {
    setViewport(390);
    serve([makeExport({ id: ID_A }), makeExport({ id: ID_B, status: "gerando", rowCount: null, expiresAt: null })]);
    const { container } = renderReports(<ExportsList />);
    await screen.findByText("Gerando");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: "Baixar Vendas por canal em CSV" }).className).toMatch(/\bh-11\b/u);
    await expectNoAxeViolations(container);
  });

  it("FIX-F6-RISCO c: arquivo que o acesso de agora não cobre mais: sem 'Baixar', com o motivo e o que fazer; 'Pedido por' segue o servidor", async () => {
    listReportExports.mockResolvedValue({ timeZone: "America/Sao_Paulo", capabilities: { seeAll: false }, items: [makeExport({ id: ID_A, capabilities: { download: false } })] });
    renderReports(<ExportsList />);
    const table = await screen.findByRole("table", { name: "Exportações" });
    expect(within(table).getByText("Pronto")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Baixar/u })).toBeNull();
    expect(within(table).getByText(/O seu acesso de agora não abre este arquivo.*Exporte o relatório de novo/u)).toBeInTheDocument();
    expect(within(table).queryByRole("columnheader", { name: "Pedido por" })).toBeNull();
  });

  it("acessível em 1280 px", async () => {
    serve([makeExport({ id: ID_A })]);
    const { container } = renderReports(<ExportsList />);
    await screen.findByRole("table", { name: "Exportações" });
    await expectNoAxeViolations(container);
  });
});
