import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError } from "@/test/parties";

import { DreView } from "./DreView";
import { CC_LOJA, LAYOUT_COPIA, LAYOUT_PADRAO, dre } from "./test-fixtures";
import { serve, type Call } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

let calls: Call[] = [];
const dreCalls = () => calls.filter((call) => call.path === "/api/finance/dre");

beforeEach(() => {
  accessState.options = {};
});
afterEach(() => {
  restoreViewport();
  vi.restoreAllMocks();
});

const grid = () => screen.findByRole("table", { name: /DRE gerencial/i });
const summary = () => screen.findByRole("region", { name: "Resumo do DRE" });
const rowOf = async (name: RegExp) => within(await grid()).getByRole("row", { name });

describe("DRE gerencial — o que o dono vê", () => {
  it("o título diz DRE gerencial e que não é a demonstração contábil", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    expect(await screen.findByRole("heading", { name: "DRE gerencial" })).toBeInTheDocument();
    expect(screen.getByText(/não substitui a demonstração contábil/i)).toBeInTheDocument();
  });

  it("por competência: lucro líquido R$ 858,27; no caixa: R$ 58,27", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    expect(await within(await summary()).findByText("R$ 858,27")).toBeInTheDocument();
    expect(dreCalls()[0]!.query).toEqual({ from: "2026-01", to: "2026-12", basis: "competencia" });

    await userEvent.click(screen.getByRole("button", { name: "Caixa" }));
    expect(await within(await summary()).findByText("R$ 58,27")).toBeInTheDocument();
    expect(dreCalls().at(-1)!.query).toMatchObject({ basis: "caixa" });
    expect(screen.getByRole("button", { name: "Caixa" })).toHaveAttribute("aria-pressed", "true");
  });

  it("explica em uma linha cada base", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    expect(await screen.findByText(/no mês em que a venda ou a despesa aconteceu, mesmo sem ter sido paga/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Caixa" }));
    expect(await screen.findByText(/no mês em que o dinheiro entrou ou saiu da conta/i)).toBeInTheDocument();
  });

  it("meses lado a lado, total e % da receita (a despesa fica negativa)", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    const table = await grid();
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Linha", "nov/2026", "dez/2026", "Total", "% da receita"]);
    const lucro = await rowOf(/Lucro líquido/);
    expect(within(lucro).getAllByRole("cell").map((c) => c.textContent)).toEqual(["R$ 0,00", "R$ 858,27", "R$ 858,27", "71,52%"]);
    const despesas = await rowOf(/Despesas operacionais/);
    expect(within(despesas).getAllByRole("cell").map((c) => c.textContent)).toEqual(["R$ 0,00", "-R$ 350,00", "-R$ 350,00", "-29,17%"]);
    // linha sem % (investimentos) mostra traço
    const invest = await rowOf(/Investimentos/);
    expect(within(invest).getAllByRole("cell").at(-1)!.textContent).toBe("—");
    // título "Fora do resultado" é só um cabeçalho de grupo
    expect(within(await rowOf(/Fora do resultado/)).queryAllByRole("cell")).toHaveLength(0);
  });

  it("selo 'Confere com os lançamentos' quando a diferença é zero", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    expect(await screen.findByRole("status", { name: /confere/i })).toHaveTextContent("Confere com os lançamentos");
  });

  it("diferença do razão nunca é escondida", async () => {
    calls = serve(api, { dre: () => dre("competencia", { ledgerCheck: { ledgerResultCents: 85_827, reportResultCents: 85_817, differenceCents: 10 } }) });
    renderWithClient(<DreView />);
    const alert = await screen.findByRole("alert", { name: /diferença/i });
    expect(alert).toHaveTextContent("Diferença de R$ 0,10 — avise o suporte");
    expect(alert).toHaveTextContent("Razão R$ 858,27 · Relatório R$ 858,17");
  });

  it("'Não classificado' aparece com o valor e o link para classificar", async () => {
    calls = serve(api, {
      dre: () => dre("competencia", { unclassified: { key: "nao_classificado", label: "Não classificado", kind: "categorias", months: { "2026-11": 0, "2026-12": -1_500 }, totalCents: -1_500, percentOfRevenueBp: null } }),
    });
    renderWithClient(<DreView />);
    const row = await rowOf(/Não classificado/);
    expect(within(row).getAllByRole("cell").map((c) => c.textContent)).toContain("-R$ 15,00");
    await userEvent.click(within(row).getByRole("button", { name: /classificar/i }));
    expect(await screen.findByRole("dialog", { name: "Modelo de DRE" })).toBeInTheDocument();
  });

  it("sem permissão para editar o modelo: o link vira orientação e não há 'Editar modelo'", async () => {
    accessState.options = { denyActions: [["finance_setup", "edit"]] };
    calls = serve(api, {
      dre: () => dre("competencia", { unclassified: { key: "nao_classificado", label: "Não classificado", kind: "categorias", months: { "2026-11": 0, "2026-12": -1_500 }, totalCents: -1_500, percentOfRevenueBp: null } }),
    });
    renderWithClient(<DreView />);
    const row = await rowOf(/Não classificado/);
    expect(within(row).queryByRole("button", { name: /classificar/i })).toBeNull();
    expect(within(row).getByText(/peça a quem administra/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Editar modelo" })).toBeNull();
  });

  it("de onde veio: valor do mês por competência leva ao Financeiro filtrado; no caixa não há link", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    const despesas = await rowOf(/Despesas operacionais/);
    expect(within(despesas).getByRole("link", { name: /contas a pagar de dez\/2026/i })).toHaveAttribute("href", "/dashboard/financeiro?aba=pagar&competencia=2026-12");
    // mês sem valor não tem link
    expect(within(despesas).getAllByRole("link")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Caixa" }));
    await waitFor(async () => expect(within(await rowOf(/Despesas operacionais/)).queryAllByRole("link")).toHaveLength(0));
  });

  it("mês fechado com o modelo de antes: a tela diz quais meses e não leva para uma classificação que não é a dele", async () => {
    calls = serve(api, { dre: () => dre("competencia", { closedLayoutMonths: ["2026-12"] }) });
    renderWithClient(<DreView />);
    expect(await screen.findByText("Com o modelo de DRE de antes da última mudança, porque o mês já estava fechado: dez/2026.")).toBeInTheDocument();
    expect(within(await rowOf(/Despesas operacionais/)).queryAllByRole("link")).toHaveLength(0);
  });

  it("CBS e IBS a recuperar das compras: a tela diz quanto saiu da despesa e para onde foi", async () => {
    calls = serve(api, { dre: () => dre("competencia", { saleTaxes: { included: true, addedCents: 0, months: {}, notesCents: 0, purchaseCreditCents: 0, reformCreditCents: 8_610, postedCents: 0, salesWithoutNote: 0 } }) });
    renderWithClient(<DreView />);
    expect(await screen.findByText(/CBS e IBS a recuperar das compras: R\$\s86,10 saíram da despesa e abatem os impostos cobrados do cliente, fora do resultado\./u)).toBeInTheDocument();
  });

  it("receita líquida: a tela diz quanto das deduções veio das notas de venda e quantas vendas estão sem nota", async () => {
    const saleTaxes = (salesWithoutNote: number, addedCents = 12_793, postedCents = 0) => ({ saleTaxes: { included: true, addedCents, months: {}, notesCents: 38_378, purchaseCreditCents: 25_585, postedCents, salesWithoutNote } });
    calls = serve(api, { dre: () => dre("competencia", saleTaxes(2)) });
    const { unmount } = renderWithClient(<DreView />);
    expect(await screen.findByText(/As deduções incluem R\$\s383,78 de ICMS, PIS e Cofins das notas de venda, menos R\$\s255,85 de crédito das compras/u)).toBeInTheDocument();
    expect(screen.getByText("2 vendas do período estão sem nota autorizada: o imposto delas não foi descontado.")).toBeInTheDocument();
    unmount();
    calls = serve(api, { dre: () => dre("competencia", saleTaxes(1, 0)) });
    renderWithClient(<DreView />);
    expect(await screen.findByText("1 venda do período está sem nota autorizada: o imposto dela não foi descontado.")).toBeInTheDocument();
    expect(screen.queryByText(/As deduções incluem/u)).toBeNull();
    expect(screen.queryByText(/Confira as deduções/u)).toBeNull();
    expect(screen.queryByText(/unidades que o seu acesso alcança/u)).toBeNull();
    cleanup();
    calls = serve(api, { dre: () => dre("competencia", { saleTaxes: { ...saleTaxes(0).saleTaxes, salesWithoutNoteByUnit: true } }) });
    renderWithClient(<DreView />);
    expect(await screen.findByText("O aviso de venda sem nota autorizada conta só as vendas das unidades que o seu acesso alcança.")).toBeInTheDocument();
    cleanup();
    calls = serve(api, { dre: () => dre("competencia", saleTaxes(0, 2_793, 10_000)) });
    renderWithClient(<DreView />);
    expect(await screen.findByText(/Confira as deduções: foram lançados R\$\s100,00 .* a DRE acertou R\$\s27,93\. Se no lançado há outra dedução/u)).toBeInTheDocument();
    expect(screen.queryByText(/As deduções incluem/u)).toBeNull();
  });

  it("filtro por centro de custo: a tela avisa que o imposto das notas ficou fora; sem a regra, nenhum aviso", async () => {
    calls = serve(api, { dre: () => dre("competencia", { saleTaxes: { included: false, addedCents: 0, months: {}, notesCents: 0, purchaseCreditCents: 0, postedCents: 0, salesWithoutNote: 0 } }) });
    const { unmount } = renderWithClient(<DreView />);
    expect(await screen.findByText(/a nota não se divide por centro/u)).toBeInTheDocument();
    unmount();
    calls = serve(api);
    renderWithClient(<DreView />);
    await grid();
    expect(screen.queryByText(/notas de venda/u)).toBeNull();
  });

  it("sem mês guardado, o aviso do modelo de antes não aparece", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    await grid();
    expect(screen.queryByText(/modelo de DRE de antes/u)).toBeNull();
  });

  it("perfil restrito: 'Você vê só parte da empresa'", async () => {
    calls = serve(api, { dre: () => dre("competencia", { partial: true }) });
    renderWithClient(<DreView />);
    expect(await screen.findByText("Você vê só parte da empresa")).toBeInTheDocument();
  });
});

describe("DRE gerencial — filtros e modelos", () => {
  it("troca de modelo e de centro de custo pedem o relatório de novo", async () => {
    calls = serve(api);
    renderWithClient(<DreView />);
    await grid();
    await userEvent.selectOptions(screen.getByLabelText("Modelo de DRE"), LAYOUT_COPIA);
    await waitFor(() => expect(dreCalls().at(-1)!.query).toMatchObject({ layoutId: LAYOUT_COPIA }));
    await userEvent.selectOptions(screen.getByLabelText("Centro de custo"), CC_LOJA);
    await waitFor(() => expect(dreCalls().at(-1)!.query).toMatchObject({ layoutId: LAYOUT_COPIA, costCenterIds: CC_LOJA }));
    expect(LAYOUT_PADRAO).toBeTruthy();
  });

  it("mês final antes do inicial: mensagem do servidor com o que fazer", async () => {
    calls = serve(api, { errors: { "GET /api/finance/dre": apiError(422, "DRE_RANGE_INVALID", "O mês final vem antes do inicial. Escolha um período em ordem (de AAAA-MM até AAAA-MM).") } });
    renderWithClient(<DreView />);
    expect(await screen.findByText(/O mês final vem antes do inicial/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2026-03" } });
    await waitFor(() => expect(dreCalls().at(-1)!.query).toMatchObject({ from: "2026-03" }));
  });
});

describe("DRE gerencial — estados, CSV, acessibilidade e celular", () => {
  it("carregando, erro com 'Tentar de novo' e sem permissão", async () => {
    calls = serve(api, { replies: { "GET /api/finance/dre": () => new Promise(() => undefined) } });
    const first = renderWithClient(<DreView />);
    expect(await screen.findByLabelText("Carregando o DRE")).toBeInTheDocument();
    first.unmount();

    let fail = true;
    calls = serve(api, { replies: { "GET /api/finance/dre": () => { if (fail) throw apiError(500, "INTERNAL", "Algo deu errado."); return { success: true, data: { report: dre() } }; } } });
    const second = renderWithClient(<DreView />);
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    fail = false;
    await userEvent.click(retry);
    expect(await grid()).toBeInTheDocument();
    second.unmount();

    calls = serve(api, { errors: { "GET /api/finance/dre": apiError(403, "ACCESS_OWN_ONLY", "Você só vê os seus títulos.") } });
    renderWithClient(<DreView />);
    expect(await screen.findByText(/não vê o DRE/i)).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("Exportar CSV leva as linhas, os meses, o total e o % da receita", async () => {
    calls = serve(api);
    const created: Blob[] = [];
    Object.assign(URL, { createObjectURL: (blob: Blob) => { created.push(blob); return "blob:fake"; }, revokeObjectURL: () => undefined });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    renderWithClient(<DreView />);
    await grid();
    await userEvent.click(screen.getByRole("button", { name: "Exportar CSV" }));
    const text = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.readAsText(created[0]!); });
    expect(text).toContain("Linha;nov/2026;dez/2026;Total;% da receita");
    expect(text).toContain("'= Lucro líquido;0,00;858,27;858,27;71,52%");
    expect(text).toContain("(−) Despesas operacionais;0,00;-350,00;-350,00;-29,17%");
  });

  it("sem violações de acessibilidade (axe)", async () => {
    calls = serve(api);
    const { container } = renderWithClient(<DreView />);
    await grid();
    await expectNoAxeViolations(container);
  });

  it("390 px: meses rolam só dentro da tabela, com a primeira coluna fixa", async () => {
    setViewport(390);
    calls = serve(api);
    renderWithClient(<DreView />);
    const table = await grid();
    const scroller = table.closest("[data-scroll-x]") as HTMLElement;
    expect(scroller.className).toMatch(/overflow-x-auto/);
    expect(within(table).getAllByRole("columnheader")[0]!.className).toMatch(/sticky/);
    expect(within(table).getAllByRole("rowheader")[0]!.className).toMatch(/sticky/);
  });
});
