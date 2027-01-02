import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { setViewport } from "@/test/parties";

import type { PosSalesReport } from "./reports-api";
import { PosSalesReportPanel } from "./PosSalesReportPanel";
import { SHIFT, TERMINAL, TERMINAL_2, apiError, fakeApi, makeTerminal, networkError, renderPos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

/*
 * F5-R1 — painel "Relatório de vendas do caixa" na aba Avançado: mostra o relatório do SERVIDOR (totais, cancelamentos, forma de
 * pagamento, vendedor e produto) com filtros de período, terminal, vendedor e turno; estados de carregando, erro e vazio; CSV do
 * servidor; acessível e em 390 px. O navegador só formata. Dados SINTETICOS.
 */
const mockedApi = fakeApi(api);
const PERIOD = { from: "2026-12-01", to: "2026-12-19" };

function report(overrides: Partial<PosSalesReport> = {}): PosSalesReport {
  return {
    from: PERIOD.from, to: PERIOD.to, timeZone: "America/Sao_Paulo", generatedAt: "2026-12-19T20:00:00.000Z", ownOnly: false,
    filters: { shiftId: null, terminalId: null, sellerId: null },
    totals: { salesCount: 2, totalCents: 7365, discountCents: 150, averageTicketCents: 3682, canceledCount: 1, canceledTotalCents: 3600 },
    byPayment: [{ method: "dinheiro", salesCount: 1, amountCents: 4055 }, { method: "pix", salesCount: 1, amountCents: 2000 }, { method: "debito", salesCount: 1, amountCents: 1310 }],
    bySeller: [
      { sellerId: "u-ana", sellerName: "Ana SINTETICO", salesCount: 1, totalCents: 6055, discountCents: 150 },
      { sellerId: "u-beto", sellerName: "Beto SINTETICO", salesCount: 1, totalCents: 1310, discountCents: 0 },
    ],
    byProduct: { count: 3, limit: 100, items: [
      { productId: "p-pao", name: "Pão SINTETICO", qtyMilli: 3000, totalCents: 326 },
      { productId: "p-queijo", name: "Queijo SINTETICO", qtyMilli: 1500, totalCents: 5839 },
      { productId: "p-cafe", name: "Café SINTETICO", qtyMilli: 1000, totalCents: 1200 },
    ] },
    ...overrides,
  };
}

/** Vendas uma a uma: o relatório `vendas_do_caixa` da biblioteca (FIX-L1), com os itens de cada venda contados no servidor. */
const listResult = (rows: Array<Record<string, unknown>>, total = rows.length) => ({ success: true, data: { report: {
  reportKey: "vendas_do_caixa", title: "Vendas do caixa, uma a uma", period: PERIOD, comparison: { mode: "nenhuma", period: null },
  columns: [{ key: "data", label: "Data", kind: "data" }, { key: "itens", label: "Itens", kind: "inteiro" }, { key: "totalCents", label: "Total", kind: "centavos" }, { key: "vendedor", label: "Vendedor", kind: "texto" }],
  rows, page: { page: 1, pageSize: 8, total }, totals: {}, totalsComparison: null, reconciliation: [], metrics: [], metricBases: {}, partial: false, restricted: [], limitations: [],
  generatedAt: "2026-12-19T20:00:00.000Z", dataAsOf: "2026-12-19T20:00:00.000Z", timeZone: "America/Sao_Paulo",
} } });
let salesList: () => unknown;
let answer: () => unknown;
const reportCalls = () => mockedApi.get.mock.calls.filter(([path]) => path === "/api/pos/v2/reports/sales");

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  answer = () => ({ success: true, data: report() });
  salesList = () => listResult([{ data: "2026-12-18", itens: 3, totalCents: 6055, vendedor: "Ana SINTETICO" }, { data: "2026-12-10", itens: 1, totalCents: 1310, vendedor: null }]);
  mockedApi.get.mockImplementation(async (path: string) => {
    if (path === "/api/pos/v2/terminals") return { success: true, data: { items: [makeTerminal({ id: TERMINAL, name: "Caixa 1" }), makeTerminal({ id: TERMINAL_2, name: "Caixa 2", code: "CX2" })] } };
    if (path === "/api/pos/v2/reports/sales") return answer();
    if (path === "/api/pos/v2/reports/sales.csv") return new Blob(["\uFEFFData;Venda\r\n"], { type: "text/csv" });
    if (path === "/api/reports/library/vendas_do_caixa") return salesList();
    throw new Error(`chamada inesperada: GET ${path}`);
  });
  setViewport(1280);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PosSalesReportPanel — relatório de vendas do caixa vindo do servidor (F5-R1)", () => {
  it("mostra totais, cancelamentos, formas de pagamento, vendedores e produtos como o servidor mandou; pede o período ao servidor", async () => {
    const { container } = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    const section = await screen.findByRole("region", { name: "Relatório de vendas do caixa" });
    const totals = await within(section).findByRole("group", { name: "Vendas válidas" });
    expect(totals).toHaveTextContent("2");
    expect(totals).toHaveTextContent(/R\$\s*73,65/u);
    expect(within(section).getByRole("group", { name: "Descontos concedidos" })).toHaveTextContent(/R\$\s*1,50/u);
    expect(within(section).getByRole("group", { name: "Cancelamentos" })).toHaveTextContent(/1.*R\$\s*36,00/u);
    expect(within(section).getByRole("group", { name: "Ticket médio" })).toHaveTextContent(/R\$\s*36,82/u);

    const payments = within(section).getByRole("table", { name: "Por forma de pagamento" });
    expect(within(payments).getByRole("row", { name: /Dinheiro/u })).toHaveTextContent(/R\$\s*40,55/u);
    expect(within(payments).getByRole("row", { name: /Débito/u })).toHaveTextContent(/R\$\s*13,10/u);
    const sellers = within(section).getByRole("table", { name: "Por vendedor" });
    expect(within(sellers).getByRole("row", { name: /Ana SINTETICO/u })).toHaveTextContent(/R\$\s*60,55.*R\$\s*1,50/u);
    const products = within(section).getByRole("table", { name: "Por produto" });
    expect(within(products).getByRole("row", { name: /Queijo SINTETICO/u })).toHaveTextContent(/1,5.*R\$\s*58,39/u);
    expect(within(products).getByRole("row", { name: /Pão SINTETICO/u })).toHaveTextContent(/3.*R\$\s*3,26/u);

    expect(reportCalls()[0]![1]).toMatchObject({ query: { from: "2026-12-01", to: "2026-12-19" }, skipGlobalErrorHandler: true });
    await expectNoAxeViolations(container);
  });

  it("filtros de terminal, vendedor e turno aberto vão ao servidor (o navegador não filtra nem soma)", async () => {
    const user = userEvent.setup();
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} currentShiftId={SHIFT} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Terminal" }), TERMINAL_2);
    await waitFor(() => expect(reportCalls().at(-1)![1]).toMatchObject({ query: { from: "2026-12-01", to: "2026-12-19", terminalId: TERMINAL_2 } }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Vendedor" }), "u-beto");
    await waitFor(() => expect(reportCalls().at(-1)![1]).toMatchObject({ query: { terminalId: TERMINAL_2, sellerId: "u-beto" } }));
    await user.click(screen.getByRole("checkbox", { name: "Só o turno aberto agora" }));
    await waitFor(() => expect(reportCalls().at(-1)![1]).toMatchObject({ query: { shiftId: SHIFT, sellerId: "u-beto" } }));
  });

  it("período inválido (início depois do fim): avisa no campo e não pede ao servidor", async () => {
    const user = userEvent.setup();
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    const before = reportCalls().length;
    const from = screen.getByLabelText("De");
    await user.clear(from);
    await user.type(from, "2026-12-25");
    expect(await screen.findByText("A data inicial vem depois da final.")).toBeInTheDocument();
    expect(from).toHaveAttribute("aria-invalid", "true");
    expect(reportCalls()).toHaveLength(before);
  });

  it("\"só os seus\": avisa que são só as suas vendas e não oferece outro vendedor", async () => {
    answer = () => ({ success: true, data: report({ ownOnly: true, bySeller: [{ sellerId: "u-ana", sellerName: "Ana SINTETICO", salesCount: 1, totalCents: 6055, discountCents: 150 }] }) });
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Só as suas vendas (dos turnos que você abriu).")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Vendedor" })).toBeNull();
  });

  it("vazio: zero real do servidor com explicação (sem tabelas vazias)", async () => {
    salesList = () => listResult([]);
    answer = () => ({ success: true, data: report({
      totals: { salesCount: 0, totalCents: 0, discountCents: 0, averageTicketCents: 0, canceledCount: 0, canceledTotalCents: 0 },
      byPayment: [], bySeller: [], byProduct: { count: 0, limit: 100, items: [] },
    }) });
    const { container } = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Nenhuma venda do caixa neste período")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("carregando e depois erro do servidor (422): mensagem do servidor com Tentar de novo; nunca zeros", async () => {
    const user = userEvent.setup();
    let fail = true;
    answer = () => {
      if (fail) throw apiError(422, "POS_REPORT_TOO_LARGE", "O período tem mais de 20.000 vendas do caixa. Escolha um período menor.");
      return { success: true, data: report() };
    };
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(screen.getByText("Carregando o relatório do caixa…")).toBeInTheDocument();
    expect(await screen.findByText("O período tem mais de 20.000 vendas do caixa. Escolha um período menor.")).toBeInTheDocument();
    expect(screen.queryByText(/R\$\s*0,00/u)).toBeNull();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("group", { name: "Vendas válidas" })).toHaveTextContent(/R\$\s*73,65/u);
  });

  it("resposta fora do contrato vira erro (não zero); 403 explica o acesso", async () => {
    answer = () => ({ success: true, data: { ...report(), totals: { salesCount: "2" } } });
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Não foi possível carregar o relatório do caixa")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Vendas válidas" })).toBeNull();
  });

  it("sem acesso (403): explica o perfil, sem botão de tentar de novo", async () => {
    answer = () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); };
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Seu perfil não inclui o relatório do caixa. Peça a quem administra a empresa para liberar.")).toBeInTheDocument();
  });

  it("Exportar CSV baixa o arquivo gerado pelo servidor, com os mesmos filtros", async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => "blob:csv");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(mockedApi.get).toHaveBeenCalledWith("/api/pos/v2/reports/sales.csv", expect.objectContaining({
      query: { from: "2026-12-01", to: "2026-12-19" }, responseType: "blob", skipGlobalErrorHandler: true,
    }));
    expect(createObjectURL).toHaveBeenCalled();
    // Espera o endereço ser liberado: o temporizador não pode sobrar para o teste seguinte.
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalled(), { timeout: 3000 });
  });

  it("FIX-R1 G-01: enquanto os números na tela são do filtro anterior, Exportar CSV fica desligado (o arquivo bate com a tela)", async () => {
    const user = userEvent.setup();
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    expect(screen.getByRole("button", { name: "Exportar CSV" })).toBeEnabled();
    let release: (value: unknown) => void = () => undefined;
    answer = () => new Promise((resolve) => { release = resolve; });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Terminal" }), TERMINAL_2);
    await waitFor(() => expect(reportCalls().at(-1)![1]).toMatchObject({ query: { terminalId: TERMINAL_2 } }));
    expect(screen.getByRole("group", { name: "Vendas válidas" })).toHaveTextContent(/R\$\s*73,65/u);
    expect(screen.getByRole("button", { name: "Exportar CSV" })).toBeDisabled();
    release({ success: true, data: report({ filters: { shiftId: null, terminalId: TERMINAL_2, sellerId: null } }) });
    await waitFor(() => expect(screen.getByRole("button", { name: "Exportar CSV" })).toBeEnabled());
  });

  it("FIX-R1 G-02 (prova do falso positivo): trocar o filtro para um período que o servidor recusa mostra a mensagem, não os números antigos", async () => {
    const user = userEvent.setup();
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    answer = () => { throw apiError(422, "POS_REPORT_TOO_LARGE", "O período tem mais de 20.000 vendas do caixa. Escolha um período menor."); };
    await user.selectOptions(await screen.findByRole("combobox", { name: "Terminal" }), TERMINAL_2);
    expect(await screen.findByText("O período tem mais de 20.000 vendas do caixa. Escolha um período menor.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Vendas válidas" })).toBeNull();
  });

  it("FIX-R1 G-04: falha do servidor (5xx) não culpa a internet; sem conexão, sim", async () => {
    answer = () => { throw apiError(503, "SERVICE_UNAVAILABLE", ""); };
    const first = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Não foi possível carregar o relatório agora. Tente de novo em instantes.")).toBeInTheDocument();
    expect(screen.queryByText("Confira a internet e tente de novo.")).toBeNull();
    first.unmount();
    answer = () => { throw networkError(); };
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Confira a internet e tente de novo.")).toBeInTheDocument();
  });

  it("FIX-R1 G-06: terminal escolhido que deixa de estar ativo continua visível no filtro (a tela mostra o filtro que vai ao servidor)", async () => {
    const user = userEvent.setup();
    const { client } = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    const select = await screen.findByRole("combobox", { name: "Terminal" });
    await user.selectOptions(select, TERMINAL_2);
    mockedApi.get.mockImplementation(async (path: string) => {
      if (path === "/api/pos/v2/terminals") return { success: true, data: { items: [makeTerminal({ id: TERMINAL, name: "Caixa 1" }), makeTerminal({ id: TERMINAL_2, name: "Caixa 2", code: "CX2", active: false })] } };
      if (path === "/api/pos/v2/reports/sales") return answer();
      if (path === "/api/reports/library/vendas_do_caixa") return salesList();
    throw new Error(`chamada inesperada: GET ${path}`);
    });
    await client.invalidateQueries();
    await waitFor(() => expect(mockedApi.get.mock.calls.filter(([path]) => path === "/api/pos/v2/terminals").length).toBeGreaterThan(1));
    await waitFor(() => expect((select as HTMLSelectElement).selectedOptions[0]?.textContent).toMatch(/Caixa 2/u));
    expect(reportCalls().at(-1)![1]).toMatchObject({ query: { terminalId: TERMINAL_2 } });
  });

  it("FIX-R1 G-07: resposta sem timeZone ou com filtros fora do formato vira erro (não chega à tela)", async () => {
    const withoutZone: Record<string, unknown> = { ...report() };
    delete withoutZone.timeZone;
    answer = () => ({ success: true, data: withoutZone });
    const first = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Não foi possível carregar o relatório do caixa")).toBeInTheDocument();
    first.unmount();
    answer = () => ({ success: true, data: { ...report(), filters: { shiftId: 7, terminalId: null, sellerId: null } } });
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByText("Não foi possível carregar o relatório do caixa")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Vendas válidas" })).toBeNull();
  });

  it("FIX-R1 G-03 e G-08: o link do download entra na página no clique, o endereço só é liberado depois, e o nome do arquivo leva os filtros", async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => "blob:csv");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const clicked: Array<{ attached: boolean; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ attached: document.body.contains(this), download: this.download });
    });
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Terminal" }), TERMINAL_2);
    await waitFor(() => expect(screen.getByRole("button", { name: "Exportar CSV" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0]).toEqual({ attached: true, download: "vendas-caixa-2026-12-01-a-2026-12-19-terminal-a1a1a1a1.csv" });
    // Liberado só depois que o navegador começou a baixar; o link não fica sobrando na página.
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(document.querySelectorAll("a[download]")).toHaveLength(0);
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:csv"), { timeout: 3000 });
  });

  it("390 px: filtros em uma coluna, botões de 44 px e tabelas com rolagem própria", async () => {
    setViewport(390);
    const { container } = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} currentShiftId={SHIFT} />);
    await screen.findByRole("group", { name: "Vendas válidas" });
    expect(screen.getByTestId("pdv-relatorio-filtros").className).toMatch(/\bgrid-cols-1\b/u);
    expect(screen.getByRole("button", { name: "Exportar CSV" }).className).toMatch(/\bh-11\b/u);
    for (const table of screen.getAllByRole("table")) expect(table.parentElement!.className).toMatch(/\boverflow-x-auto\b/u);
    await expectNoAxeViolations(container);
  });
});

describe("PosSalesReportPanel — vendas uma a uma (FIX-L1, R-F6-33: a coluna Itens da tela antiga)", () => {
  const listCalls = () => mockedApi.get.mock.calls.filter(([path]) => path === "/api/reports/library/vendas_do_caixa");

  it("mostra Data, Itens, Total e Vendedor de cada venda, como o servidor contou", async () => {
    const { container } = renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    const table = await screen.findByRole("table", { name: "Vendas, uma a uma" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Data", "Itens", "Total", "Vendedor"]);
    expect(within(table).getByRole("row", { name: /18\/12\/2026/u })).toHaveTextContent(/18\/12\/20263R\$\s*60,55Ana SINTETICO/u);
    expect(within(table).getByRole("row", { name: /10\/12\/2026/u })).toHaveTextContent(/10\/12\/20261R\$\s*13,10—/u);
    expect(listCalls()[0]![1]).toMatchObject({ query: { preset: "personalizado", from: "2026-12-01", to: "2026-12-19", page: "1", pageSize: "8" } });
    await expectNoAxeViolations(container);
  });

  it("os filtros da tela valem também para a lista, e com mais vendas ela diz quantas faltam", async () => {
    salesList = () => listResult([{ data: "2026-12-18", itens: 3, totalCents: 6055, vendedor: "Ana SINTETICO" }], 1234);
    const user = userEvent.setup();
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} currentShiftId={SHIFT} />);
    expect(await screen.findByText(/Mostrando 1 de 1\.234 vendas/u)).toBeInTheDocument();
    await user.selectOptions(await screen.findByRole("combobox", { name: "Terminal" }), TERMINAL_2);
    await user.selectOptions(screen.getByRole("combobox", { name: "Vendedor" }), "u-beto");
    await user.click(screen.getByRole("checkbox", { name: "Só o turno aberto agora" }));
    await waitFor(() => expect(listCalls().at(-1)![1]).toMatchObject({ query: { terminalId: TERMINAL_2, vendedorId: "u-beto", turnoId: SHIFT } }));
  });

  it("FIX-J2: quem não vê os relatórios não pede a lista e lê o motivo; o resto do relatório continua", async () => {
    accessState.options = { deny: ["reports"] };
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByRole("group", { name: "Vendas válidas" })).toBeInTheDocument();
    expect(screen.getByText(/Restrito ao seu perfil: você não vê os relatórios/u)).toBeInTheDocument();
    expect(listCalls()).toEqual([]);
  });

  it("falha só na lista: o resto do relatório continua na tela e a lista oferece tentar de novo", async () => {
    salesList = () => { throw apiError(500, "INTERNAL_ERROR", "falhou"); };
    renderPos(<PosSalesReportPanel initialPeriod={PERIOD} />);
    expect(await screen.findByRole("group", { name: "Vendas válidas" })).toBeInTheDocument();
    expect(await screen.findByText("Não foi possível carregar as vendas uma a uma.")).toBeInTheDocument();
    salesList = () => listResult([{ data: "2026-12-18", itens: 3, totalCents: 6055, vendedor: "Ana SINTETICO" }]);
    await userEvent.setup().click(screen.getByRole("button", { name: "Carregar as vendas de novo" }));
    expect(await screen.findByRole("table", { name: "Vendas, uma a uma" })).toBeInTheDocument();
  });
});
