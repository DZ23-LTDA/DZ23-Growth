import { readFileSync } from "node:fs";
import { join } from "node:path";

import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { MetricDefinition } from "./api";
import { ReportResultBody, BLIND_COUNT_TEXT } from "./ReportResultBody";
import { SINTETICO_ESTIMATE_METRIC, SINTETICO_METRIC, renderWithProviders, sinteticoResult } from "./test-utils";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

/**
 * F6-F2B ponto 2: UM componente para o corpo do relatório, usado pelo visualizador da biblioteca (F1) e pelas telas do construtor e das
 * visões (F2). Estes testes prendem o comportamento que antes estava duplicado e a regra de que ninguém mais tem cópia.
 */
const SRC = join(process.cwd(), "src", "features", "reports");
const source = (name: string) => readFileSync(join(SRC, name), "utf8");

beforeEach(() => {
  setViewport(1280);
  Object.values(http).forEach((fn) => fn.mockReset());
});

describe("ReportResultBody — um componente só", () => {
  it("o visualizador (F1) e as telas do construtor (F2) usam o mesmo; nenhuma cópia do corpo sobrou", () => {
    expect(source("ReportViewer.tsx")).toMatch(/from "\.\/ReportResultBody"/u);
    expect(source("ReportViewer.tsx")).not.toMatch(/function ReportBody\b/u);
    expect(source("DefinitionEditor.tsx")).toMatch(/from "\.\/ReportResultBody"/u);
    expect(source("DefinitionEditor.tsx")).not.toMatch(/function ReportResultView\b/u);
    for (const name of ["ReportBuilder.tsx", "SavedViews.tsx"]) {
      expect(source(name)).toMatch(/from "\.\/ReportResultBody"/u);
      expect(source(name)).not.toMatch(/from "\.\/DefinitionEditor";?[^\n]*ReportResultView|ReportResultView[^\n]*from "\.\/DefinitionEditor"/u);
    }
  });
});

describe("ReportResultBody — o que as duas telas precisam", () => {
  it("contagem cega: a célula diz o motivo (nunca traço ou zero); zero real continua 0", () => {
    const result = sinteticoResult({
      columns: [{ key: "produto", label: "Produto", kind: "texto" }, { key: "quantidade", label: "Quantidade", kind: "milesimos" }],
      rows: [{ produto: "A SINTETICO", quantidade: null, contagemCega: true }, { produto: "B SINTETICO", quantidade: 0 }],
      totals: {}, reconciliation: [],
    });
    renderWithProviders(<ReportResultBody result={result} />);
    expect(screen.getAllByText(BLIND_COUNT_TEXT).length).toBeGreaterThan(0);
    expect(screen.queryByText("—")).toBeNull();
  });

  it("F6-FIX-TEXTOS: a margem mostra o aviso de serviço e frete aberto, junto do número; sem o número, não há aviso", () => {
    const { unmount } = renderWithProviders(<ReportResultBody result={sinteticoResult({ totals: { margem_bruta_gerencial_bp: 7000 }, limitations: [] })} />);
    const notice = screen.getByRole("note");
    expect(notice).toHaveTextContent(/pode aparecer maior.*serviços, frete.*CMV é só o custo da mercadoria.*não use este número sozinho/u);
    expect(notice.closest("details")).toBeNull();
    unmount();
    renderWithProviders(<ReportResultBody result={sinteticoResult({ totals: { margem_bruta_gerencial_bp: null } })} />);
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("PEND-218: a margem da mercadoria aparece ao lado da gerencial, cada uma com a sua explicação e um exemplo", () => {
    renderWithProviders(<ReportResultBody result={sinteticoResult({ totals: { margem_bruta_gerencial_bp: 7000, margem_mercadoria_bp: 4000 }, limitations: [] })} />);
    const [gerencial, mercadoria] = screen.getAllByRole("note");
    expect(gerencial).toHaveTextContent(/veja também a Margem da mercadoria/u);
    expect(mercadoria).toHaveTextContent(/sem serviço, frete nem outros custos.*40 % aqui e 70 % na Margem bruta gerencial/u);
    expect(screen.getByTestId("relatorio-totais")).toHaveTextContent(/Margem bruta gerencial.*70.*Margem da mercadoria.*40/su);
  });

  it("J2-D23: a coluna de mês sai como MM/AAAA, na ordem que o servidor mandou; mês vazio continua um traço", () => {
    renderWithProviders(<ReportResultBody result={sinteticoResult({
      columns: [{ key: "mes", label: "Mês da emissão", kind: "mes" }], rows: [{ mes: "2025-12" }, { mes: "2026-01" }, { mes: null }], totals: {}, reconciliation: [],
    })} />);
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["12/2025", "01/2026", "—"]);
  });

  it("J2-D11: a situação de um indicador sai pelo nome, nunca pelo código que a API devolve", () => {
    const situations = ["calculado", "sem_base", "sem_acesso", "parcial_pelo_acesso", "indisponivel"];
    renderWithProviders(<ReportResultBody result={sinteticoResult({
      columns: [{ key: "situacao", label: "Situação", kind: "texto" }], rows: situations.map((situacao) => ({ situacao })), totals: {}, reconciliation: [],
    })} />);
    for (const name of ["Calculado", "Sem base no período", "Sem acesso", "Parcial pelo seu acesso", "Indisponível"]) expect(screen.getByRole("cell", { name })).toBeInTheDocument();
    for (const code of situations) expect(screen.queryByText(code)).toBeNull();
  });

  it("J2-D1: a posição de estoque também diz o motivo na quantidade, no custo e nos totais; quem não vê custo não lê que é a contagem", () => {
    const columns = [
      { key: "produto", label: "Produto", kind: "texto" as const }, { key: "quantidadeMilli", label: "Quantidade em estoque", kind: "milesimos" as const },
      { key: "custoMedioExibido", label: "Custo médio unitário (R$)", kind: "texto" as const },
    ];
    const row = { produto: "Farinha SINTETICO", quantidadeMilli: null, custoMedioExibido: null, contagemCega: true };
    const totals = { estoqueQuantidadeMilli: null };
    const { unmount } = renderWithProviders(<ReportResultBody result={sinteticoResult({ columns, rows: [row], totals, reconciliation: [] })} />);
    expect(screen.getAllByRole("cell", { name: BLIND_COUNT_TEXT })).toHaveLength(2);
    expect(screen.getByRole("group", { name: "Quantidade em estoque" })).toHaveTextContent(BLIND_COUNT_TEXT);
    unmount();
    renderWithProviders(<ReportResultBody result={sinteticoResult({ columns, rows: [{ ...row, custoRestrito: true }], totals, reconciliation: [] })} />);
    expect(screen.getAllByRole("cell", { name: BLIND_COUNT_TEXT })).toHaveLength(1);
    expect(screen.getByRole("cell", { name: "—" })).toBeInTheDocument();
  });

  it("FIX-AUD-W8: a linha em contagem cega está em OUTRA página: o total diz o motivo pelo sinal do servidor; sem o sinal, continua sem base", () => {
    const page = {
      columns: [{ key: "produto", label: "Produto", kind: "texto" as const }, { key: "quantidadeMilli", label: "Quantidade em estoque", kind: "milesimos" as const }],
      rows: [{ produto: "Açúcar SINTETICO", quantidadeMilli: 5000, contagemCega: false }], page: { page: 2, pageSize: 1, total: 2 }, totals: { estoqueQuantidadeMilli: null }, reconciliation: [],
    };
    const { unmount } = renderWithProviders(<ReportResultBody result={sinteticoResult({ ...page, blindCount: true })} />);
    expect(screen.getByRole("group", { name: "Quantidade em estoque" })).toHaveTextContent(BLIND_COUNT_TEXT);
    unmount();
    renderWithProviders(<ReportResultBody result={sinteticoResult(page)} />);
    expect(screen.getByRole("group", { name: "Quantidade em estoque" })).toHaveTextContent("sem base");
  });

  it("J2-D7: valor de lista na tabela sai pelo nome, não pelo código", () => {
    const columns = [{ key: "tipo", label: "Tipo de movimento", kind: "texto" as const }, { key: "origem", label: "Origem", kind: "texto" as const }];
    renderWithProviders(<ReportResultBody result={sinteticoResult({ columns, rows: [{ tipo: "count_adjustment", origem: "ordem_servico" }], totals: {}, reconciliation: [] })} />);
    expect(screen.getByRole("cell", { name: "Ajuste de inventário" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Ordem de serviço" })).toBeInTheDocument();
  });

  it("JUNCAO-W6: total que não é coluna nem métrica do catálogo sai com nome em português e no tipo certo (dinheiro em R$, quantidade em milésimos), com e sem catálogo", () => {
    const totals = { ticketMedioCents: 3775, faturamentoVendasCents: 5000, vendasVendas: 1, faturamentoPdvCents: 2550, vendasPdv: 1, estoqueQuantidadeMilli: 1500, estoqueValorCents: 20000 };
    renderWithProviders(<ReportResultBody result={sinteticoResult({ totals })} />);
    for (const [label, text] of [["Ticket médio", /R\$\s*37,75/u], ["Faturamento (canal vendas)", /R\$\s*50,00/u], ["Quantidade de vendas (canal vendas)", /1/u], ["Faturamento (canal PDV)", /R\$\s*25,50/u],
      ["Quantidade de vendas (canal PDV)", /1/u], ["Quantidade em estoque", /1,5/u], ["Valor do estoque", /R\$\s*200,00/u]] as const) {
      expect(screen.getByRole("group", { name: label })).toHaveTextContent(text);
    }
    expect(screen.getByTestId("relatorio-totais").textContent).not.toMatch(/Cents|Milli|vendasVendas|vendasPdv/u);
  });

  it("o aviso do período aparece à vista, fora do trecho que abre e fecha; sem aviso, nada", () => {
    const text = "O faturamento passou a incluir R$ 100,00 em 11/2026 (1 venda).";
    const { unmount } = renderWithProviders(<ReportResultBody result={sinteticoResult({ notices: [text] })} />);
    const note = screen.getByText(text);
    expect(note).toHaveAttribute("role", "note");
    expect(note.closest("details")).toBeNull();
    unmount();
    renderWithProviders(<ReportResultBody result={sinteticoResult()} />);
    expect(screen.queryByText(/passou a incluir/u)).not.toBeInTheDocument();
  });

  it("parcial, conferência com diferença, 'sem base' e 'Restrito ao seu perfil' vêm do servidor", () => {
    const result = sinteticoResult({
      partial: true, restricted: ["faturamentoCents"],
      totals: { vendas: 3, faturamentoCents: null, margemBp: null },
      reconciliation: [{ label: "Soma × total", reportCents: 61900, sourceCents: 62000, differenceCents: -100, source: "fonte" }],
    });
    renderWithProviders(<ReportResultBody result={result} />);
    expect(screen.getByText("Parte dos dados não aparece pelo seu acesso.")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Faturamento" })).toHaveTextContent("Restrito ao seu perfil");
    expect(screen.getByRole("group", { name: "Margem" })).toHaveTextContent("sem base");
    expect(screen.getByRole("alert")).toHaveTextContent("-R$ 1,00");
  });

  it("paginação: o servidor manda a página e o total; os botões pedem a vizinha; sem onPage não há botões", async () => {
    const onPage = vi.fn();
    const result = sinteticoResult({ page: { page: 2, pageSize: 50, total: 120 } });
    const { unmount } = renderWithProviders(<ReportResultBody result={result} onPage={onPage} />);
    expect(screen.getByText("Página 2 de 3")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Próxima página" }));
    expect(onPage).toHaveBeenCalledWith(3);
    unmount();
    renderWithProviders(<ReportResultBody result={result} />);
    expect(screen.queryByRole("button", { name: "Próxima página" })).toBeNull();
  });

  it("com o catálogo: métrica estimada ganha o selo 'Estimativa' e o rótulo/tipo do total vêm do catálogo quando a coluna não existe", () => {
    const catalog = new Map<string, MetricDefinition>([[SINTETICO_ESTIMATE_METRIC.key, SINTETICO_ESTIMATE_METRIC], [SINTETICO_METRIC.key, SINTETICO_METRIC]]);
    const result = sinteticoResult({ metrics: ["indicador_estimado"], totals: { indicador_estimado: 7 } });
    renderWithProviders(<ReportResultBody result={result} catalog={catalog} />);
    expect(screen.getByText("Estimativa")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Saúde SINTETICO" })).toHaveTextContent("7");
  });

  it("sem catálogo (construtor): rótulo e tipo vêm das colunas e não há selo", () => {
    renderWithProviders(<ReportResultBody result={sinteticoResult()} />);
    expect(screen.getByRole("group", { name: "Faturamento" })).toHaveTextContent("R$ 620,00");
    expect(screen.queryByText("Estimativa")).toBeNull();
  });

  it("'Sobre esta métrica' abre o painel dentro do próprio corpo", async () => {
    http.get.mockResolvedValue({ success: true, data: { items: [SINTETICO_METRIC] } });
    renderWithProviders(<ReportResultBody result={sinteticoResult()} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Sobre esta métrica: Faturamento" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("390 px: linhas viram cartões, sem tabela, e passa no axe", async () => {
    setViewport(390);
    const { container } = renderWithProviders(<ReportResultBody result={sinteticoResult()} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(within(container).getByText("Vendas SINTETICO")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("sem linhas: estado vazio com a próxima ação", () => {
    renderWithProviders(<ReportResultBody result={sinteticoResult({ rows: [], page: { page: 1, pageSize: 50, total: 0 } })} />);
    expect(screen.getByText("Nenhuma linha neste período")).toBeInTheDocument();
  });
});
