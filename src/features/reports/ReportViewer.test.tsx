import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessResource } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { SINTETICO_COMPARISON, SINTETICO_METRIC, renderWithProviders, sinteticoResult } from "./test-utils";

const runLibraryReport = vi.hoisted(() => vi.fn());
const exportLibraryReport = vi.hoisted(() => vi.fn());
const listMetricCatalog = vi.hoisted(() => vi.fn());
const getMetricDefinition = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), runLibraryReport, exportLibraryReport, listMetricCatalog, getMetricDefinition }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

let allowed: AccessResource[] = [];
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed }) };
});

import { ReportViewer } from "./ReportViewer";

const lastQuery = () => runLibraryReport.mock.calls.at(-1)![1] as Record<string, unknown>;

beforeEach(() => {
  runLibraryReport.mockReset();
  exportLibraryReport.mockReset();
  listMetricCatalog.mockReset();
  getMetricDefinition.mockReset();
  toast.error.mockReset();
  toast.success.mockReset();
  allowed = ["reports", "sales"];
  listMetricCatalog.mockResolvedValue([SINTETICO_METRIC]);
  getMetricDefinition.mockResolvedValue(SINTETICO_METRIC);
  runLibraryReport.mockResolvedValue(sinteticoResult());
  setViewport(1280);
});

describe("ReportViewer — o relatório do servidor, só formatado", () => {
  it("total 62000 aparece como 'R$ 620,00'; as linhas e a conferência vêm prontas do servidor", async () => {
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);

    const total = await screen.findByRole("group", { name: "Faturamento" });
    expect(total).toHaveTextContent("R$ 620,00");
    expect(screen.getByRole("group", { name: "Vendas" })).toHaveTextContent("3");
    const table = screen.getByRole("table", { name: "Vendas por canal" });
    expect(within(table).getByText("Vendas SINTETICO")).toBeInTheDocument();
    expect(within(table).getByText("R$ 420,00")).toBeInTheDocument();
    expect(within(table).getByText("30,00 %")).toBeInTheDocument();
    // `null` da linha do caixa: traço, nunca zero.
    expect(within(table).getAllByText("—").length).toBeGreaterThan(0);
  });

  it("pede ao servidor o mês atual, sem comparação, na primeira página, com os filtros padrão do relatório", async () => {
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });
    expect(runLibraryReport).toHaveBeenCalledWith("vendas", expect.objectContaining({ preset: "mes_atual", comparison: "nenhuma", page: 1, pageSize: 50, filters: { canal: "todos", agruparPor: "canal" } }));
  });

  it("comparação: 5500 pontos-base = '+55,00 %'; base zero (null) = 'sem base'", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({
      comparison: { mode: "periodo_anterior", period: { from: "2026-11-01", to: "2026-11-21" } },
      totalsComparison: SINTETICO_COMPARISON,
    }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);

    const total = await screen.findByRole("group", { name: "Faturamento" });
    expect(within(total).getByTestId("comparison-badge")).toHaveTextContent("+55,00 %");
    expect(within(total).getByTestId("comparison-badge")).toHaveTextContent("+R$ 220,00");
    expect(within(screen.getByRole("group", { name: "Vendas" })).getByTestId("comparison-badge")).toHaveTextContent("sem base");
    expect(screen.getByText(/comparado com 01\/11\/2026 a 21\/11\/2026/iu)).toBeInTheDocument();
  });

  it("escolher a comparação pede de novo ao servidor com a opção escolhida", async () => {
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });

    await userEvent.setup().selectOptions(screen.getByLabelText("Comparar com"), "ano_anterior");
    await waitFor(() => expect(lastQuery().comparison).toBe("ano_anterior"));
    expect(Array.from(screen.getByLabelText("Comparar com").querySelectorAll("option")).map((option) => option.textContent)).toEqual(["Nenhuma", "Período anterior", "Mesmo período do ano anterior"]);
  });

  it("partial: true mostra 'Parte dos dados não aparece pelo seu acesso'", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({ partial: true }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    expect(await screen.findByText("Parte dos dados não aparece pelo seu acesso.")).toBeInTheDocument();
  });

  it("total restrito pelo acesso mostra o motivo e nunca zero", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({ totals: { vendas: 3, faturamentoCents: null }, restricted: ["faturamentoCents"] }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    const total = await screen.findByRole("group", { name: "Faturamento" });
    expect(total).toHaveTextContent("Restrito ao seu perfil");
    expect(total).not.toHaveTextContent("R$ 0,00");
  });

  it("total sem base (null e não restrito) diz 'sem base', nunca zero", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({ totals: { vendas: 3, faturamentoCents: null } }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    const total = await screen.findByRole("group", { name: "Faturamento" });
    expect(total).toHaveTextContent("sem base");
    expect(total).not.toHaveTextContent("R$ 0,00");
  });

  it("conferência com diferença -100 mostra o alerta com '-R$ 1,00'", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({
      reconciliation: [{ label: "Faturamento × vendas confirmadas", reportCents: 61900, sourceCents: 62000, differenceCents: -100, source: "sales_orders" }],
    }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("-R$ 1,00");
  });

  it("mostra período, 'atualizado em' no fuso da empresa e as limitações", async () => {
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });
    const meta = screen.getByTestId("relatorio-meta");
    expect(meta).toHaveTextContent("01/12/2026 a 21/12/2026");
    expect(meta).toHaveTextContent(/Atualizado em 22\/12\/2026.*10:30/u);
    expect(meta).toHaveTextContent("America/Sao_Paulo");
    expect(screen.getByText("Vendas do caixa e vendas confirmadas somadas por dia de emissão.")).toBeInTheDocument();
  });

  it("'Sobre esta métrica' em todo número: abre o painel da métrica do catálogo", async () => {
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    const total = await screen.findByRole("group", { name: "Faturamento" });
    await userEvent.setup().click(within(total).getByRole("button", { name: "Sobre esta métrica: Faturamento" }));
    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText("Faturamento SINTETICO")).toBeInTheDocument();
    expect(getMetricDefinition).toHaveBeenCalledWith("vendas_faturamento");
  });

  it("mudar um filtro do relatório pede de novo com o filtro e volta à primeira página", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({ page: { page: 1, pageSize: 50, total: 120 } }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    await waitFor(() => expect(lastQuery().page).toBe(2));
    await user.selectOptions(screen.getByLabelText("Agrupar por"), "vendedor");
    await waitFor(() => expect(lastQuery()).toEqual(expect.objectContaining({ page: 1, filters: { canal: "todos", agruparPor: "vendedor" } })));
  });

  it("paginação do servidor: 'Página 1 de 3', anterior desligado na primeira", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({ page: { page: 1, pageSize: 50, total: 120 } }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });
    expect(screen.getByText("Página 1 de 3")).toBeInTheDocument();
    expect(screen.getByText("120 linhas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Página anterior" })).toBeDisabled();
  });

  describe("F6-FECHO-REQ: avançar pela chave da última linha (cursor), sem mudar o que a pessoa vê", () => {
    const paged = (total = 120) => runLibraryReport.mockImplementation(async (_key: string, query: { page: number }) => sinteticoResult({
      page: { page: query.page, pageSize: 50, total, nextCursor: query.page < 3 ? `cursor-${query.page}` : null },
    }));
    const position = () => ({ page: lastQuery().page, cursor: lastQuery().cursor });
    const next = () => screen.getByRole("button", { name: "Próxima página" });

    it("avança com o cursor de cada página e volta pelo caminho; o texto continua 'Página X de N'", async () => {
      paged();
      renderWithProviders(<ReportViewer reportKey="tarefas" onBack={() => undefined} />);
      const user = userEvent.setup();
      expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
      expect(position()).toEqual({ page: 1, cursor: undefined });
      await user.click(next());
      expect(await screen.findByText("Página 2 de 3")).toBeInTheDocument();
      expect(position()).toEqual({ page: 2, cursor: "cursor-1" });
      await user.click(next());
      expect(await screen.findByText("Página 3 de 3")).toBeInTheDocument();
      expect(position()).toEqual({ page: 3, cursor: "cursor-2" });
      expect(next()).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "Página anterior" }));
      expect(await screen.findByText("Página 2 de 3")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Página anterior" }));
      expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
    });

    it("mudar o período ou a comparação esquece o cursor; ele não vai para a visão salva nem para a exportação", async () => {
      paged();
      exportLibraryReport.mockRejectedValue(new Error("SINTETICO"));
      const onSaveView = vi.fn();
      renderWithProviders(<ReportViewer reportKey="tarefas" onBack={() => undefined} onSaveView={onSaveView} />);
      const user = userEvent.setup();
      await screen.findByText("Página 1 de 3");
      await user.click(next());
      await screen.findByText("Página 2 de 3");
      await user.click(screen.getByRole("button", { name: "Salvar visão" }));
      expect(onSaveView.mock.calls[0]![0].query).not.toHaveProperty("cursor");
      await user.selectOptions(screen.getByLabelText("Comparar com"), "periodo_anterior");
      await waitFor(() => expect(lastQuery()).toMatchObject({ page: 1, comparison: "periodo_anterior" }));
      expect(position()).toEqual({ page: 1, cursor: undefined });
    });

    it("a lista acabou pela chave: 'Próxima' desliga mesmo que o total diga que há mais (linha nova entrou antes)", async () => {
      paged(170);
      renderWithProviders(<ReportViewer reportKey="tarefas" onBack={() => undefined} />);
      const user = userEvent.setup();
      await screen.findByText("Página 1 de 4");
      await user.click(next());
      await screen.findByText("Página 2 de 4");
      await user.click(next());
      // O total diz 4 páginas, mas não há como avançar: o rodapé não promete a quarta.
      expect(await screen.findByText("Página 3 de 3")).toBeInTheDocument();
      expect(screen.queryByText("Página 3 de 4")).not.toBeInTheDocument();
      expect(next()).toBeDisabled();
    });

    it("ainda há continuação mesmo com o total menor (linhas saíram no caminho): o rodapé conta a próxima página e o botão fica ligado", async () => {
      paged(50);
      renderWithProviders(<ReportViewer reportKey="tarefas" onBack={() => undefined} />);
      const user = userEvent.setup();
      expect(await screen.findByText("Página 1 de 2")).toBeInTheDocument();
      expect(next()).toBeEnabled();
      await user.click(next());
      expect(await screen.findByText("Página 2 de 3")).toBeInTheDocument();
      expect(next()).toBeEnabled();
      await user.click(next());
      expect(await screen.findByText("Página 3 de 3")).toBeInTheDocument();
      expect(next()).toBeDisabled();
    });

    it("cursor que não vale mais (o dia virou com a tela aberta): mostra a mensagem do servidor e volta à primeira página", async () => {
      runLibraryReport.mockImplementation(async (_key: string, query: { page: number; cursor?: string }) => {
        if (query.cursor) throw new ApiError({ code: "validation", httpStatus: 400, message: "Esta continuação da lista não vale mais SINTETICO.", details: { serverCode: "REPORT_CURSOR_INVALID" } });
        return sinteticoResult({ page: { page: query.page, pageSize: 50, total: 120, nextCursor: "cursor-1" } });
      });
      renderWithProviders(<ReportViewer reportKey="tarefas" onBack={() => undefined} />);
      const user = userEvent.setup();
      await screen.findByText("Página 1 de 3");
      await user.click(next());
      expect(await screen.findByText("Esta continuação da lista não vale mais SINTETICO.")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Voltar à primeira página" }));
      expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
    });
  });

  it("sem linhas: diz como seguir, sem tabela vazia", async () => {
    runLibraryReport.mockResolvedValue(sinteticoResult({ rows: [], page: { page: 1, pageSize: 50, total: 0 }, totals: { vendas: 0, faturamentoCents: 0 } }));
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    expect(await screen.findByText("Nenhuma linha neste período")).toBeInTheDocument();
    expect(screen.getByText(/Mude o período ou os filtros/u)).toBeInTheDocument();
  });

  it("voltar leva de volta à biblioteca", async () => {
    const onBack = vi.fn();
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={onBack} />);
    await screen.findByRole("group", { name: "Faturamento" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Voltar à biblioteca" }));
    expect(onBack).toHaveBeenCalled();
  });

  describe("estados de erro (nunca um zero inventado)", () => {
    it("403: 'sem permissão' no relatório", async () => {
      runLibraryReport.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "O seu perfil só vê os seus títulos." }));
      renderWithProviders(<ReportViewer reportKey="dre_gerencial" onBack={() => undefined} />);
      expect(await screen.findByText("Sem acesso a este relatório")).toBeInTheDocument();
      expect(screen.getByText("O seu perfil só vê os seus títulos.")).toBeInTheDocument();
    });

    it("404: relatório indisponível, com o caminho de volta", async () => {
      runLibraryReport.mockRejectedValue(new ApiError({ code: "not_found", httpStatus: 404, message: "Relatório não encontrado." }));
      renderWithProviders(<ReportViewer reportKey="x" onBack={() => undefined} />);
      expect(await screen.findByText("Relatório indisponível")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Voltar à biblioteca" })).toBeInTheDocument();
    });

    it("503 (demorou demais): a mensagem do servidor e 'Tentar de novo'", async () => {
      runLibraryReport.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 503, message: "O relatório demorou demais: escolha um período menor." }));
      renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
      expect(await screen.findByText("Não foi possível carregar o relatório")).toBeInTheDocument();
      expect(screen.getByText("O relatório demorou demais: escolha um período menor.")).toBeInTheDocument();
      await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
      expect(await screen.findByRole("group", { name: "Faturamento" })).toBeInTheDocument();
    });

    it("422 de período: a mensagem do servidor fica junto dos filtros, sem derrubar a tela", async () => {
      runLibraryReport.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "A DRE é por mês inteiro." }));
      renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
      expect(await screen.findByText("A DRE é por mês inteiro.")).toBeInTheDocument();
      expect(screen.getByLabelText("Período")).toBeInTheDocument();
    });
  });

  describe("meses inteiros (R-F6-13)", () => {
    it("a DRE abre no mês anterior, nunca no 'mês atual até hoje', e só oferece períodos de mês fechado", async () => {
      renderWithProviders(<ReportViewer reportKey="dre_gerencial" onBack={() => undefined} />);
      await screen.findByRole("group", { name: "Faturamento" });
      expect(runLibraryReport).toHaveBeenCalledWith("dre_gerencial", expect.objectContaining({ preset: "mes_anterior", filters: { basis: "competencia" } }));
      expect(screen.getByLabelText("Período")).toHaveValue("mes_anterior");
      const labels = Array.from(screen.getByLabelText("Período").querySelectorAll("option")).map((option) => option.textContent);
      expect(labels).toEqual(["Mês anterior", "Ano anterior", "Personalizado"]);
      expect(runLibraryReport.mock.calls.every(([, query]) => (query as { preset: string }).preset !== "mes_atual")).toBe(true);
    });

    it("fluxo diário aceita qualquer período; ao passar para mensal o período vira o mês anterior", async () => {
      renderWithProviders(<ReportViewer reportKey="fluxo_caixa" onBack={() => undefined} />);
      await screen.findByRole("group", { name: "Faturamento" });
      expect(runLibraryReport).toHaveBeenLastCalledWith("fluxo_caixa", expect.objectContaining({ preset: "mes_atual", filters: { granularity: "dia" } }));

      await userEvent.setup().selectOptions(screen.getByLabelText("Visão"), "mes");
      await waitFor(() => expect(lastQuery()).toEqual(expect.objectContaining({ preset: "mes_anterior", filters: { granularity: "mes" } })));
      expect(runLibraryReport.mock.calls.some(([, query]) => (query as { preset: string; filters: { granularity: string } }).preset === "mes_atual" && (query as { filters: { granularity: string } }).filters.granularity === "mes")).toBe(false);
    });
  });

  describe("exportar (R-F6-18) pela rota do servidor", () => {
    it("os botões vêm da lista de formatos do servidor: CSV, Excel e PDF, na ordem", async () => {
      renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
      await screen.findByRole("group", { name: "Faturamento" });
      const group = screen.getByRole("group", { name: "Exportar" });
      expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual(["Exportar CSV", "Exportar Excel (XLSX)", "Exportar PDF"]);
    });

    it("clicar pede o arquivo ao servidor com o MESMO período e filtros da tela, e baixa o que veio", async () => {
      const blob = new Blob(["a;b"], { type: "text/csv" });
      exportLibraryReport.mockResolvedValue(blob);
      const createObjectURL = vi.fn(() => "blob:relatorio");
      Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
      renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
      await screen.findByRole("group", { name: "Faturamento" });

      await userEvent.setup().click(screen.getByRole("button", { name: "Exportar CSV" }));
      await waitFor(() => expect(exportLibraryReport).toHaveBeenCalledWith("vendas", "csv", expect.objectContaining({ preset: "mes_atual", filters: { canal: "todos", agruparPor: "canal" } })));
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledWith(blob));
      expect(click).toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalled();
      click.mockRestore();
    });

    it("erro do servidor (ex.: mais de 5.000 linhas) mostra a mensagem dele com a próxima ação", async () => {
      exportLibraryReport.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "Mais de 5.000 linhas: peça a exportação em segundo plano." }));
      renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
      await screen.findByRole("group", { name: "Faturamento" });
      await userEvent.setup().click(screen.getByRole("button", { name: "Exportar Excel (XLSX)" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Mais de 5.000 linhas: peça a exportação em segundo plano."));
    });

    it("quem não tem 'relatórios: ver' não vê os botões de exportar", async () => {
      allowed = ["sales"];
      renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
      await screen.findByRole("group", { name: "Faturamento" });
      expect(screen.queryByRole("group", { name: "Exportar" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Exportar/u })).toBeNull();
    });
  });

  describe("Movimentações de estoque (C7): contagem cega e paginação do servidor", () => {
    const movimentos = () => sinteticoResult({
      reportKey: "movimentacoes_estoque", title: "Movimentações de estoque",
      columns: [
        { key: "produto", label: "Produto", kind: "texto" }, { key: "tipo", label: "Tipo", kind: "texto" },
        { key: "quantidade", label: "Qtd", kind: "milesimos" }, { key: "motivo", label: "Motivo", kind: "texto" },
      ],
      rows: [
        { id: "m1", produto: "Farinha SINTETICO", tipo: "entrada", quantidade: null, contagemCega: true, motivo: "Contagem SINTETICO" },
        { id: "m2", produto: "Farinha SINTETICO", tipo: "saida", quantidade: 2000, contagemCega: false, motivo: "Venda SINTETICO" },
        { id: "m3", produto: "Açúcar SINTETICO", tipo: "ajuste", quantidade: 0, contagemCega: false, motivo: "Ajuste SINTETICO" },
      ],
      page: { page: 1, pageSize: 50, total: 120 }, totals: {}, reconciliation: [], metrics: [], metricBases: {},
    });

    it("tabela: a linha em contagem cega mostra 'Oculto (contagem cega)' (nunca traço nem vazio); a normal mostra o número; zero real continua 0", async () => {
      runLibraryReport.mockResolvedValue(movimentos());
      renderWithProviders(<ReportViewer reportKey="movimentacoes_estoque" onBack={() => undefined} />);
      const table = await screen.findByRole("table", { name: "Movimentações de estoque" });
      const [blind, open, zero] = within(table).getAllByRole("row").slice(1);
      expect(within(blind!).getByText("Oculto (contagem cega)")).toBeInTheDocument();
      expect(within(blind!).queryByText("—")).toBeNull();
      expect(within(open!).getByText("2")).toBeInTheDocument();
      expect(within(zero!).getByText("0")).toBeInTheDocument();
      expect(within(table).getAllByText("Oculto (contagem cega)")).toHaveLength(1);
    });

    it("cartão do celular (390 px): a mesma célula oculta mostra o motivo", async () => {
      setViewport(390);
      runLibraryReport.mockResolvedValue(movimentos());
      renderWithProviders(<ReportViewer reportKey="movimentacoes_estoque" onBack={() => undefined} />);
      await screen.findByText("Contagem SINTETICO");
      expect(screen.queryByRole("table")).toBeNull();
      expect(screen.getAllByText("Oculto (contagem cega)")).toHaveLength(1);
    });

    it("paginado pelo servidor: 'Página 1 de 3' e a próxima página pede a página 2", async () => {
      runLibraryReport.mockResolvedValue(movimentos());
      renderWithProviders(<ReportViewer reportKey="movimentacoes_estoque" onBack={() => undefined} />);
      expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
      await userEvent.setup().click(screen.getByRole("button", { name: "Próxima página" }));
      await waitFor(() => expect(lastQuery().page).toBe(2));
    });
  });
  it("sem `onSaveView` (quem não salva visão) o botão não aparece, nem a dica; com ele, o clique leva o relatório e a consulta da tela", async () => {
    const view = renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });
    expect(screen.queryByRole("button", { name: "Salvar visão" })).toBeNull();
    expect(screen.queryByText(/Salvar visões chega em breve/u)).toBeNull();
    view.unmount();
    const onSaveView = vi.fn();
    renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} onSaveView={onSaveView} />);
    await screen.findByRole("group", { name: "Faturamento" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Salvar visão" }));
    expect(onSaveView).toHaveBeenCalledWith({ reportKey: "vendas", query: expect.objectContaining({ preset: "mes_atual", comparison: "nenhuma" }) });
  });

  it("acessível e em 390 px sem rolagem lateral: filtros em coluna e botões de 44 px", async () => {
    setViewport(390);
    runLibraryReport.mockResolvedValue(sinteticoResult({ partial: true, reconciliation: [{ label: "x", reportCents: 1, sourceCents: 2, differenceCents: -1, source: "y" }] }));
    const { container } = renderWithProviders(<ReportViewer reportKey="vendas" onBack={() => undefined} />);
    await screen.findByRole("group", { name: "Faturamento" });
    expect(screen.getByTestId("relatorio-filtros").className).toMatch(/\bgrid-cols-1\b/u);
    expect(screen.getByRole("button", { name: "Exportar CSV" }).className).toMatch(/\bh-11\b/u);
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});
