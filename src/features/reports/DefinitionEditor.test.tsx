import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";

import type { ReportDefinitionBody } from "./api-builder";
import {
  DATASET_TITULOS, DATASET_VENDAS_ITENS, builderResult, definitionView, renderBuilder, serveApi, type FakeCall, type FakeHandler,
} from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { DefinitionEditor, ReportResultView } from "./DefinitionEditor";

const CLIENTE = "c1c1c1c1-1111-4111-8111-111111111111";
const BODY: ReportDefinitionBody = {
  dataset: "vendas_itens", dimensions: ["produto"], measures: ["faturamento_liquido"],
  filters: [{ key: "cliente", op: "em_lista", values: [CLIENTE] }, { key: "canal", op: "em_lista", values: ["pdv"] }],
  sort: [{ key: "faturamento_liquido", direction: "desc" }, { key: "canal", direction: "asc" }],
  period: { from: "2026-12-01", to: "2026-12-15" }, comparison: "periodo_anterior",
};
const DEF = definitionView({ definition: BODY, description: "Só o caixa SINTETICO" });

let calls: FakeCall[] = [];
function serve(extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), { "POST /api/reports/definitions/preview": () => ({ report: builderResult() }), ...extra });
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
  setViewport(1280);
  window.localStorage.clear();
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
    expect(screen.getByRole("checkbox", { name: "Faturamento líquido" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Caixa (PDV)" })).toBeChecked();
    expect(screen.getByLabelText("Período")).toHaveValue("personalizado");
    expect(screen.getByLabelText("De")).toHaveValue("2026-12-01");
    expect(screen.getByLabelText("Comparar com")).toHaveValue("periodo_anterior");
    expect(screen.getByText(/Os que já estiverem no relatório continuam valendo/u)).toBeInTheDocument();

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

describe("ReportResultView — só formata o que o servidor mandou", () => {
  it("comparação, valor restrito e 'sem base' vêm do servidor; negativo é '-R$ 1,00'", () => {
    const result = builderResult({
      totals: { faturamento_liquido: 62000, outro: null }, restricted: ["outro"],
      columns: [
        { key: "produto", label: "Produto", kind: "texto" },
        { key: "faturamento_liquido", label: "Faturamento líquido", kind: "centavos", metricKey: "faturamento" },
        { key: "outro", label: "Custo", kind: "centavos" },
      ],
      totalsComparison: { faturamento_liquido: { currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 } },
      comparison: { mode: "periodo_anterior", period: { from: "2026-11-01", to: "2026-11-22" } },
      reconciliation: [{ label: "Soma × total", reportCents: 61900, sourceCents: 62000, differenceCents: -100, source: "fonte" }],
    });
    renderBuilder(<ReportResultView result={result} />);
    const total = screen.getByRole("group", { name: "Faturamento líquido" });
    expect(total).toHaveTextContent("R$ 620,00");
    expect(within(total).getByTestId("comparison-badge")).toHaveTextContent("+55,00 %");
    expect(within(total).getByTestId("comparison-badge")).toHaveTextContent("+R$ 220,00");
    expect(screen.getByRole("group", { name: "Custo" })).toHaveTextContent("Restrito ao seu perfil");
    expect(screen.getByRole("alert")).toHaveTextContent("-R$ 1,00");
    expect(screen.getByText(/comparado com 01\/11\/2026 a 22\/11\/2026/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sobre esta métrica: Faturamento líquido" })).toBeInTheDocument();
  });
});
