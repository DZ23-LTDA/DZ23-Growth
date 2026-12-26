import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import {
  ACCOUNT_A,
  ACCOUNTS,
  INSTALLMENT_ID,
  existingSuggestion,
  makeLine,
  makeTrail,
  newPaymentSuggestion,
  page,
} from "./reconciliation.fixtures";
import { ReconciliationList } from "./ReconciliationList";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const matchMediaOriginal = window.matchMedia;
const state = vi.hoisted(() => ({ lines: [] as unknown[], titles: [] as unknown[], undoFails: false }));

const MARIA_TITLE = {
  installmentId: INSTALLMENT_ID, documentId: "dddddddd-0000-4000-8000-0000000000aa", direction: "receber", number: 2, installmentsCount: 3,
  partyName: "Maria Silva", description: "Mensalidade dezembro", dueDate: "2026-12-03", amountCents: 35_000, openCents: 35_000, status: "aberta", overdue: true,
};

function posts(path: string) {
  return mockedApi.post.mock.calls.filter(([url]) => url === path).map(([, body]) => body as Record<string, unknown>);
}

function renderList(props: Partial<Parameters<typeof ReconciliationList>[0]> = {}) {
  return renderWithProviders(<ReconciliationList bankAccountId={ACCOUNT_A} status="pendente" accounts={ACCOUNTS} {...props} />, { url: "/dashboard/conciliacao" });
}

describe("ReconciliationList (F3-I3)", () => {
  beforeEach(() => {
    setViewport(1280);
    // Lançamentos e categorias pedem o financeiro no servidor (403 sem ele); quem só tem a conciliação está em features/access/pedidos-sem-permissao.test.tsx.
  accessState.options = { allow: ["reconciliation", "finance_receivables", "finance_payables", "finance_setup"] };
    state.lines = [];
    state.titles = [MARIA_TITLE];
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    toast.success.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/finance/reconciliation") return ok(page(state.lines as never));
        if (path === "/api/finance/titles") return ok({ items: state.titles, total: state.titles.length, sums: {} });
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path === "/api/finance/reconciliation/confirm") return ok({ reconciliation: { id: "r1" }, replayed: false });
        if (path === "/api/finance/reconciliation/create-title") return ok({ reconciliation: { id: "r2" }, replayed: false });
        if (path === "/api/finance/reconciliation/ignore") return ok({ reconciliation: { id: "r3" }, replayed: false });
        if (path === "/api/finance/reconciliation/batch") return ok({ results: [], okCount: 0, failedCount: 0 });
        if (path.endsWith("/undo")) {
          if (state.undoFails) throw apiError(409, "RECONCILIATION_ALREADY_UNDONE", "Esta conciliação já foi desfeita. Atualize a tela.");
          return ok({ reconciliation: { id: "r4" } });
        }
        throw new Error(`POST inesperado ${path}`);
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
    state.undoFails = false;
  });

  it("baixa que já existe: diz de onde veio o dinheiro e o que fazer", async () => {
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    renderList();
    expect(await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar")).toBeInTheDocument();
    expect(screen.getByText("Mensalidade dezembro")).toBeInTheDocument();
    expect(screen.getByText("Quase certo")).toBeInTheDocument();
  });

  it("tarifa do provedor chega já ligada e aparece como registrada automaticamente", async () => {
    state.lines = [makeLine({
      id: "aaaaaaaa-0000-4000-8000-000000000002", description: "TAXA ASAAS", amountCents: -499,
      suggestions: [existingSuggestion({ reasons: ["Dinheiro já baixado em 05/12/2026 (cobrança paga): Tarifa do provedor de cobrança.", "Mesmo valor e mesma conta: ligue a linha a essa baixa (nada é baixado de novo)."] })],
    })];
    renderList();
    expect(await screen.findByText("Tarifa do provedor (registrada automaticamente)")).toBeInTheDocument();
    expect(screen.getByText(/falta só ligar à linha do extrato/u)).toBeInTheDocument();
    expect(screen.queryByText(/Já foi pago por cobrança/u)).not.toBeInTheDocument();
  });

  it("baixa nova explica a conta: parcela, multa R$ 8,00, juros R$ 0,27 e o total do extrato", async () => {
    state.lines = [makeLine({ amountCents: 35_827, suggestions: [newPaymentSuggestion()] })];
    renderList();
    expect(await screen.findByText("Dar baixa em “Mensalidade dezembro”")).toBeInTheDocument();
    const conta = await screen.findByRole("list", { name: "Conta da baixa" });
    expect(within(conta).getByText(/Maria Silva — Mensalidade dezembro \(parcela 2 de 3, vence em 03\/12\)/u)).toBeInTheDocument();
    expect(within(conta).getByText("R$ 8,00")).toBeInTheDocument();
    expect(within(conta).getByText("R$ 0,27")).toBeInTheDocument();
    expect(within(conta).getByText("R$ 358,27")).toBeInTheDocument();
    expect(screen.getByText(/já considera multa e juros pagos antes/u)).toBeInTheDocument();
    expect(screen.getByText("Provável")).toBeInTheDocument();
  });

  it("Confirmar manda a baixa existente com a chave de idempotência e avisa", async () => {
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/confirm")).toHaveLength(1));
    const [body] = posts("/api/finance/reconciliation/confirm");
    expect(body).toMatchObject({ transactionId: "aaaaaaaa-0000-4000-8000-000000000001", kind: "baixa_existente", settlementIds: ["bbbbbbbb-0000-4000-8000-000000000001"] });
    expect(body!.idempotencyKey).toMatch(/^concil_[0-9a-f-]{36}$/u);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Linha conciliada."));
  });

  it("clique duplo em Confirmar manda uma requisição só", async () => {
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    let release: (value: unknown) => void = () => {};
    mockedApi.post.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const user = userEvent.setup();
    renderList();
    const button = await screen.findByRole("button", { name: "Confirmar" });
    await user.dblClick(button);
    await waitFor(() => expect(posts("/api/finance/reconciliation/confirm")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Conciliando…" })).toBeDisabled();
    release(ok({ reconciliation: { id: "r1" }, replayed: false }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(posts("/api/finance/reconciliation/confirm")).toHaveLength(1);
  });

  it("erro do servidor aparece na própria linha, em português", async () => {
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    mockedApi.post.mockImplementation(async () => { throw apiError(409, "RECONCILIATION_SETTLEMENT_UNAVAILABLE", "Esta baixa não pode ser ligada: já está ligada a outro lançamento do extrato. Atualize a tela."); });
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: "Confirmar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("já está ligada a outro lançamento do extrato");
  });

  it("lote com 1 erro mostra 2 conciliadas e 1 com a mensagem", async () => {
    const one = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000011", description: "PIX UM", suggestions: [existingSuggestion()] });
    const two = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000012", description: "PIX DOIS", suggestions: [existingSuggestion()] });
    const three = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000013", description: "PIX TRES", suggestions: [existingSuggestion()] });
    state.lines = [one, two, three];
    mockedApi.post.mockImplementation(async (path) => {
      if (path === "/api/finance/reconciliation/batch") {
        return ok({
          okCount: 2, failedCount: 1,
          results: [
            { transactionId: one.id, ok: true },
            { transactionId: two.id, ok: false, code: "RECONCILIATION_SETTLEMENT_UNAVAILABLE" },
            { transactionId: three.id, ok: true },
          ],
        });
      }
      throw new Error(`POST inesperado ${path}`);
    });
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: /Selecionar as “Quase certo” \(3\)/u }));
    await user.click(screen.getByRole("button", { name: "Confirmar selecionadas (3)" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/batch")).toHaveLength(1));
    expect(posts("/api/finance/reconciliation/batch")[0]).toEqual({
      items: [
        { transactionId: one.id, suggestionIndex: 0 },
        { transactionId: two.id, suggestionIndex: 0 },
        { transactionId: three.id, suggestionIndex: 0 },
      ],
    });
    const resultado = await screen.findByText(/2 conciliadas · 1 com problema/u);
    const painel = resultado.closest("[role=status]") as HTMLElement;
    expect(within(painel).getByText(/PIX DOIS:/u)).toBeInTheDocument();
    expect(within(painel).getByText(/já está ligada a outro lançamento|foi estornada ou já está ligada/u)).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 3: trocar de página limpa a seleção (o botão nunca promete linhas de outra página)", async () => {
    const one = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000011", description: "PIX UM", suggestions: [existingSuggestion()] });
    const two = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000012", description: "PIX DOIS", suggestions: [existingSuggestion()] });
    mockedApi.get.mockImplementation(async (path: string, options?: unknown) => {
      if (path !== "/api/finance/reconciliation") throw new Error(`GET inesperado ${path}`);
      const pageNumber = (options as { query?: { page?: number } }).query?.page ?? 1;
      return ok({ items: [pageNumber === 1 ? one : two], total: 120, page: pageNumber, pageSize: 50 });
    });
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: /Selecionar as “Quase certo” \(1\)/u }));
    expect(screen.getByRole("button", { name: "Confirmar selecionadas (1)" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Próxima" }));
    expect(await screen.findByText("PIX DOIS")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirmar selecionadas (0)" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Anterior" }));
    expect(await screen.findByText("PIX UM")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirmar selecionadas (0)" })).toBeDisabled();
  });

  it("FIX-TELAS1 item 13/permissão: lote com 403 numa linha mostra a mensagem de permissão por linha", async () => {
    const one = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000011", description: "PIX UM", suggestions: [existingSuggestion()] });
    state.lines = [one];
    mockedApi.post.mockImplementation(async (path: string) => {
      if (path === "/api/finance/reconciliation/batch") {
        return ok({ okCount: 0, failedCount: 1, results: [{ transactionId: one.id, ok: false, code: "ACCESS_FORBIDDEN" }] });
      }
      throw new Error(`POST inesperado ${path}`);
    });
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: /Selecionar as “Quase certo” \(1\)/u }));
    await user.click(screen.getByRole("button", { name: "Confirmar selecionadas (1)" }));
    const resultado = await screen.findByText(/0 conciliadas · 1 com problema/u);
    const painel = resultado.closest("[role=status]") as HTMLElement;
    expect(within(painel).getByText(/PIX UM:/u)).toBeInTheDocument();
    expect(within(painel).getByText(/seu perfil não tem permissão/u)).toBeInTheDocument();
  });

  it("FIX-TELAS2 item 3: ACCESS_ACTION_DENIED na linha do lote diz que falta permissão para ignorar lançamentos", async () => {
    const one = makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000012", description: "PIX DUPLICADO", suggestions: [existingSuggestion()] });
    state.lines = [one];
    mockedApi.post.mockImplementation(async (path: string) => {
      if (path === "/api/finance/reconciliation/batch") {
        return ok({ okCount: 0, failedCount: 1, results: [{ transactionId: one.id, ok: false, code: "ACCESS_ACTION_DENIED" }] });
      }
      throw new Error(`POST inesperado ${path}`);
    });
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: /Selecionar as “Quase certo” \(1\)/u }));
    await user.click(screen.getByRole("button", { name: "Confirmar selecionadas (1)" }));
    const resultado = await screen.findByText(/0 conciliadas · 1 com problema/u);
    const painel = resultado.closest("[role=status]") as HTMLElement;
    expect(within(painel).getByText("PIX DUPLICADO:")).toBeInTheDocument();
    expect(within(painel).getByText(/Você não tem permissão para ignorar lançamentos/u)).toBeInTheDocument();
  });

  it("FIX-TELAS2 item 3: a trilha mostra o NOME de quem conciliou e de quem desfez; automática sem nome é 'o DZ23, sozinho'", async () => {
    state.lines = [
      makeLine({
        id: "aaaaaaaa-0000-4000-8000-000000000021",
        description: "PIX MANUAL",
        status: "conciliada",
        trail: [
          makeTrail({ id: "dddddddd-0000-4000-8000-000000000021", by: "11111111-aaaa-4bbb-8ccc-000000000001", byName: "Maria Souza" }),
          makeTrail({ id: "dddddddd-0000-4000-8000-000000000022", by: "11111111-aaaa-4bbb-8ccc-000000000002", byName: "Maria Souza", undone: { reason: "Linha errada", at: "2026-12-07T12:00:00.000Z", by: "22222222-aaaa-4bbb-8ccc-000000000002", byName: "João Lima" } }),
        ],
      }),
    ];
    renderList({ status: "conciliada" });
    expect(await screen.findByText(/Feita por Maria Souza em/u)).toBeInTheDocument();
    expect(screen.queryByText(/usuário 11111111/u)).not.toBeInTheDocument();
    expect(screen.getByText(/desfeita por João Lima em/u)).toBeInTheDocument();
  });

  it("sem 'Conciliação: criar' a lista só mostra: nada de Confirmar, lote ou outras ações", async () => {
    accessState.options = { allow: ["reconciliation"], denyActions: [["reconciliation", "create"], ["reconciliation", "edit"], ["reconciliation", "approve"]] };
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    renderList();
    expect(await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirmar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Confirmar selecionadas/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ignorar" })).not.toBeInTheDocument();
    expect(screen.getByText(/o seu perfil não concilia/u)).toBeInTheDocument();
  });

  it("linha sem sugestão manda criar, escolher outro, transferir ou ignorar", async () => {
    state.lines = [makeLine({ amountCents: -1_500, description: "TARIFA PACOTE" })];
    renderList();
    expect(await screen.findByText(/Não achamos um lançamento com este valor/u)).toBeInTheDocument();
    for (const name of ["Escolher outro lançamento", "Criar lançamento", "É transferência", "Ignorar"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "Confirmar" })).not.toBeInTheDocument();
  });

  it("Ignorar pede o motivo e só então envia", async () => {
    state.lines = [makeLine({ amountCents: -1_500, description: "TARIFA PACOTE" })];
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: "Ignorar" }));
    const dialogo = await screen.findByRole("dialog", { name: "Ignorar esta linha" });
    await user.click(within(dialogo).getByRole("button", { name: "Ignorar linha" }));
    expect(posts("/api/finance/reconciliation/ignore")).toHaveLength(0);
    expect(within(dialogo).getByRole("alert")).toHaveTextContent("Diga o motivo");
    await user.type(within(dialogo).getByLabelText("Motivo de ignorar"), "Lançamento pessoal do sócio");
    await user.click(within(dialogo).getByRole("button", { name: "Ignorar linha" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/ignore")).toEqual([{ transactionId: "aaaaaaaa-0000-4000-8000-000000000001", reason: "Lançamento pessoal do sócio" }]));
  });

  it("aba Conciliadas: quem fez, quando, se foi automático, e Desfazer só com motivo", async () => {
    state.lines = [makeLine({ status: "conciliada", trail: [makeTrail({ auto: true, by: "sistema:conciliacao-automatica", kind: "titulo_novo" })] })];
    const user = userEvent.setup();
    renderList({ status: "conciliada" });
    expect(await screen.findByText("Lançamento criado a partir da linha")).toBeInTheDocument();
    expect(screen.getByText(/Conciliada automaticamente, por regra em 06\/12\/2026 12:30/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Desfazer" }));
    const dialogo = await screen.findByRole("dialog", { name: "Desfazer conciliação" });
    expect(within(dialogo).getByText(/a baixa será estornada e o título criado por esta conciliação será cancelado/iu)).toBeInTheDocument();
    await user.click(within(dialogo).getByRole("button", { name: "Desfazer conciliação" }));
    expect(posts("/api/finance/reconciliations/dddddddd-0000-4000-8000-000000000001/undo")).toHaveLength(0);
    await user.type(within(dialogo).getByLabelText("Motivo de desfazer"), "abc");
    await user.click(within(dialogo).getByRole("button", { name: "Desfazer conciliação" }));
    expect(posts("/api/finance/reconciliations/dddddddd-0000-4000-8000-000000000001/undo")).toHaveLength(0);
    await user.type(within(dialogo).getByLabelText("Motivo de desfazer"), "defg");
    await user.click(within(dialogo).getByRole("button", { name: "Desfazer conciliação" }));
    await waitFor(() => expect(posts("/api/finance/reconciliations/dddddddd-0000-4000-8000-000000000001/undo")).toEqual([{ reason: "abcdefg" }]));
  });

  it("perfil sem 'Conciliação: aprovar' não vê Desfazer", async () => {
    accessState.options = { allow: ["reconciliation"], denyActions: [["reconciliation", "approve"]] };
    state.lines = [makeLine({ status: "conciliada", trail: [makeTrail()] })];
    renderList({ status: "conciliada" });
    expect(await screen.findByText("Baixa feita nas parcelas")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Desfazer" })).not.toBeInTheDocument();
  });

  it("desfazer que o servidor recusa mostra a mensagem dele", async () => {
    state.lines = [makeLine({ status: "conciliada", trail: [makeTrail()] })];
    state.undoFails = true;
    const user = userEvent.setup();
    renderList({ status: "conciliada" });
    await user.click(await screen.findByRole("button", { name: "Desfazer" }));
    const dialogo = await screen.findByRole("dialog", { name: "Desfazer conciliação" });
    await user.type(within(dialogo).getByLabelText("Motivo de desfazer"), "Conciliei a linha errada");
    await user.click(within(dialogo).getByRole("button", { name: "Desfazer conciliação" }));
    expect(await within(dialogo).findByText("Esta conciliação já foi desfeita. Atualize a tela.")).toBeInTheDocument();
  });

  it("vazio: diz o que fazer e oferece Importar extrato", async () => {
    renderList({ onImport: () => {} });
    expect(await screen.findByText("Nada para conciliar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importar extrato" })).toBeInTheDocument();
  });

  it("erro do servidor na lista: mensagem e Tentar de novo", async () => {
    mockedApi.get.mockImplementation(async () => { throw apiError(500, "INTERNAL", "Erro interno"); });
    renderList();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("em 390 px a linha vira uma pilha (linha → sugestão), sem tabela", async () => {
    setViewport(390);
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    renderList();
    const item = (await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar")).closest("li") as HTMLElement;
    expect(item).toHaveAttribute("data-layout", "pilha");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("em tela larga a linha e a sugestão ficam lado a lado", async () => {
    state.lines = [makeLine({ suggestions: [existingSuggestion()] })];
    renderList();
    const item = (await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar")).closest("li") as HTMLElement;
    expect(item).toHaveAttribute("data-layout", "lado-a-lado");
  });

  it("sem violação de acessibilidade (axe), larga e estreita", async () => {
    state.lines = [makeLine({ suggestions: [newPaymentSuggestion()] }), makeLine({ id: "aaaaaaaa-0000-4000-8000-000000000002", description: "TARIFA", amountCents: -500 })];
    const view = renderList();
    await screen.findByText("Dar baixa em “Mensalidade dezembro”");
    await expectNoAxeViolations(view.container);
    setViewport(390);
    view.unmount();
    const narrow = renderList();
    await screen.findByText("Dar baixa em “Mensalidade dezembro”");
    await expectNoAxeViolations(narrow.container);
  });
});
