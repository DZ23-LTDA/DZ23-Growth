import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import { esperarReactOcioso } from "@/test/reactOcioso";
import type { FakeAccessOptions } from "@/test/access";

import { TitlesList } from "./TitlesList";
import { CAT_VENDAS, PARC_2, apiError, financeRoutes, makeItem, newFake, renderFinance, type FakeFinance } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeFinance;

const ATRASADA = makeItem({ installmentId: PARC_2, documentId: "eeeeeeee-0000-4000-8000-000000000002", description: "Mensalidade de novembro", dueDate: "2026-11-10", status: "aberta", overdue: true, partyName: "Mercado Bom", openCents: 25000, amountCents: 25000 });
const VENDA = makeItem({ installmentId: "ffffffff-0000-4000-8000-000000000009", description: "Venda nº 123 · parcela 1/3", origin: "venda", originLabel: "Venda", documentNumber: "123", amountCents: 3334, openCents: 3334, partyName: "Cliente da venda" });

function titleCalls() {
  return server.calls.filter((call) => call.path === "/api/finance/titles");
}

function renderList(props: Partial<Parameters<typeof TitlesList>[0]> = {}, access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  const handlers = { onOpen: vi.fn(), onNew: vi.fn(), onSettle: vi.fn(), onRenegotiate: vi.fn(), onCharge: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn() };
  const view = renderFinance(<TitlesList direction="receber" {...handlers} {...props} />);
  return { ...view, ...handlers };
}

describe("TitlesList — lista com filtros, totais e seleção (F3-I1)", () => {
  beforeEach(() => {
    server = newFake({ titles: [makeItem(), ATRASADA, VENDA] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra os totais do filtro (total, pago, em aberto e vencido) vindos do servidor", async () => {
    renderList();
    expect(await screen.findByText("Mensalidade de novembro")).toBeInTheDocument();
    const totals = screen.getByRole("group", { name: "Totais do filtro" });
    expect(within(totals).getByText("Total")).toBeInTheDocument();
    expect(within(totals).getByText("Pago")).toBeInTheDocument();
    expect(within(totals).getByText("Em aberto")).toBeInTheDocument();
    expect(within(totals).getByText("Vencido")).toBeInTheDocument();
    expect(within(totals).getAllByText("R$ 683,34").length).toBeGreaterThan(0);
    expect(within(totals).getByText("R$ 250,00")).toBeInTheDocument();
    expect(titleCalls()[0]!.query).toMatchObject({ direction: "receber", page: 1 });
    expect(screen.getByText("Esta lista mostra a situação de hoje, também das contas de meses já fechados.")).toBeInTheDocument();
  });

  it("'Vencida' vem do servidor (a tela não calcula o atraso)", async () => {
    renderList();
    await screen.findByText("Mensalidade de novembro");
    const rows = screen.getByTestId("finance-desktop-table");
    expect(within(rows).getAllByText("Vencida")).toHaveLength(1);
    expect(within(rows).getAllByText("Aberta").length).toBeGreaterThan(0);
  });

  it("título da venda mostra o selo da origem e não oferece 'Excluir'; o manual oferece", async () => {
    const user = userEvent.setup();
    const { onDelete } = renderList();
    await screen.findByText("Mensalidade de novembro");
    const table = screen.getByTestId("finance-desktop-table");
    expect(within(table).getByText("Venda nº 123")).toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: "Excluir Venda nº 123 · parcela 1/3" })).toBeNull();
    await user.click(within(table).getByRole("button", { name: "Excluir Aluguel do espaço" }));
    expect(onDelete).toHaveBeenCalledWith([expect.objectContaining({ description: "Aluguel do espaço" })]);
  });

  it("FIX-TELAS2 item 2: com originRef do servidor, o selo da venda vira link para /dashboard/vendas?documento=<originRef>", async () => {
    server.titles = [{ ...VENDA, originRef: "venda-123" }, ATRASADA];
    renderList();
    await screen.findByText("Mensalidade de novembro");
    const table = screen.getByTestId("finance-desktop-table");
    expect(within(table).getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
  });

  it("FIX-TELAS2 item 2: sem originRef o selo continua texto (sem link quebrado)", async () => {
    renderList();
    await screen.findByText("Mensalidade de novembro");
    const table = screen.getByTestId("finance-desktop-table");
    expect(within(table).getByText("Venda nº 123")).toBeInTheDocument();
    expect(within(table).queryByRole("link", { name: "Venda nº 123" })).toBeNull();
  });

  it("estado vazio mostra a próxima ação", async () => {
    server.titles = [];
    const { onNew } = renderList();
    expect(await screen.findByText("Nenhuma conta a receber")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Nova conta a receber" }));
    expect(onNew).toHaveBeenCalled();
  });

  it("estado vazio sem permissão de criar não oferece o botão", async () => {
    server.titles = [];
    renderList({}, { denyActions: [["finance_receivables", "create"]] });
    expect(await screen.findByText("Nenhuma conta a receber")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Nova conta a receber" })).toBeNull();
  });

  it("erro do servidor: mensagem e 'Tentar de novo' que pede de novo", async () => {
    const user = userEvent.setup();
    let fail = true;
    server.overrides.set("GET /api/finance/titles", () => {
      if (fail) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [], total: 0, page: 1, pageSize: 50, totals: { amountCents: 0, paidCents: 0, openCents: 0, overdueCents: 0 }, partial: false } };
    });
    renderList();
    expect(await screen.findByText("Não foi possível carregar as contas")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Nenhuma conta a receber")).toBeInTheDocument();
  });

  it("403 do servidor vira 'sem permissão', sem mostrar dado", async () => {
    server.overrides.set("GET /api/finance/titles", () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    renderList();
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
  });

  it("filtro de situação, vencimento e busca viram parâmetros do pedido", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByText("Mensalidade de novembro");
    await user.selectOptions(screen.getByLabelText("Situação"), "vencida");
    await waitFor(() => expect(titleCalls().at(-1)!.query).toMatchObject({ status: "vencida" }));
    await user.click(screen.getByRole("button", { name: "Mais filtros" }));
    await user.selectOptions(screen.getByLabelText("Categoria"), CAT_VENDAS);
    await user.selectOptions(screen.getByLabelText("Origem"), "venda");
    await user.click(screen.getByLabelText("Buscar"));
    await user.paste("padaria");
    await waitFor(() => expect(titleCalls().at(-1)!.query).toMatchObject({ status: "vencida", categoryId: CAT_VENDAS, origin: "venda", q: "padaria" }), { timeout: 2000 });
  });

  it("seleção múltipla libera 'Marcar como pago' e 'Cobrar' (receber), respeitando as permissões", async () => {
    const user = userEvent.setup();
    const { onSettle, onCharge, onRenegotiate } = renderList();
    await screen.findByText("Mensalidade de novembro");
    expect(screen.queryByRole("button", { name: "Marcar como pago" })).toBeNull();
    const table = screen.getByTestId("finance-desktop-table");
    await user.click(within(table).getByRole("checkbox", { name: "Selecionar Mensalidade de novembro" }));
    await user.click(within(table).getByRole("checkbox", { name: "Selecionar Aluguel do espaço" }));
    expect(screen.getByText("2 selecionadas")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    expect(onSettle).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ installmentId: PARC_2 })]));
    await user.click(screen.getByRole("button", { name: "Cobrar" }));
    expect(onCharge).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    expect(onRenegotiate).toHaveBeenCalled();
  });

  it("sem 'aprovar' não há 'Renegociar'; sem 'charges.create' não há 'Cobrar'", async () => {
    const user = userEvent.setup();
    renderList({}, { denyActions: [["finance_receivables", "approve"], ["charges", "create"]] });
    await screen.findByText("Mensalidade de novembro");
    await user.click(within(screen.getByTestId("finance-desktop-table")).getByRole("checkbox", { name: "Selecionar Mensalidade de novembro" }));
    expect(screen.getByRole("button", { name: "Marcar como pago" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Renegociar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cobrar" })).toBeNull();
  });

  it("conta a pagar nunca oferece 'Cobrar'", async () => {
    const user = userEvent.setup();
    server.titles = [makeItem({ direction: "pagar" })];
    renderList({ direction: "pagar" });
    await screen.findByText("Aluguel do espaço");
    await user.click(within(screen.getByTestId("finance-desktop-table")).getByRole("checkbox", { name: "Selecionar Aluguel do espaço" }));
    expect(screen.getByRole("button", { name: "Marcar como pago" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cobrar" })).toBeNull();
  });

  it("F3-I6: conta a pagar escolhida oferece 'Pôr em lote' só para quem cria lote; a receber nunca", async () => {
    const user = userEvent.setup();
    server.titles = [makeItem({ direction: "pagar" })];
    const first = renderList({ direction: "pagar" });
    await screen.findByText("Aluguel do espaço");
    await user.click(within(screen.getByTestId("finance-desktop-table")).getByRole("checkbox", { name: "Selecionar Aluguel do espaço" }));
    expect(screen.getByRole("button", { name: "Pôr em lote" })).toBeInTheDocument();
    first.unmount();

    renderList({ direction: "pagar" }, { denyActions: [["payment_batches", "create"]] });
    await screen.findByText("Aluguel do espaço");
    await user.click(within(screen.getByTestId("finance-desktop-table")).getByRole("checkbox", { name: "Selecionar Aluguel do espaço" }));
    expect(screen.queryByRole("button", { name: "Pôr em lote" })).toBeNull();
  });

  it("F3-I6: a receber não oferece 'Pôr em lote'", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByText("Mensalidade de novembro");
    await user.click(within(screen.getByTestId("finance-desktop-table")).getByRole("checkbox", { name: "Selecionar Mensalidade de novembro" }));
    expect(screen.queryByRole("button", { name: "Pôr em lote" })).toBeNull();
  });

  it("390 px: a lista vira cartões (sem tabela larga) com tudo legível e as ações", async () => {
    setViewport(390);
    const user = userEvent.setup();
    const { onOpen, onSettle } = renderList();
    await screen.findByText("Mensalidade de novembro");
    expect(screen.queryByTestId("finance-desktop-table")).toBeNull();
    const mobile = screen.getByTestId("finance-mobile-list");
    const card = within(mobile).getByText("Mensalidade de novembro").closest("article") as HTMLElement;
    expect(card).toHaveTextContent("Mercado Bom");
    expect(card).toHaveTextContent("10/11/2026");
    expect(card).toHaveTextContent("R$ 250,00");
    expect(card).toHaveTextContent("Vencida");
    await user.click(within(card).getByRole("button", { name: "Marcar como pago" }));
    expect(onSettle).toHaveBeenCalledWith([expect.objectContaining({ installmentId: PARC_2 })]);
    await user.click(within(card).getByRole("button", { name: "Abrir Mensalidade de novembro" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ installmentId: PARC_2 }));
  });

  it("390 px: acessibilidade (axe) dos cartões", async () => {
    setViewport(390);
    renderList();
    await screen.findByText("Mensalidade de novembro");
    // A busca espera 300 ms para valer: esse tempo passa antes do axe, dentro do act.
    await esperarReactOcioso(document.body, { silencioMs: 350 });
    await expectNoAxeViolations(document.body);
  });

  it("parada, a lista não agenda atualização da busca: nada muda depois que ela aparece", async () => {
    const schedule = vi.spyOn(window, "setTimeout");
    renderList();
    await screen.findByText("Mensalidade de novembro");
    expect(schedule.mock.calls.filter(([, delay]) => delay === 300)).toEqual([]);
    schedule.mockRestore();
  });

  it("acessibilidade (axe) da lista", async () => {
    renderList();
    await screen.findByText("Mensalidade de novembro");
    await esperarReactOcioso(document.body, { silencioMs: 350 });
    await expectNoAxeViolations(document.body);
  });
});
