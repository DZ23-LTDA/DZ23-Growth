import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { FINANCE_ORIGINS } from "../../../backend/shared/src/finance";
import { REPORT_VALUE_LABELS } from "../../../backend/shared/src/report-value-labels";
import { SALES_ORIGINS } from "../../../backend/shared/src/sales";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";

import type { ReportDefinitionBody } from "./api-builder";
import {
  ACCESS_DONO, ACCESS_PERSONALIZADO, DATASET_TITULOS, DATASET_VENDAS_ITENS, builderResult, definitionView, renderBuilder, serveApi, type FakeCall, type FakeHandler,
} from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

let profile: EffectiveAccess | null = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

import { DefinitionEditor } from "./DefinitionEditor";
import { ReportResultBody } from "./ReportResultBody";

const CLIENTE = "c1c1c1c1-1111-4111-8111-111111111111";
const OUTRO = "c2c2c2c2-2222-4222-8222-222222222222";
const BODY: ReportDefinitionBody = {
  dataset: "vendas_itens", dimensions: ["produto"], measures: ["faturamento_liquido"],
  filters: [{ key: "cliente", op: "em_lista", values: [CLIENTE] }, { key: "canal", op: "em_lista", values: ["pdv"] }],
  sort: [{ key: "faturamento_liquido", direction: "desc" }, { key: "canal", direction: "asc" }],
  period: { from: "2026-12-01", to: "2026-12-15" }, comparison: "periodo_anterior",
};
const DEF = definitionView({ definition: BODY, description: "Só o caixa SINTETICO" });

let calls: FakeCall[] = [];
function serve(extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), {
    "POST /api/reports/definitions/preview": () => ({ report: builderResult() }),
    "GET /api/parties": () => ({ items: [{ id: CLIENTE, name: "Cliente SINTETICO" }, { id: OUTRO, name: "Outro SINTETICO" }] }),
    "GET /api/parties/:id": ({ params }) => ({ id: params.id, name: params.id === CLIENTE ? "Cliente SINTETICO" : "Outro SINTETICO" }),
    ...extra,
  });
}
const patches = () => calls.filter((call) => call.method === "PATCH");

function renderEditor(definition = DEF, datasets = [DATASET_VENDAS_ITENS, DATASET_TITULOS]) {
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  const view = renderBuilder(<DefinitionEditor datasets={datasets} definition={definition} onSaved={onSaved} onCancel={onCancel} />);
  return { ...view, onSaved, onCancel };
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  Object.values(toast).forEach((fn) => fn.mockReset());
  profile = ACCESS_DONO;
  setViewport(1280);
  window.localStorage.clear();
});

describe("DefinitionEditor — nomes das listas (J2-D7)", () => {
  it("toda origem de venda e de título aparece em português, com acento", () => {
    serve();
    for (const [dataset, origins] of [[DATASET_VENDAS_ITENS, SALES_ORIGINS], [DATASET_TITULOS, FINANCE_ORIGINS]] as const) {
      const withOrigins = { ...dataset, filters: [{ key: "origem", label: "Origens", kind: "em_lista", valueType: "lista_fechada", allowedValues: [...origins] }] } as typeof DATASET_TITULOS;
      const body = { ...BODY, dataset: dataset.key, dimensions: [], measures: [], filters: [], sort: [] };
      const { unmount } = renderEditor(definitionView({ definition: body }), [withOrigins]);
      const group = screen.getByRole("group", { name: "Origens" });
      expect(within(group).getAllByRole("checkbox")).toHaveLength(origins.length);
      for (const origin of origins) expect(within(group).getByRole("checkbox", { name: REPORT_VALUE_LABELS.origem![origin]! })).toBeInTheDocument();
      expect(group.textContent).not.toMatch(/Importacao|Ordem servico|Comissao/u);
      unmount();
    }
  });
});

describe("DefinitionEditor — editar sem perder o que a tela não edita", () => {
  it("abre com o que foi salvo e, ao salvar, devolve o filtro por cadastro, a ordenação, o período e a comparação como estavam", async () => {
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...DEF, version: 2 } }) });
    const { onSaved } = renderEditor();
    const user = userEvent.setup();

    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Vendas por produto SINTETICO");
    expect(screen.getByLabelText("Descrição (opcional)")).toHaveValue("Só o caixa SINTETICO");
    expect(screen.getByRole("radio", { name: /Vendas por item/u })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Produto" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Faturamento após descontos" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Caixa (PDV)" })).toBeChecked();
    expect(screen.getByLabelText("Período")).toHaveValue("personalizado");
    expect(screen.getByLabelText("De")).toHaveValue("2026-12-01");
    expect(screen.getByLabelText("Comparar com")).toHaveValue("periodo_anterior");
    // O filtro por cliente agora é editável: o nome vem do servidor pelo id (antes só um aviso de que ele seria preservado).
    expect(await within(screen.getByRole("list", { name: "Clientes no filtro" })).findByText("Cliente SINTETICO")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Ordenar por 1" })).toHaveValue("faturamento_liquido");

    await user.click(screen.getByRole("checkbox", { name: "Quantidade de vendas" }));
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(patches()[0]?.body).toEqual({
      expectedVersion: 1, name: "Vendas por produto SINTETICO", description: "Só o caixa SINTETICO",
      definition: {
        dataset: "vendas_itens", dimensions: ["produto"], measures: ["faturamento_liquido", "vendas_quantidade"],
        filters: [{ key: "canal", op: "em_lista", values: ["pdv"] }, { key: "cliente", op: "em_lista", values: [CLIENTE] }],
        // A ordenação por uma coluna que continua no resultado fica; a que saiu do resultado ("canal" não é dimensão) não vai.
        sort: [{ key: "faturamento_liquido", direction: "desc" }],
        period: { from: "2026-12-01", to: "2026-12-15" }, comparison: "periodo_anterior",
      },
    });
  });

  it("descrição apagada vai como null (o servidor limpa); nome só com espaços não passa", async () => {
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...DEF, version: 2 } }) });
    const { onSaved } = renderEditor();
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Descrição (opcional)"));
    await user.clear(screen.getByLabelText("Nome do relatório"));
    await user.type(screen.getByLabelText("Nome do relatório"), "   ");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    expect(await screen.findByText("Informe o nome do relatório.")).toBeInTheDocument();
    expect(patches()).toHaveLength(0);

    await user.clear(screen.getByLabelText("Nome do relatório"));
    await user.type(screen.getByLabelText("Nome do relatório"), "Outro nome SINTETICO");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patches()[0]?.body).toMatchObject({ name: "Outro nome SINTETICO", description: null });
  });

  it("trocar o conjunto de dados zera dimensões, medidas e filtros (as chaves do outro conjunto não existem neste)", async () => {
    serve();
    renderEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /Títulos financeiros/u }));
    expect(screen.getByRole("checkbox", { name: "Mês" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Valor dos títulos" })).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "Produto" })).toBeNull();
    expect(screen.queryByText(/filtros por cadastro/iu)).toBeNull();
    expect(screen.getByRole("button", { name: "Pré-visualizar" })).toBeDisabled();
  });

  it("a prévia pagina pelo servidor: 'Próxima página' pede a página 2", async () => {
    serve({ "POST /api/reports/definitions/preview": ({ body }) => ({ report: builderResult({ page: { page: (body as { page: number }).page, pageSize: 50, total: 120 } }) }) });
    renderEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    expect(await screen.findByText("Página 2 de 3")).toBeInTheDocument();
    expect(calls.filter((call) => call.path.endsWith("/preview")).map((call) => (call.body as { page: number }).page)).toEqual([1, 2]);
  });

  it("erro da prévia (422 do servidor): mostra a mensagem dele e o formulário continua", async () => {
    serve({ "POST /api/reports/definitions/preview": () => { throw apiError(422, "REPORT_PERIOD_INVALID", "Período impossível. Escolha as duas datas e confira a ordem."); } });
    renderEditor();
    await userEvent.setup().click(screen.getByRole("button", { name: "Pré-visualizar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Período impossível. Escolha as duas datas e confira a ordem.");
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Vendas por produto SINTETICO");
  });

  it("Cancelar sem mudança fecha direto; com mudança pergunta antes de descartar", async () => {
    serve();
    const { onCancel } = renderEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    await user.type(screen.getByLabelText("Nome do relatório"), " mais");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    const ask = await screen.findByRole("alertdialog", { name: "Descartar edições?" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    await user.click(within(ask).getByRole("button", { name: "Continuar editando" }));
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Vendas por produto SINTETICO mais");
  });

  it("390 px e acessibilidade: o editor com a prévia", async () => {
    setViewport(390);
    serve();
    const { container } = renderEditor();
    await userEvent.setup().click(screen.getByRole("button", { name: "Pré-visualizar" }));
    await screen.findByText("P1 SINTETICO");
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});

describe("DefinitionEditor — filtros por cadastro e ordenação (F6-F2B)", () => {
  const FRESH = definitionView({ definition: { ...BODY, filters: [], sort: [], period: { preset: "mes_atual" }, comparison: "nenhuma" } });

  it("escolher um cliente na busca do servidor vai no corpo como filtro em lista de ids; remover tira", async () => {
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...FRESH, version: 2 } }) });
    const { onSaved } = renderEditor(FRESH);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "Clientes" }), "cli");
    await user.click(await screen.findByRole("button", { name: "Cliente SINTETICO" }));
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    await screen.findByRole("table", { name: "Vendas por produto SINTETICO" });
    expect((calls.find((call) => call.path.endsWith("/preview"))?.body as { definition: { filters: unknown } }).definition.filters).toEqual([{ key: "cliente", op: "em_lista", values: [CLIENTE] }]);

    await user.click(screen.getByRole("button", { name: "Remover Cliente SINTETICO do filtro Clientes" }));
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((patches()[0]?.body as { definition: { filters: unknown } }).definition.filters).toEqual([]);
  });

  it("perfil que não vê clientes: o filtro salvo aparece com aviso, não busca nada e é devolvido igual ao salvar", async () => {
    profile = ACCESS_PERSONALIZADO;
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...DEF, version: 2 } }) });
    const { onSaved } = renderEditor();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Salvar alterações" }));
    expect(screen.getByText(/não tem acesso a este cadastro/iu)).toBeInTheDocument();
    expect(screen.getByText("1 cadastro no filtro")).toBeInTheDocument();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((patches()[0]?.body as { definition: { filters: unknown } }).definition.filters).toContainEqual({ key: "cliente", op: "em_lista", values: [CLIENTE] });
    expect(calls.filter((call) => call.path.startsWith("/api/parties"))).toHaveLength(0);
  });

  it("filtro por cadastro que a tela não sabe montar continua valendo e a tela avisa", async () => {
    const dataset = { ...DATASET_VENDAS_ITENS, filters: [...DATASET_VENDAS_ITENS.filters, { key: "novo_cadastro", label: "Novos", kind: "em_lista" as const, valueType: "uuid" as const }] };
    const def = definitionView({ definition: { ...BODY, filters: [{ key: "novo_cadastro", op: "em_lista", values: [OUTRO] }] } });
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...def, version: 2 } }) });
    const { onSaved } = renderEditor(def, [dataset]);
    expect(screen.getByText(/ainda não podem ser editados aqui/u)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((patches()[0]?.body as { definition: { filters: unknown } }).definition.filters).toEqual([{ key: "novo_cadastro", op: "em_lista", values: [OUTRO] }]);
  });

  it("ordenação: escolhe a coluna e a direção; só colunas do relatório; até 3; sem repetir; sai junto com a coluna removida", async () => {
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...FRESH, version: 2 } }) });
    const { onSaved } = renderEditor(FRESH);
    const user = userEvent.setup();
    expect(screen.queryByRole("combobox", { name: "Ordenar por 1" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Adicionar ordenação" }));
    const column = screen.getByRole("combobox", { name: "Ordenar por 1" });
    expect(within(column).getAllByRole("option").map((option) => option.textContent)).toEqual(["Produto", "Faturamento após descontos"]);
    await user.selectOptions(column, "faturamento_liquido");
    await user.selectOptions(screen.getByRole("combobox", { name: "Direção da ordenação 1" }), "desc");

    await user.click(screen.getByRole("checkbox", { name: "Quantidade de vendas" }));
    await user.click(screen.getByRole("button", { name: "Adicionar ordenação" }));
    expect(within(screen.getByRole("combobox", { name: "Ordenar por 2" })).getAllByRole("option").map((option) => option.textContent)).toEqual(["Produto", "Quantidade de vendas"]);
    await user.selectOptions(screen.getByRole("combobox", { name: "Ordenar por 2" }), "vendas_quantidade");
    await user.click(screen.getByRole("button", { name: "Adicionar ordenação" }));
    expect(screen.getByRole("button", { name: "Adicionar ordenação" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Remover ordenação 3" }));

    // a coluna sai do relatório: a ordenação dela sai junto (o servidor recusaria uma ordenação fora do resultado)
    await user.click(screen.getByRole("checkbox", { name: "Quantidade de vendas" }));
    expect(screen.queryByRole("combobox", { name: "Ordenar por 2" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect((patches()[0]?.body as { definition: { sort: unknown } }).definition.sort).toEqual([{ key: "faturamento_liquido", direction: "desc" }]);
  });

  it("390 px e acessibilidade com o filtro de cliente e a ordenação abertos", async () => {
    setViewport(390);
    serve();
    const { container } = renderEditor();
    await screen.findByText("Cliente SINTETICO");
    await expectNoAxeViolations(container);
  });
});
describe("ReportResultBody (antes ReportResultView) — só formata o que o servidor mandou", () => {
  it("comparação, valor restrito e 'sem base' vêm do servidor; negativo é '-R$ 1,00'", () => {
    const result = builderResult({
      totals: { faturamento_liquido: 62000, outro: null }, restricted: ["outro"],
      columns: [
        { key: "produto", label: "Produto", kind: "texto" },
        { key: "faturamento_liquido", label: "Faturamento após descontos", kind: "centavos", metricKey: "vendas_itens_faturamento" },
        { key: "outro", label: "Custo", kind: "centavos" },
      ],
      totalsComparison: { faturamento_liquido: { currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 } },
      comparison: { mode: "periodo_anterior", period: { from: "2026-11-01", to: "2026-11-22" } },
      reconciliation: [{ label: "Soma × total", reportCents: 61900, sourceCents: 62000, differenceCents: -100, source: "fonte" }],
    });
    renderBuilder(<ReportResultBody result={result} />);
    const total = screen.getByRole("group", { name: "Faturamento após descontos" });
    expect(total).toHaveTextContent("R$ 620,00");
    expect(within(total).getByTestId("comparison-badge")).toHaveTextContent("+55,00 %");
    expect(within(total).getByTestId("comparison-badge")).toHaveTextContent("+R$ 220,00");
    expect(screen.getByRole("group", { name: "Custo" })).toHaveTextContent("Restrito ao seu perfil");
    expect(screen.getByRole("alert")).toHaveTextContent("-R$ 1,00");
    expect(screen.getByText(/comparado com 01\/11\/2026 a 22\/11\/2026/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sobre esta métrica: Faturamento após descontos" })).toBeInTheDocument();
  });
});
