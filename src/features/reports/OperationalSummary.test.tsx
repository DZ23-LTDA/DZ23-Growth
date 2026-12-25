import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { AccessResource } from "../../../backend/shared/src/access-control";
import { SINTETICO_METRIC, renderWithProviders, sinteticoSummary } from "./test-utils";

const getOperationalSummary = vi.hoisted(() => vi.fn());
const getMetricDefinition = vi.hoisted(() => vi.fn());
const exportLibraryReport = vi.hoisted(() => vi.fn());
const requestReportExport = vi.hoisted(() => vi.fn());
const saveBlobAs = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), getOperationalSummary, getMetricDefinition, exportLibraryReport }));
vi.mock("./api-exports", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-exports")>()), requestReportExport, saveBlobAs }));
vi.mock("sonner", () => ({ toast }));
let allowed: AccessResource[] = ["reports"];
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed }) };
});

import { OperationalSummary } from "./OperationalSummary";

beforeEach(() => {
  getOperationalSummary.mockReset();
  getMetricDefinition.mockReset();
  for (const fn of [exportLibraryReport, requestReportExport, saveBlobAs, toast.success, toast.error]) fn.mockReset();
  allowed = ["reports"];
  getOperationalSummary.mockResolvedValue(sinteticoSummary());
  getMetricDefinition.mockResolvedValue({ ...SINTETICO_METRIC, key: "operacional_recebido", label: "Recebido no período" });
  setViewport(1280);
});

const card = (name: string) => screen.getByRole("group", { name });

describe("OperationalSummary — os números do servidor (rota operational-summary)", () => {
  it("financeiro: 'Recebido' (e não 'Receita (pago)'), em aberto e vencido iguais aos do Início, em reais formatados", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(card("Recebido no período")).toHaveTextContent("R$ 300,00");
    expect(card("Contas a receber em aberto")).toHaveTextContent("R$ 700,00");
    expect(card("Contas a receber vencidas")).toHaveTextContent("R$ 150,00");
    expect(screen.queryByText("Receita (pago)")).toBeNull();
  });

  it("CRM: o funil mostra só oportunidades abertas e a conversão é a do servidor (6667 bp = 66,67 %)", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Oportunidades abertas" });
    expect(card("Oportunidades abertas")).toHaveTextContent("2");
    expect(card("Valor do funil aberto")).toHaveTextContent("R$ 1.500,00");
    expect(card("Conversão do funil no período")).toHaveTextContent("66,67 %");
    expect(card("Oportunidades ganhas no período")).toHaveTextContent("2");
    expect(card("Oportunidades perdidas no período")).toHaveTextContent("1");
  });

  it("conversão sem base (null: nada foi fechado no período) diz 'sem base' e não 0 %", async () => {
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks: { crm: { openCount: 2, wonCount: 0, lostCount: 0, conversionBp: null, openValueCents: 0 } } }));
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Conversão do funil no período" });
    expect(card("Conversão do funil no período")).toHaveTextContent("sem base");
    expect(card("Conversão do funil no período")).not.toHaveTextContent("0,00 %");
  });

  it("tarefas atrasadas, clientes, produtos, conversas e caixa vêm prontos do servidor", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Tarefas atrasadas" });
    expect(card("Tarefas atrasadas")).toHaveTextContent("1");
    expect(card("Tarefas abertas")).toHaveTextContent("2");
    expect(card("Clientes cadastrados")).toHaveTextContent("5");
    expect(card("Clientes novos no período")).toHaveTextContent("2");
    expect(card("Itens ativos (produtos, serviços e kits)")).toHaveTextContent("2");
    expect(card("Atendimentos pendentes")).toHaveTextContent("2");
    expect(card("Vendas do caixa no período")).toHaveTextContent("R$ 200,00");
    expect(card("Quantidade de vendas do caixa no período")).toHaveTextContent("2");
  });

  it("pede o resumo dos últimos 30 dias e muda o período pelo seletor", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(getOperationalSummary).toHaveBeenLastCalledWith(expect.objectContaining({ preset: "ultimos_30_dias" }));
    await userEvent.setup().selectOptions(screen.getByLabelText("Período"), "ultimos_7_dias");
    await waitFor(() => expect(getOperationalSummary).toHaveBeenLastCalledWith(expect.objectContaining({ preset: "ultimos_7_dias" })));
  });

  it("fonte sem acesso (bloco null + restricted) mostra o motivo, nunca zero (R-F6-17)", async () => {
    getOperationalSummary.mockResolvedValue(sinteticoSummary({
      blocks: { ...sinteticoSummary().blocks, conversas: null },
      restricted: ["conversas"],
    }));
    renderWithProviders(<OperationalSummary />);
    const block = await screen.findByRole("region", { name: "Atendimentos" });
    expect(block).toHaveTextContent("Restrito ao seu perfil");
    expect(within(block).queryByText("0")).toBeNull();
  });

  it("módulo desligado: o bloco some e não vira 'sem permissão'", async () => {
    const blocks = { ...sinteticoSummary().blocks };
    delete blocks.crm;
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks }));
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido no período" });
    expect(screen.queryByRole("group", { name: "Oportunidades abertas" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Funil de vendas" })).toBeNull();
    expect(screen.queryByText(/Restrito ao seu perfil/u)).toBeNull();
  });

  it("resumo parcial pelo acesso avisa e lista os limites do servidor", async () => {
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ partial: true }));
    renderWithProviders(<OperationalSummary />);
    expect(await screen.findByText("Parte dos dados não aparece pelo seu acesso.")).toBeInTheDocument();
    expect(screen.getByText(/calculado no servidor no momento da consulta/u)).toBeInTheDocument();
    expect(screen.getByTestId("resumo-meta")).toHaveTextContent(/Atualizado em 22\/12\/2026.*10:30/u);
  });

  it("403 (nenhuma das fontes): 'sem permissão' só neste bloco; a página segue", async () => {
    getOperationalSummary.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" }));
    renderWithProviders(<><OperationalSummary /><p>Biblioteca continua útil</p></>);
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(screen.getByText("Biblioteca continua útil")).toBeInTheDocument();
  });

  it("sem nenhum bloco (todos os módulos desligados): estado vazio com o próximo passo, não 'sem permissão'", async () => {
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks: {}, metrics: [] }));
    renderWithProviders(<OperationalSummary />);
    expect(await screen.findByText("Ainda não há dados para os relatórios")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Cadastrar um cliente" })).toHaveAttribute("href", "/dashboard/contatos?novo=1");
    expect(screen.queryByText("Sem permissão para ver esta tela")).toBeNull();
  });

  it("erro do servidor: mensagem com 'Tentar de novo'", async () => {
    getOperationalSummary.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderWithProviders(<OperationalSummary />);
    expect(await screen.findByText("Não foi possível carregar o resumo")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("group", { name: "Recebido no período" })).toBeInTheDocument();
  });

  it("'Sobre esta métrica' no Recebido abre o painel com a métrica do catálogo", async () => {
    renderWithProviders(<OperationalSummary />);
    const recebido = await screen.findByRole("group", { name: "Recebido no período" });
    await userEvent.setup().click(within(recebido).getByRole("button", { name: "Sobre esta métrica: Recebido no período" }));
    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText("Recebido no período")).toBeInTheDocument();
    expect(getMetricDefinition).toHaveBeenCalledWith("operacional_recebido");
  });

  it("acessível e em 390 px a grade vira uma coluna (sem rolagem lateral)", async () => {
    setViewport(390);
    const { container } = renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido no período" });
    for (const grid of screen.getAllByTestId("resumo-grade")) expect(grid.className).toMatch(/\bgrid-cols-1\b/u);
    await expectNoAxeViolations(container);
  });
});

describe("FIX-L1 (R-F6-33): o que a tela antiga tinha e voltou", () => {
  const SUMMARY_PERIOD = { preset: "personalizado", from: "2026-11-22", to: "2026-12-21" };
  const inCard = (name: string) => within(screen.getByRole("region", { name }));
  const ready = () => screen.findByRole("group", { name: "Recebido no período" });

  it("indicadores: Faturas, Total, Concluídas, Alta prioridade e os do catálogo e do atendimento, como o servidor mandou", async () => {
    renderWithProviders(<OperationalSummary />);
    await ready();
    expect(card("Faturas no período")).toHaveTextContent("1.234");
    expect(card("Total de tarefas")).toHaveTextContent("9");
    expect(card("Tarefas concluídas")).toHaveTextContent("7");
    expect(card("Tarefas de alta prioridade")).toHaveTextContent("4");
    expect(card("Itens no catálogo")).toHaveTextContent("6");
    expect(card("Produtos no catálogo")).toHaveTextContent("3");
    expect(card("Serviços no catálogo")).toHaveTextContent("1");
    expect(card("Total de atendimentos")).toHaveTextContent("8");
    expect(card("Atendimentos com SLA estourado")).toHaveTextContent("1");
    expect(card("Atendimentos resolvidos")).toHaveTextContent("6");
  });

  it("períodos: Últimos 90 dias, Último ano e Todo o período estão no seletor e vão ao servidor", async () => {
    renderWithProviders(<OperationalSummary />);
    await ready();
    const user = userEvent.setup();
    for (const [label, preset] of [["Últimos 90 dias", "ultimos_90_dias"], ["Último ano (365 dias)", "ultimo_ano"], ["Todo o período", "todo_o_periodo"]] as const) {
      await user.selectOptions(screen.getByLabelText("Período"), label);
      await waitFor(() => expect(getOperationalSummary).toHaveBeenLastCalledWith({ preset }));
    }
  });

  it("todo o período: a linha de baixo diz de quando a quando", async () => {
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ allTime: true, period: { from: "2021-03-05", to: "2026-12-21" } }));
    renderWithProviders(<OperationalSummary />);
    await ready();
    expect(screen.getByTestId("resumo-meta")).toHaveTextContent("Todo o período, de 05/03/2021 a 21/12/2026");
  });

  it("todo o período que demora demais: mostra a mensagem do servidor e volta para 30 dias num clique", async () => {
    getOperationalSummary.mockImplementation(async ({ preset }: { preset: string }) => {
      if (preset === "todo_o_periodo") throw new ApiError({ code: "server", httpStatus: 503, message: "O relatório demorou demais. Escolha um período menor ou menos filtros.", details: { serverCode: "REPORT_TIMEOUT" } });
      return sinteticoSummary();
    });
    renderWithProviders(<OperationalSummary />);
    await ready();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText("Período"), "todo_o_periodo");
    expect(await screen.findByText(/O relatório demorou demais/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ver os últimos 30 dias" }));
    expect(await ready()).toBeInTheDocument();
    expect(screen.getByLabelText("Período")).toHaveValue("ultimos_30_dias");
  });

  it.each([
    ["Financeiro", "contas_do_periodo"], ["Funil de vendas", "oportunidades"], ["Tarefas", "tarefas"], ["Produtos e serviços", "catalogo_itens"],
    ["Atendimentos", "atendimentos"], ["Caixa (PDV)", "vendas_do_caixa"],
  ])("%s: CSV no próprio cartão, pedido ao servidor com o período da tela", async (title, reportKey) => {
    exportLibraryReport.mockResolvedValue(new Blob(["x"]));
    renderWithProviders(<OperationalSummary />);
    await ready();
    await userEvent.setup().click(inCard(title).getByRole("button", { name: `CSV de ${title}` }));
    await waitFor(() => expect(saveBlobAs).toHaveBeenCalledWith(expect.any(Blob), `${reportKey}-2026-11-22-a-2026-12-21.csv`));
    expect(exportLibraryReport).toHaveBeenCalledWith(reportKey, "csv", expect.objectContaining({ ...SUMMARY_PERIOD, filters: {} }));
    expect(inCard(title).getByRole("link", { name: `Ver a lista de ${title}` })).toHaveAttribute("href", expect.stringContaining(`relatorio=${reportKey}`));
  });

  it("visão consolidada: o CSV leva só as áreas que a tela mostra", async () => {
    exportLibraryReport.mockResolvedValue(new Blob(["x"]));
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks: { financeiro: sinteticoSummary().blocks.financeiro!, tarefas: sinteticoSummary().blocks.tarefas!, conversas: null } }));
    renderWithProviders(<OperationalSummary />);
    await ready();
    await userEvent.setup().click(screen.getByRole("button", { name: "CSV do Resumo da empresa" }));
    await waitFor(() => expect(exportLibraryReport).toHaveBeenCalledWith("resumo_operacional", "csv", expect.objectContaining({ filters: { blocos: "financeiro,tarefas" } })));
    // Área restrita não tem o que exportar.
    expect(inCard("Atendimentos").queryByRole("button")).toBeNull();
  });

  it("Imprimir abre o PDF do servidor numa aba (aberta no clique, para o navegador não bloquear)", async () => {
    const tab = { location: { replace: vi.fn() }, close: vi.fn(), opener: {} as unknown };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:pdf-SINTETICO"), revokeObjectURL: vi.fn() });
    exportLibraryReport.mockResolvedValue(new Blob(["%PDF-"], { type: "application/pdf" }));
    renderWithProviders(<OperationalSummary />);
    await ready();
    await userEvent.setup().click(inCard("Tarefas").getByRole("button", { name: "Imprimir Tarefas" }));
    expect(open).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith("blob:pdf-SINTETICO"));
    expect(exportLibraryReport).toHaveBeenCalledWith("tarefas", "pdf", expect.objectContaining(SUMMARY_PERIOD));
    open.mockRestore();
  });

  it("Imprimir com a aba bloqueada salva o PDF; com erro fecha a aba e mostra a mensagem do servidor", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    exportLibraryReport.mockResolvedValueOnce(new Blob(["%PDF-"]));
    renderWithProviders(<OperationalSummary />);
    await ready();
    const user = userEvent.setup();
    await user.click(inCard("Tarefas").getByRole("button", { name: "Imprimir Tarefas" }));
    await waitFor(() => expect(saveBlobAs).toHaveBeenCalledWith(expect.any(Blob), "tarefas-2026-11-22-a-2026-12-21.pdf"));
    const tab = { location: { replace: vi.fn() }, close: vi.fn(), opener: {} as unknown };
    open.mockReturnValue(tab as unknown as Window);
    exportLibraryReport.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 503, message: "O armazenamento de arquivos não está disponível." }));
    await user.click(inCard("Tarefas").getByRole("button", { name: "Imprimir Tarefas" }));
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith("O armazenamento de arquivos não está disponível.");
    open.mockRestore();
  });

  it("lista com mais de 5.000 linhas: pede em segundo plano e mostra onde acompanhar", async () => {
    exportLibraryReport.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "grande", details: { serverCode: "REPORT_EXPORT_TOO_LARGE_SYNC" } }));
    requestReportExport.mockResolvedValue({ export: {}, replayed: false });
    renderWithProviders(<OperationalSummary />);
    await ready();
    await userEvent.setup().click(inCard("Tarefas").getByRole("button", { name: "CSV de Tarefas" }));
    expect(await inCard("Tarefas").findByRole("link", { name: "Ver exportações" })).toBeInTheDocument();
    expect(requestReportExport).toHaveBeenCalledWith(expect.objectContaining({ reportKey: "tarefas", format: "csv", idempotencyKey: expect.stringMatching(/^\S{16,128}$/u) }));
  });

  it("lista grande pedida de novo: pedido já encerrado ou chave de outro período ganha chave nova (FIX-F6-W5), em vez de esperar um arquivo que não vem", async () => {
    exportLibraryReport.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "grande", details: { serverCode: "REPORT_EXPORT_TOO_LARGE_SYNC" } }));
    renderWithProviders(<OperationalSummary />);
    await ready();
    const user = userEvent.setup();
    const keys = () => requestReportExport.mock.calls.map(([input]) => (input as { idempotencyKey: string }).idempotencyKey);
    const press = () => user.click(inCard("Tarefas").getByRole("button", { name: "CSV de Tarefas" }));

    requestReportExport.mockResolvedValueOnce({ export: { status: "falhou" }, replayed: true }).mockResolvedValueOnce({ export: { status: "pendente" }, replayed: false });
    await press();
    await waitFor(() => expect(requestReportExport).toHaveBeenCalledTimes(2));
    expect(keys()[1]).not.toBe(keys()[0]);

    requestReportExport.mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message: "outra", details: { serverCode: "REPORT_IDEMPOTENCY_CONFLICT" } })).mockResolvedValueOnce({ export: { status: "pendente" }, replayed: false });
    await press();
    await waitFor(() => expect(requestReportExport).toHaveBeenCalledTimes(4));
    expect(keys()[3]).not.toBe(keys()[2]);
    expect(toast.error).not.toHaveBeenCalled();

    // Ainda na fila: a mesma chave devolve o mesmo pedido, sem duplicar.
    requestReportExport.mockResolvedValueOnce({ export: { status: "gerando" }, replayed: true });
    await press();
    await waitFor(() => expect(requestReportExport).toHaveBeenCalledTimes(5));
    expect(keys()[4]).toBe(keys()[3]);
  });

  it("sem 'relatórios: ver' não há botão de arquivo", async () => {
    allowed = [];
    renderWithProviders(<OperationalSummary />);
    await ready();
    expect(screen.queryByRole("button", { name: /^(CSV|Imprimir)/u })).toBeNull();
  });
});
