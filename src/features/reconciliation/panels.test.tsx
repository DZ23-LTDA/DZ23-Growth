import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import { ChooseOtherPanel } from "./ChooseOtherPanel";
import { explainDifference, planManualPick } from "./explain";
import { CreateTitleFromLine } from "./CreateTitleFromLine";
import { ACCOUNT_A, ACCOUNT_B, ACCOUNTS, INSTALLMENT_ID, existingSuggestion, makeLine, makeSummary, newPaymentSuggestion } from "./reconciliation.fixtures";
import { ReconciliationSummary } from "./ReconciliationSummary";
import { RulesPanel } from "./RulesPanel";
import { TransferPanel } from "./TransferPanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const CATEGORIES = [
  { id: "c1000000-0000-4000-8000-000000000001", name: "Tarifas bancárias", kind: "despesa", active: true },
  { id: "c1000000-0000-4000-8000-000000000002", name: "Aluguel", kind: "despesa", active: true },
  { id: "c1000000-0000-4000-8000-000000000003", name: "Vendas de serviço", kind: "receita", active: true },
  { id: "c1000000-0000-4000-8000-000000000004", name: "Categoria antiga", kind: "despesa", active: false },
];
const OPEN_TITLE = {
  installmentId: INSTALLMENT_ID, documentId: "dddddddd-0000-4000-8000-0000000000aa", direction: "receber", number: 2, installmentsCount: 3,
  partyName: "Maria Silva", description: "Mensalidade dezembro", dueDate: "2026-12-03", amountCents: 35_000, openCents: 35_000, status: "aberta", overdue: true,
};
const posts = (path: string) => mockedApi.post.mock.calls.filter(([url]) => url === path).map(([, body]) => body as Record<string, unknown>);

beforeEach(() => {
  setViewport(1280);
  // Lançamentos e categorias pedem o financeiro no servidor (403 sem ele); quem só tem a conciliação está em features/access/pedidos-sem-permissao.test.tsx.
  accessState.options = { allow: ["reconciliation", "finance_receivables", "finance_payables", "finance_setup"] };
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  toast.success.mockReset();
});

describe("CreateTitleFromLine (F3-I3)", () => {
  const line = makeLine({ amountCents: -1_500, description: "TARIFA PACOTE SERVICOS" });

  function setup(props: Partial<Parameters<typeof CreateTitleFromLine>[0]> = {}) {
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/finance/categories") return ok({ items: CATEGORIES });
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path === "/api/finance/reconciliation/create-title") return ok({ reconciliation: { id: "r1" }, replayed: false });
        throw new Error(`POST inesperado ${path}`);
      },
    });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const view = renderWithProviders(<CreateTitleFromLine line={line} open onOpenChange={onOpenChange} {...props} />);
    return { user, onOpenChange, view };
  }

  it("saída oferece só categorias de despesa ativas e cria o lançamento com 'Lembrar para as próximas'", async () => {
    const { user, onOpenChange } = setup();
    expect(await screen.findByRole("heading", { name: "Criar lançamento a pagar" })).toBeInTheDocument();
    const categoria = await screen.findByLabelText("Categoria");
    await waitFor(() => expect(within(categoria).getAllByRole("option").length).toBeGreaterThan(1));
    expect(within(categoria).getAllByRole("option").map((option) => option.textContent)).toEqual(["Escolha a categoria", "Tarifas bancárias", "Aluguel"]);
    await user.selectOptions(categoria, "Tarifas bancárias");
    await user.click(screen.getByLabelText("Lembrar para as próximas"));
    await user.click(screen.getByRole("button", { name: "Criar lançamento e conciliar" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/create-title")).toHaveLength(1));
    const [body] = posts("/api/finance/reconciliation/create-title");
    expect(body).toMatchObject({
      transactionId: line.id, categoryId: "c1000000-0000-4000-8000-000000000001", description: "TARIFA PACOTE SERVICOS", learnRule: true,
    });
    expect(body!.idempotencyKey).toMatch(/^concil-titulo_[0-9a-f-]{36}$/u);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toast.success).toHaveBeenCalledWith("Lançamento criado e conciliado.");
  });

  it("sem categoria não envia e diz o que falta", async () => {
    const { user } = setup();
    await screen.findByLabelText("Categoria");
    await user.click(screen.getByRole("button", { name: "Criar lançamento e conciliar" }));
    expect(await screen.findByText("Escolha a categoria.")).toBeInTheDocument();
    expect(posts("/api/finance/reconciliation/create-title")).toHaveLength(0);
  });

  it("a regra aprendida já vem com a categoria escolhida", async () => {
    setup({ preset: { categoryId: "c1000000-0000-4000-8000-000000000002", description: "Aluguel dezembro", ruleId: "99999999-0000-4000-8000-0000000000ab" } });
    const categoria = await screen.findByLabelText("Categoria");
    await waitFor(() => expect((categoria as HTMLSelectElement).value).toBe("c1000000-0000-4000-8000-000000000002"));
    expect(screen.getByLabelText("Descrição")).toHaveValue("Aluguel dezembro");
  });

  it("erro do servidor aparece no painel", async () => {
    const { user } = setup();
    mockedApi.post.mockImplementation(async () => { throw apiError(409, "RECONCILIATION_ALREADY_RECONCILED", "Este lançamento do extrato já foi conciliado ou ignorado."); });
    await user.selectOptions(await screen.findByLabelText("Categoria"), "Aluguel");
    await user.click(screen.getByRole("button", { name: "Criar lançamento e conciliar" }));
    expect(await screen.findByText("Este lançamento do extrato já foi conciliado ou ignorado.")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByLabelText("Categoria");
    await expectNoAxeViolations(document.body);
  });
});

describe("Escolher outro lançamento (F3-I3)", () => {
  const entrada = makeLine({ amountCents: 35_827, suggestions: [newPaymentSuggestion(), existingSuggestion({ confidence: 70 })] });

  it("planManualPick: valor devido na data, pagamento parcial ou recusa com o motivo", () => {
    const due = { principalCents: 35_000, fineCents: 800, interestCents: 27, discountCents: 0, totalCents: 35_827, lateDays: 2 };
    expect(planManualPick(35_827, { installmentId: "i", openCents: 35_000 }, due)).toMatchObject({ ok: true, partial: false, installment: { principalCents: 35_000, fineCents: 800, interestCents: 27 } });
    expect(planManualPick(10_000, { installmentId: "i", openCents: 35_000 }, due)).toMatchObject({ ok: true, partial: true, installment: { principalCents: 10_000, fineCents: 0 } });
    const recusa = planManualPick(50_000, { installmentId: "i", openCents: 35_000 }, due);
    expect(recusa.ok).toBe(false);
    expect(recusa.ok === false && recusa.reason).toContain("maior que o devido");
  });

  function setup(line = entrada) {
    routeApi(mockedApi, {
      get: (path, options) => {
        if (path === "/api/finance/titles") {
          const aberta = (options as { query: { status: string } }).query.status === "aberta";
          return ok({ items: aberta ? [OPEN_TITLE] : [], total: aberta ? 1 : 0, sums: {} });
        }
        if (path === `/api/finance/installments/${INSTALLMENT_ID}/amount-due`) return ok({ amountDue: { principalCents: 35_000, fineCents: 800, interestCents: 27, discountCents: 0, totalCents: 35_827, lateDays: 2 } });
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path === "/api/finance/reconciliation/confirm") return ok({ reconciliation: { id: "r1" }, replayed: false });
        throw new Error(`POST inesperado ${path}`);
      },
    });
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(
      <ChooseOtherPanel line={line} open onOpenChange={onOpenChange} canConfirm lookups={{ installments: new Map(), rules: new Map(), categories: new Map() }} />,
    );
    return { user, onOpenChange };
  }

  it("mostra as outras sugestões e procura nas parcelas em aberto", async () => {
    setup();
    expect(await screen.findByRole("heading", { name: "Outras sugestões" })).toBeInTheDocument();
    expect(await screen.findByText("Maria Silva — Mensalidade dezembro")).toBeInTheDocument();
    expect(screen.getByText(/Parcela 2 de 3 · vence em 03\/12\/2026 \(vencida\) · em aberto R\$ 350,00/u)).toBeInTheDocument();
  });

  it("'Ver a conta' calcula multa e juros na data do extrato e confirma com o total igual ao extrato", async () => {
    const { user, onOpenChange } = setup();
    await user.click(await screen.findByRole("button", { name: "Ver a conta" }));
    const conta = await screen.findByRole("group", { name: "Conta da baixa" });
    expect(within(conta).getByText("R$ 8,00")).toBeInTheDocument();
    expect(within(conta).getByText("R$ 0,27")).toBeInTheDocument();
    expect(within(conta).getByText("R$ 358,27")).toBeInTheDocument();
    await user.click(within(conta).getByRole("button", { name: "Confirmar com esta parcela" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/confirm")).toHaveLength(1));
    expect(posts("/api/finance/reconciliation/confirm")[0]).toMatchObject({
      transactionId: entrada.id, kind: "baixa_nova",
      installments: [{ installmentId: INSTALLMENT_ID, principalCents: 35_000, fineCents: 800, interestCents: 27, discountCents: 0 }],
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("'Usar esta' aplica a outra sugestão do DZ23", async () => {
    const { user } = setup();
    await user.click(await screen.findByRole("button", { name: "Usar esta" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/confirm")).toHaveLength(1));
    expect(posts("/api/finance/reconciliation/confirm")[0]).toMatchObject({ kind: "baixa_existente", settlementIds: ["bbbbbbbb-0000-4000-8000-000000000001"] });
  });
});

describe("É transferência (F3-I3)", () => {
  const saida = makeLine({ amountCents: -50_000, description: "TED PARA POUPANCA" });

  function setup(accounts = ACCOUNTS) {
    const other = makeLine({ id: "aaaaaaaa-0000-4000-8000-0000000000bb", bankAccountId: ACCOUNT_B, amountCents: 50_000, description: "TED RECEBIDA" });
    const different = makeLine({ id: "aaaaaaaa-0000-4000-8000-0000000000cc", bankAccountId: ACCOUNT_B, amountCents: 12_300, description: "OUTRA ENTRADA" });
    routeApi(mockedApi, {
      get: (path, options) => {
        const query = (options as { query: { bankAccountId: string } }).query;
        if (path === "/api/finance/reconciliation" && query.bankAccountId === ACCOUNT_B) return ok({ items: [other, different], total: 2, page: 1, pageSize: 100 });
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path === "/api/finance/reconciliation/transfer") return ok({ reconciliation: { id: "r1" }, replayed: false });
        throw new Error(`POST inesperado ${path}`);
      },
    });
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderWithProviders(<TransferPanel line={saida} open onOpenChange={onOpenChange} accounts={accounts} canConfirm />);
    return { user, onOpenChange, other };
  }

  it("lista só a outra ponta (mesmo valor, sinal oposto, outra conta) e liga as duas linhas", async () => {
    const { user, other } = setup();
    expect(await screen.findByText("Conta poupança")).toBeInTheDocument();
    expect(screen.getByText(/TED RECEBIDA/u)).toBeInTheDocument();
    expect(screen.queryByText(/OUTRA ENTRADA/u)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ligar as duas linhas" }));
    await waitFor(() => expect(posts("/api/finance/reconciliation/transfer")).toHaveLength(1));
    expect(posts("/api/finance/reconciliation/transfer")[0]).toMatchObject({ transactionId: saida.id, counterpartTransactionId: other.id });
  });

  it("empresa com uma conta só: diz que falta a outra conta", async () => {
    setup([ACCOUNTS[0]!]);
    expect(await screen.findByText(/A empresa tem só esta conta/u)).toBeInTheDocument();
  });
});

describe("RulesPanel (F3-I3)", () => {
  const RULE = {
    id: "99999999-0000-4000-8000-0000000000ab", bankAccountId: ACCOUNT_A, matchText: "tarifa pacote", direction: "pagar", amountMinCents: null, amountMaxCents: 5_000,
    partyId: null, categoryId: CATEGORIES[0]!.id, costCenterId: null, action: "sugerir", hits: 3, active: true,
  };

  function setup(rules: unknown[] = [RULE]) {
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/finance/reconciliation-rules") return ok({ items: rules, total: rules.length });
        if (path === "/api/finance/categories") return ok({ items: CATEGORIES });
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path.endsWith("/deactivate")) return ok({ rule: { ...RULE, active: false } });
        throw new Error(`POST inesperado ${path}`);
      },
      patch: () => ok({ rule: { ...RULE, action: "conciliar_automatico" } }),
    });
    const user = userEvent.setup();
    const view = renderWithProviders(<RulesPanel accounts={ACCOUNTS} />);
    return { user, view };
  }

  it("mostra a regra em palavras e liga 'Conciliar sozinho'", async () => {
    const { user } = setup();
    expect(await screen.findByText("Quando a descrição tiver “tarifa pacote”")).toBeInTheDocument();
    expect(screen.getByText(/Saída · categoria Tarifas bancárias · conta Conta principal · valor até R\$ 50,00/u)).toBeInTheDocument();
    expect(screen.getByText("Usada 3 vezes.")).toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "Conciliar sozinho" }));
    await waitFor(() => expect(mockedApi.patch).toHaveBeenCalledWith(`/api/finance/reconciliation-rules/${RULE.id}`, { action: "conciliar_automatico" }, expect.anything()));
  });

  it("desativar chama o servidor", async () => {
    const { user } = setup();
    await user.click(await screen.findByRole("button", { name: "Desativar a regra “tarifa pacote”" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`/api/finance/reconciliation-rules/${RULE.id}/deactivate`, {}, expect.anything()));
  });

  it("sem 'Conciliação: editar' a regra só se lê", async () => {
    accessState.options = { allow: ["reconciliation"], denyActions: [["reconciliation", "edit"]] };
    setup();
    expect(await screen.findByText("Quando a descrição tiver “tarifa pacote”")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Conciliar sozinho" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Desativar a regra/u })).not.toBeInTheDocument();
  });

  it("sem regras: explica como nascem", async () => {
    setup([]);
    expect(await screen.findByText("Nenhuma regra ainda")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { view } = setup();
    await screen.findByText("Quando a descrição tiver “tarifa pacote”");
    await expectNoAxeViolations(view.container);
  });
});

describe("ReconciliationSummary (F3-I3)", () => {
  function setup(summary: unknown) {
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/finance/reconciliation/summary") return typeof summary === "function" ? (summary as () => never)() : ok(summary);
        throw new Error(`GET inesperado ${path}`);
      },
    });
    return renderWithProviders(<ReconciliationSummary bankAccountId={ACCOUNT_A} />);
  }

  it("mostra banco × DZ23 × diferença e explica a diferença pelas linhas sem conciliar", async () => {
    const view = setup(makeSummary({ pendingInCents: 35_000, pendingOutCents: 1_000, pendingCount: 2, differenceCents: 34_000 }));
    expect(await screen.findByText("R$ 1.058,27")).toBeInTheDocument();
    expect(screen.getByText("R$ 718,27")).toBeInTheDocument();
    expect(screen.getByText("R$ 340,00")).toBeInTheDocument();
    expect(screen.getByText(/A diferença vem das 2 linhas ainda sem conciliar \(entradas R\$ 350,00, saídas R\$ 10,00\)/u)).toBeInTheDocument();
    await expectNoAxeViolations(view.container);
  });

  it("diferença zero: diz que os saldos estão iguais", async () => {
    setup(makeSummary({ differenceCents: 0, ledgerBalanceCents: 105_827, pendingCount: 0, pendingInCents: 0, pendingOutCents: 0 }));
    expect(await screen.findByText("O saldo do banco e o do DZ23 estão iguais.")).toBeInTheDocument();
  });

  it("diferença que não vem das pendências manda conferir lançamentos à mão e saldo inicial", () => {
    const text = explainDifference(makeSummary({ differenceCents: 5_000, pendingInCents: 0, pendingOutCents: 0, pendingCount: 0 }));
    expect(text?.tone).toBe("atencao");
    expect(text?.text).toContain("saldo inicial");
  });

  it("extrato sem saldo: não inventa número", async () => {
    setup(makeSummary({ statementBalanceCents: null, statementBalanceOn: null, differenceCents: null }));
    expect(await screen.findByText(/O extrato importado não trouxe saldo/u)).toBeInTheDocument();
    expect(screen.getByText("Sem saldo no extrato, não há o que comparar.")).toBeInTheDocument();
  });

  it("erro: indisponível, com Tentar de novo", async () => {
    setup(() => { throw apiError(500, "INTERNAL", "Erro interno"); });
    expect(await screen.findAllByRole("button", { name: "Tentar de novo" })).not.toHaveLength(0);
    expect(screen.getAllByText("Não foi possível carregar").length).toBeGreaterThan(0);
  });
});
