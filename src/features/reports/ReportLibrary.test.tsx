import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessResource } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { setViewport } from "@/test/parties";
import { expectNoAxeViolations } from "@/test/axe";

import { LIBRARY_COMPLETA, LIBRARY_FINANCEIRO, renderWithProviders } from "./test-utils";

const listReportLibrary = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), listReportLibrary }));

let allowed: AccessResource[] = [];
let modules: Record<string, boolean> = {};
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => modules }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed }) };
});

import { ReportLibrary } from "./ReportLibrary";

beforeEach(() => {
  listReportLibrary.mockReset();
  allowed = [];
  modules = {};
  setViewport(1280);
});

describe("ReportLibrary — cartões por domínio, só com o que o servidor listou", () => {
  it("perfil financeiro vê DRE e Fluxo de caixa e não vê Estoque", async () => {
    listReportLibrary.mockResolvedValue(LIBRARY_FINANCEIRO);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);

    expect(await screen.findByText("DRE gerencial")).toBeInTheDocument();
    expect(screen.getByText("Fluxo de caixa")).toBeInTheDocument();
    expect(screen.getByText("Indicadores")).toBeInTheDocument();
    expect(screen.queryByText("Posição de estoque")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Estoque" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Financeiro" })).toBeInTheDocument();
  });

  it("agrupa por domínio: Financeiro, Vendas, Compras, Estoque, CMV e Contratos", async () => {
    listReportLibrary.mockResolvedValue(LIBRARY_COMPLETA);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    await screen.findByText("DRE gerencial");

    const titles = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(titles).toEqual(["Financeiro", "Vendas", "Compras", "Estoque", "CMV", "Contratos"]);
    const vendas = screen.getByRole("region", { name: "Vendas" });
    expect(within(vendas).getByText("Vendas por canal")).toBeInTheDocument();
    expect(within(vendas).getByText("Indicadores")).toBeInTheDocument();
  });

  it("DRE e Fluxo abrem a mesma tela do Financeiro (Fluxo de caixa e DRE), sem duplicar", async () => {
    listReportLibrary.mockResolvedValue(LIBRARY_FINANCEIRO);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    await screen.findByText("DRE gerencial");

    expect(screen.getByRole("link", { name: /Abrir DRE gerencial/u })).toHaveAttribute("href", "/dashboard/fluxo-e-dre?aba=dre");
    expect(screen.getByRole("link", { name: /Abrir Fluxo de caixa/u })).toHaveAttribute("href", "/dashboard/fluxo-e-dre?aba=fluxo");
  });

  it("os outros relatórios abrem o visualizador pela chave", async () => {
    listReportLibrary.mockResolvedValue(LIBRARY_COMPLETA);
    const onOpen = vi.fn();
    renderWithProviders(<ReportLibrary onOpen={onOpen} />);
    await screen.findByText("Vendas por canal");

    await userEvent.setup().click(screen.getByRole("button", { name: /Abrir Vendas por canal/u }));
    expect(onOpen).toHaveBeenCalledWith("vendas");
  });

  it("o relatório do caixa abre o painel que já existe na aba Avançado do Caixa (sem duplicar), só com o módulo ligado e o acesso ao PDV", async () => {
    listReportLibrary.mockResolvedValue([{ key: "vendas", title: "Vendas por canal", module: "crm" }]);
    modules = { pos: true };
    allowed = ["pos"];
    const { unmount } = renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    const vendas = await screen.findByRole("region", { name: "Vendas" });
    expect(within(vendas).getByRole("link", { name: /Abrir Vendas do caixa/u })).toHaveAttribute("href", "/dashboard/caixa?aba=avancado");
    unmount();

    modules = { pos: false };
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    await screen.findByText("Vendas por canal");
    expect(screen.queryByRole("link", { name: /Abrir Vendas do caixa/u })).toBeNull();
  });

  it("movimentacoes_estoque aparece no cartão Estoque quando o servidor a lista", async () => {
    listReportLibrary.mockResolvedValue([{ key: "estoque", title: "Posição de estoque", module: "inventory" }, { key: "movimentacoes_estoque", title: "Movimentações de estoque", module: "inventory" }]);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    const group = await screen.findByRole("region", { name: "Estoque" });
    expect(within(group).getByText("Movimentações de estoque")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Outros relatórios" })).toBeNull();
    await userEvent.setup().click(within(group).getByRole("button", { name: /Abrir Movimentações de estoque/u }));
  });
  it("relatório novo do servidor que a tela ainda não conhece aparece em 'Outros relatórios' (nada some)", async () => {
    listReportLibrary.mockResolvedValue([{ key: "relatorio_novo", title: "Relatório novo SINTETICO", module: "crm" }]);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    const group = await screen.findByRole("region", { name: "Outros relatórios" });
    expect(within(group).getByText("Relatório novo SINTETICO")).toBeInTheDocument();
  });

  it("lista vazia: diz que o perfil não tem relatório e o que fazer", async () => {
    listReportLibrary.mockResolvedValue([]);
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    expect(await screen.findByText("Nenhum relatório disponível para o seu perfil")).toBeInTheDocument();
    expect(screen.getByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
  });

  it("erro do servidor: mensagem com próxima ação e 'Tentar de novo'", async () => {
    listReportLibrary.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    expect(await screen.findByText("Não foi possível carregar a biblioteca de relatórios")).toBeInTheDocument();
    listReportLibrary.mockResolvedValue(LIBRARY_FINANCEIRO);
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("DRE gerencial")).toBeInTheDocument();
  });

  it("403 mostra 'sem permissão' só na biblioteca", async () => {
    listReportLibrary.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" }));
    renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("acessível e em 390 px os cartões ficam em coluna única, sem rolagem lateral", async () => {
    listReportLibrary.mockResolvedValue(LIBRARY_COMPLETA);
    setViewport(390);
    const { container } = renderWithProviders(<ReportLibrary onOpen={() => undefined} />);
    await screen.findByText("DRE gerencial");
    for (const grid of screen.getAllByTestId("biblioteca-grade")) expect(grid.className).toMatch(/\bgrid-cols-1\b/u);
    await expectNoAxeViolations(container);
  });
});
