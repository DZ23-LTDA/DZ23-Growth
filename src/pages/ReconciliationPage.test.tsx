import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ACCOUNT_A,
  ACCOUNT_B,
  ACCOUNTS,
  existingSuggestion,
  makeBatch,
  makeLine,
  makeSummary,
  makeTrail,
  page,
} from "@/features/reconciliation/reconciliation.fixtures";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import { ReconciliationPage } from "./ReconciliationPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
// Junção F5 O8: a página ganhou a seção da conciliação de cartões (F5-D7), com testes próprios (`CardReconciliationPanel.test.tsx`)
// e a ligação conferida em `src/app/f5-juncao-o8.test.tsx`; aqui ela vira um marcador para estes casos seguirem só a bancária.
vi.mock("@/features/card-reconciliation/CardReconciliationPanel", () => ({ CardReconciliationPanel: () => <p>Conciliação de cartões (marcador)</p> }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const matchMediaOriginal = window.matchMedia;
const BATCH = makeBatch();
const state = vi.hoisted(() => ({ accounts: null as unknown, accountsError: null as Error | null, drafts: [] as unknown[] }));

function gets(path: string) {
  return mockedApi.get.mock.calls.filter(([url]) => url === path).map(([, options]) => (options as { query?: Record<string, unknown> } | undefined)?.query ?? {});
}

function renderPage(url = "/dashboard/conciliacao") {
  return renderWithProviders(<ReconciliationPage />, { url });
}

describe("ReconciliationPage (F3-I3)", () => {
  beforeEach(() => {
    setViewport(1280);
    accessState.options = { allow: ["reconciliation", "bank_accounts"] };
    state.accounts = ACCOUNTS;
    state.accountsError = null;
    state.drafts = [];
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path, options) => {
        const query = (options as { query?: Record<string, string> } | undefined)?.query ?? {};
        if (path === "/api/finance/bank-accounts") {
          if (state.accountsError) throw state.accountsError;
          return ok({ items: state.accounts });
        }
        if (path === "/api/finance/reconciliation/summary") return ok(makeSummary({ bankAccountId: query.bankAccountId }));
        if (path === "/api/finance/reconciliation") {
          if (query.status === "conciliada") return ok(page([makeLine({ id: "aaaaaaaa-0000-4000-8000-0000000000dd", status: "conciliada", description: "PIX JA CONCILIADO", trail: [makeTrail()] })]));
          if (query.status === "pendente") return ok(page([makeLine({ suggestions: [existingSuggestion()] })]));
          return ok(page([]));
        }
        if (path === "/api/finance/reconciliation-rules") return ok({ items: [], total: 0 });
        if (path === `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf`) return ok({ items: state.drafts, total: state.drafts.length, page: 1, pageSize: 50 });
        if (path === `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf/${BATCH.batchId}`) return ok(BATCH);
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path === `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf`) return ok({ ...BATCH, reused: false });
        throw new Error(`POST inesperado ${path}`);
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
  });

  it("mostra o título, a ajuda de 'conciliar', a conta, o resumo e as linhas lado a lado", async () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Conciliação bancária" })).toBeInTheDocument();
    expect(screen.getByText(/Conciliar é ligar cada linha do extrato do banco ao lançamento/u)).toBeInTheDocument();
    expect(await screen.findByLabelText("Conta")).toHaveValue(ACCOUNT_A);
    expect(await screen.findByText("R$ 1.058,27")).toBeInTheDocument();
    expect(await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "A conciliar", selected: true })).toBeInTheDocument();
    expect(gets("/api/finance/reconciliation")[0]).toMatchObject({ bankAccountId: ACCOUNT_A, status: "pendente" });
  });

  it("trocar a conta busca a outra conta", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.selectOptions(await screen.findByLabelText("Conta"), "Conta poupança");
    await waitFor(() => expect(gets("/api/finance/reconciliation/summary").some((query) => query.bankAccountId === ACCOUNT_B)).toBe(true));
    expect(screen.getByLabelText("Conta")).toHaveValue(ACCOUNT_B);
  });

  it("aba Conciliadas mostra a trilha; aba da URL é respeitada", async () => {
    const user = userEvent.setup();
    renderPage("/dashboard/conciliacao?aba=conciliadas");
    expect(await screen.findByText("PIX JA CONCILIADO")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Conciliadas", selected: true })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Regras" }));
    expect(await screen.findByText("Nenhuma regra ainda")).toBeInTheDocument();
  });

  it("sem permissão na conciliação: a guarda de tela diz o que fazer", async () => {
    accessState.options = { allow: ["bank_accounts"] };
    renderPage();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("sem acesso às contas bancárias (403): explica o que pedir", async () => {
    state.accountsError = apiError(403, "ACCESS_ACTION_DENIED", "O seu perfil não tem esta ação.");
    renderPage();
    expect(await screen.findByText("Sem acesso às contas bancárias")).toBeInTheDocument();
  });

  it("nenhuma conta cadastrada: manda cadastrar primeiro", async () => {
    state.accounts = [];
    renderPage();
    expect(await screen.findByText("Cadastre uma conta bancária primeiro")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ir para Bancos" })).toHaveAttribute("href", "/dashboard/bancos");
  });

  it("erro 500 nas contas: Tentar de novo; 503: indisponível", async () => {
    state.accountsError = apiError(503, "AUDIT_WRITE_FAILED", "Serviço indisponível");
    renderPage();
    expect(await screen.findByText("Indisponível no momento")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("carregando: esqueleto com aviso para leitor de tela", () => {
    mockedApi.get.mockImplementation(() => new Promise(() => {}));
    renderPage();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("perfil sem 'Conciliação: criar' não vê Importar extrato", async () => {
    accessState.options = { allow: ["reconciliation", "bank_accounts"], denyActions: [["reconciliation", "create"]] };
    renderPage();
    await screen.findByLabelText("Conta");
    expect(screen.queryByRole("button", { name: "Importar extrato" })).not.toBeInTheDocument();
  });

  it("jornada do PDF: envia, abre a conferência com a linha duvidosa e volta à conciliação", async () => {
    const user = userEvent.setup({ applyAccept: false });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Importar extrato" }));
    await user.upload(await screen.findByLabelText("Arquivo do extrato (OFX, CSV ou PDF)"), new File(["%PDF-1.4"], "extrato.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: "Ler o PDF" }));
    expect(await screen.findByRole("heading", { name: "Conferir extrato em PDF" })).toBeInTheDocument();
    expect(screen.getByText("Não deu para saber se é entrada ou saída")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Voltar à conciliação" }));
    expect(await screen.findByLabelText("Conta")).toBeInTheDocument();
  });

  it("rascunho esquecido aparece num aviso com o botão Conferir", async () => {
    state.drafts = [{ ...BATCH, lines: undefined }];
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("Você tem 1 extrato em PDF para conferir")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Conferir" }));
    expect(await screen.findByRole("heading", { name: "Conferir extrato em PDF" })).toBeInTheDocument();
  });

  it("em 390 px a lista vira pilha e não há tabela", async () => {
    setViewport(390);
    renderPage();
    const item = (await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar")).closest("li") as HTMLElement;
    expect(item).toHaveAttribute("data-layout", "pilha");
    expect(within(document.body).queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const view = renderPage();
    await screen.findByText("Já foi pago por cobrança em 05/12 — só ligar");
    await expectNoAxeViolations(view.container);
  });
});
