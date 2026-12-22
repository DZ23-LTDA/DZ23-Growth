import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { SINTETICO_METRIC, renderWithProviders, sinteticoSummary } from "./test-utils";

const getOperationalSummary = vi.hoisted(() => vi.fn());
const getMetricDefinition = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), getOperationalSummary, getMetricDefinition }));

import { OperationalSummary } from "./OperationalSummary";

beforeEach(() => {
  getOperationalSummary.mockReset();
  getMetricDefinition.mockReset();
  getOperationalSummary.mockResolvedValue(sinteticoSummary());
  getMetricDefinition.mockResolvedValue({ ...SINTETICO_METRIC, key: "operacional_recebido", label: "Recebido no período" });
  setViewport(1280);
});

const card = (name: string) => screen.getByRole("group", { name });

describe("OperationalSummary — os números do servidor (rota operational-summary)", () => {
  it("financeiro: 'Recebido' (e não 'Receita (pago)'), em aberto e vencido iguais aos do Início, em reais formatados", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido" });
    expect(card("Recebido")).toHaveTextContent("R$ 300,00");
    expect(card("A receber em aberto")).toHaveTextContent("R$ 700,00");
    expect(card("Vencido")).toHaveTextContent("R$ 150,00");
    expect(screen.queryByText("Receita (pago)")).toBeNull();
  });

  it("CRM: o funil mostra só oportunidades abertas e a conversão é a do servidor (6667 bp = 66,67 %)", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Oportunidades abertas" });
    expect(card("Oportunidades abertas")).toHaveTextContent("2");
    expect(card("Valor do funil aberto")).toHaveTextContent("R$ 1.500,00");
    expect(card("Conversão")).toHaveTextContent("66,67 %");
    expect(card("Ganhas")).toHaveTextContent("2");
    expect(card("Perdidas")).toHaveTextContent("1");
  });

  it("conversão sem base (null: nada foi fechado no período) diz 'sem base' e não 0 %", async () => {
    getOperationalSummary.mockResolvedValue(sinteticoSummary({ blocks: { crm: { openCount: 2, wonCount: 0, lostCount: 0, conversionBp: null, openValueCents: 0 } } }));
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Conversão" });
    expect(card("Conversão")).toHaveTextContent("sem base");
    expect(card("Conversão")).not.toHaveTextContent("0,00 %");
  });

  it("tarefas atrasadas, clientes, produtos, conversas e caixa vêm prontos do servidor", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Tarefas atrasadas" });
    expect(card("Tarefas atrasadas")).toHaveTextContent("1");
    expect(card("Tarefas abertas")).toHaveTextContent("2");
    expect(card("Clientes")).toHaveTextContent("5");
    expect(card("Clientes novos no período")).toHaveTextContent("2");
    expect(card("Produtos e serviços ativos")).toHaveTextContent("2");
    expect(card("Atendimentos pendentes")).toHaveTextContent("2");
    expect(card("Vendas do caixa")).toHaveTextContent("R$ 200,00");
    expect(card("Vendas do caixa (quantidade)")).toHaveTextContent("2");
  });

  it("pede o resumo dos últimos 30 dias e muda o período pelo seletor", async () => {
    renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido" });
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
    await screen.findByRole("group", { name: "Recebido" });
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
    expect(await screen.findByRole("group", { name: "Recebido" })).toBeInTheDocument();
  });

  it("'Sobre esta métrica' no Recebido abre o painel com a métrica do catálogo", async () => {
    renderWithProviders(<OperationalSummary />);
    const recebido = await screen.findByRole("group", { name: "Recebido" });
    await userEvent.setup().click(within(recebido).getByRole("button", { name: "Sobre esta métrica: Recebido" }));
    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText("Recebido no período")).toBeInTheDocument();
    expect(getMetricDefinition).toHaveBeenCalledWith("operacional_recebido");
  });

  it("acessível e em 390 px a grade vira uma coluna (sem rolagem lateral)", async () => {
    setViewport(390);
    const { container } = renderWithProviders(<OperationalSummary />);
    await screen.findByRole("group", { name: "Recebido" });
    for (const grid of screen.getAllByTestId("resumo-grade")) expect(grid.className).toMatch(/\bgrid-cols-1\b/u);
    await expectNoAxeViolations(container);
  });
});
