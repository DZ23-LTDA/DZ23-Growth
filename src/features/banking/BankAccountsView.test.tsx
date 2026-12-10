import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { BankAccountsView } from "./BankAccountsView";
import {
  ACCOUNTS, ASAAS_ID, BALANCES, CAIXA_ID, CONNECTION_EXPIRED, ITAU_ID, NOW, TRANSFER_ATIVA, account, connection,
} from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);
const CONNECTED_ASAAS = connection({
  id: "c0000000-0000-4000-8000-000000000003",
  institutionName: "Asaas",
  providerAccounts: [{ providerAccountId: "p2", bankCode: null, bankName: "Asaas", branch: null, number: null, kind: "outro" }],
  accounts: [{ providerAccountId: "p2", bankAccountId: ASAAS_ID }],
  lastSuccessAt: "2026-12-09T13:00:00.000Z",
});

interface Scenario {
  accounts?: unknown[];
  balances?: unknown;
  connections?: unknown[];
  balancesError?: unknown;
  accountsError?: unknown;
}

function serve(scenario: Scenario = {}) {
  routeApi(mocked, {
    get: (path) => {
      if (path === "/api/finance/bank-accounts") {
        if (scenario.accountsError) throw scenario.accountsError;
        return ok({ items: scenario.accounts ?? ACCOUNTS });
      }
      if (path === "/api/finance/balances") {
        if (scenario.balancesError) throw scenario.balancesError;
        return ok(scenario.balances ?? BALANCES);
      }
      if (path === "/api/finance/transfers") return ok({ items: [TRANSFER_ATIVA], total: 1, page: 1, pageSize: 50, partial: false });
      if (path === "/api/finance/bank-connections") return ok({ items: scenario.connections ?? [CONNECTION_EXPIRED, CONNECTED_ASAAS] });
      throw new Error(`GET inesperado ${path}`);
    },
    post: () => ok({}),
    patch: () => ok({ bankAccount: {} }),
    delete: () => ok({ revoked: true }),
  });
}

function renderView(url = "/dashboard/bancos") {
  return renderWithClient(<BankAccountsView />, url);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  serve();
  setViewport(1280);
});

afterEach(() => {
  vi.useRealTimers();
  restoreViewport();
});

describe("Contas bancárias (F3-I2): cartões, saldos e conexão", () => {
  it("mostra o esqueleto enquanto carrega", () => {
    mocked.get.mockImplementation(() => new Promise(() => undefined));
    renderView();
    expect(screen.getByRole("heading", { level: 1, name: "Contas bancárias" })).toBeInTheDocument();
    expect(screen.getByText("Carregando as contas…")).toBeInTheDocument();
  });

  it("saldo de hoje da conta no cenário fixo é R$ 1.058,27 e o total da empresa é R$ 1.681,72", async () => {
    renderView();
    const card = await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(within(card).getByText("R$ 1.058,27")).toBeInTheDocument();
    expect(within(card).getByText("Conta corrente")).toBeInTheDocument();
    expect(within(card).getByText(/Itaú Unibanco \(341\)/u)).toBeInTheDocument();
    expect(within(card).getByText(/Ag\. 1234/u)).toBeInTheDocument();
    expect(within(card).getByText("Último lançamento em 08/12/2026")).toBeInTheDocument();
    expect(within(card).getByText("Conta principal")).toBeInTheDocument();
    const caixa = screen.getByRole("region", { name: "Caixa da loja" });
    expect(within(caixa).getByText("R$ 123,45")).toBeInTheDocument();
    expect(within(caixa).getByText("Sem lançamentos ainda")).toBeInTheDocument();
    const total = screen.getByRole("region", { name: "Total da empresa" });
    expect(within(total).getByText("R$ 1.681,72")).toBeInTheDocument();
    expect(screen.queryByText("Você vê só parte das contas")).not.toBeInTheDocument();
  });

  it("perfil restrito a algumas contas: o total vem com o aviso", async () => {
    serve({ balances: { ...BALANCES, partial: true } });
    renderView();
    expect(await screen.findByText("Você vê só parte das contas")).toBeInTheDocument();
  });

  it("conexão expirada mostra 'Conexão expirada — Reconectar' sempre visível no cartão", async () => {
    renderView();
    const card = await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(within(card).getByText("Conexão expirada")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Reconectar" })).toBeEnabled();
  });

  it("conexão ativa mostra 'Atualizado há 2 horas'", async () => {
    renderView();
    const card = await screen.findByRole("region", { name: "Cobranças Asaas" });
    expect(within(card).getByText("Atualizado há 2 horas")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Atualizar agora" })).toBeEnabled();
  });

  it("sem bank_accounts.create não há Nova conta, Transferir nem Conectar banco", async () => {
    accessState.options = { denyActions: [["bank_accounts", "create"]] };
    renderView();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(screen.queryByRole("button", { name: "Nova conta" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Transferir entre contas" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Conectar banco" })).not.toBeInTheDocument();
  });

  it("com permissão completa mostra as três ações do topo", async () => {
    renderView();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(screen.getByRole("button", { name: "Nova conta" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Transferir entre contas" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Conectar banco" })).toBeEnabled();
  });

  it("sem permissão para ver saldo: o cartão avisa e o resto continua", async () => {
    serve({ balancesError: apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso aos títulos.") });
    renderView();
    const card = await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(within(card).getByText("O seu perfil não vê saldos")).toBeInTheDocument();
    expect(within(card).queryByText("R$ 1.058,27")).not.toBeInTheDocument();
  });

  it("saldo que falhou ao carregar tem 'Tentar de novo'", async () => {
    serve({ balancesError: apiError(500, "INTERNAL", "Falha.") });
    renderView();
    const card = await screen.findByRole("region", { name: "Itaú Empresa" });
    await waitFor(() => expect(within(card).getAllByRole("button", { name: "Tentar de novo" }).length).toBeGreaterThan(0));
  });

  it("sem nenhuma conta: estado vazio com a próxima ação", async () => {
    serve({ accounts: [], balances: { accounts: [], totalCents: 0, partial: false }, connections: [] });
    renderView();
    expect(await screen.findByRole("heading", { name: "Nenhuma conta cadastrada" })).toBeInTheDocument();
    await userEvent.setup({ advanceTimers: () => undefined }).click(screen.getByRole("button", { name: "Cadastrar a primeira conta" }));
    expect(await screen.findByRole("dialog", { name: "Nova conta" })).toBeInTheDocument();
  });

  it("sem nenhuma conta e sem permissão para criar: sem botão, com a explicação", async () => {
    accessState.options = { denyActions: [["bank_accounts", "create"]] };
    serve({ accounts: [], balances: { accounts: [], totalCents: 0, partial: false }, connections: [] });
    renderView();
    expect(await screen.findByRole("heading", { name: "Nenhuma conta cadastrada" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cadastrar a primeira conta" })).not.toBeInTheDocument();
  });

  it("erro do servidor na lista: mensagem e 'Tentar de novo' que recarrega", async () => {
    serve({ accountsError: apiError(500, "INTERNAL", "Falha.") });
    renderView();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    serve();
    await userEvent.setup({ advanceTimers: () => undefined }).click(retry);
    expect(await screen.findByRole("region", { name: "Itaú Empresa" })).toBeInTheDocument();
  });

  it("conta desativada fica numa lista à parte e pode ser reativada", async () => {
    const velha = account({ id: "44444444-4444-4444-8444-444444444444", name: "Conta antiga", active: false, isDefault: false });
    serve({ accounts: [...ACCOUNTS, velha] });
    renderView();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(screen.queryByRole("region", { name: "Conta antiga" })).not.toBeInTheDocument();
    const user = userEvent.setup({ advanceTimers: () => undefined });
    await user.click(screen.getByText("Contas desativadas (1)"));
    await user.click(screen.getByRole("button", { name: "Reativar Conta antiga" }));
    await waitFor(() => expect(mocked.patch).toHaveBeenCalledWith("/api/finance/bank-accounts/44444444-4444-4444-8444-444444444444", { active: true }, expect.anything()));
  });

  it("desligar a conexão pede confirmação antes de qualquer chamada", async () => {
    renderView();
    const card = await screen.findByRole("region", { name: "Cobranças Asaas" });
    const user = userEvent.setup({ advanceTimers: () => undefined });
    await user.click(within(card).getByRole("button", { name: "Desligar conexão" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText(/O extrato já importado fica/u)).toBeInTheDocument();
    expect(mocked.delete).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole("button", { name: "Cancelar" }));
    expect(mocked.delete).not.toHaveBeenCalled();
    await user.click(within(card).getByRole("button", { name: "Desligar conexão" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Desligar" }));
    await waitFor(() => expect(mocked.delete).toHaveBeenCalledWith(`/api/finance/bank-connections/${CONNECTED_ASAAS.id}`, expect.anything()));
  });

  it("'Atualizar agora' pede a atualização do extrato e avisa quantas linhas vieram", async () => {
    mocked.post.mockImplementation(async () => ok({ inserted: 3, duplicates: 1, probableDuplicates: 0 }));
    renderView();
    const card = await screen.findByRole("region", { name: "Cobranças Asaas" });
    await userEvent.setup({ advanceTimers: () => undefined }).click(within(card).getByRole("button", { name: "Atualizar agora" }));
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith(`/api/finance/bank-connections/${CONNECTED_ASAAS.id}/sync`, expect.anything(), expect.anything()));
    expect(await screen.findByText("3 lançamentos novos no extrato.")).toBeInTheDocument();
  });

  it("F3-J2: 'Atualizar agora' que falha por autorização vencida troca o cartão para 'Conexão expirada' e 'Reconectar'", async () => {
    let expired = false;
    routeApi(mocked, {
      get: (path) => {
        if (path === "/api/finance/bank-accounts") return ok({ items: ACCOUNTS });
        if (path === "/api/finance/balances") return ok(BALANCES);
        if (path === "/api/finance/transfers") return ok({ items: [], total: 0, page: 1, pageSize: 50, partial: false });
        if (path === "/api/finance/bank-connections") {
          return ok({ items: [expired ? { ...CONNECTED_ASAAS, status: "expirada", nextAction: CONNECTION_EXPIRED.nextAction } : CONNECTED_ASAAS] });
        }
        throw new Error(`GET inesperado ${path}`);
      },
      post: () => {
        expired = true;
        throw apiError(409, "BANKING_CONSENT_EXPIRED", "A autorização do banco venceu. Reconecte o banco para voltar a receber o extrato.");
      },
    });
    renderView();
    const card = await screen.findByRole("region", { name: "Cobranças Asaas" });
    await userEvent.setup({ advanceTimers: () => undefined }).click(within(card).getByRole("button", { name: "Atualizar agora" }));
    expect(await within(card).findByText("Conexão expirada")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Reconectar" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Atualizar agora" })).not.toBeInTheDocument();
  });

  it("?novo=1 (atalho N T) abre a transferência", async () => {
    renderView("/dashboard/bancos?novo=1");
    expect(await screen.findByRole("dialog", { name: "Transferir entre contas" })).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 10: ?novo=1 sem nenhuma conta ativa não abre uma transferência inutilizável", async () => {
    serve({ accounts: [], balances: { ...BALANCES, accounts: [] } });
    renderView("/dashboard/bancos?novo=1");
    expect(await screen.findByText("Cadastrar a primeira conta", { selector: "button" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Transferir entre contas" })).not.toBeInTheDocument();
  });

  it("FIX-TELAS1 item 15: sem contas cadastradas, a conexão que espera escolha de contas aparece com 'Escolher contas'", async () => {
    const waiting = connection({ id: "c0000000-0000-4000-8000-000000000008", accounts: [], institutionName: "Bradesco" });
    serve({ accounts: [], balances: { ...BALANCES, accounts: [] }, connections: [waiting] });
    renderView();
    expect(await screen.findByText("Nenhuma conta cadastrada")).toBeInTheDocument();
    expect(screen.getByText(/Bradesco: falta escolher as contas/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Escolher contas" })).toBeEnabled();
  });

  it("?conexao=<id> abre o passo 'Escolha a conta do DZ23 para cada conta do banco'", async () => {
    const pending = connection({
      id: "c0000000-0000-4000-8000-000000000009", accounts: [],
      providerAccounts: [{ providerAccountId: "px", bankCode: "237", bankName: "Bradesco", branch: "0001", number: "999-1", kind: "corrente" }],
      institutionName: "Bradesco",
    });
    serve({ connections: [pending] });
    renderView(`/dashboard/bancos?conexao=${pending.id}`);
    expect(await screen.findByText("Escolha a conta do DZ23 para cada conta do banco")).toBeInTheDocument();
  });

  it("conexão sem contas ligadas aparece num aviso com a ação", async () => {
    const waiting = connection({ id: "c0000000-0000-4000-8000-000000000008", accounts: [], institutionName: "Bradesco", nextAction: "Escolha a conta do DZ23 de cada conta do banco para começar a receber o extrato." });
    serve({ connections: [waiting] });
    renderView();
    expect(await screen.findByText(/Bradesco: falta escolher as contas/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Escolher contas" })).toBeEnabled();
  });

  it("390 px: lista de cartões em uma coluna, sem tabela", async () => {
    setViewport(390);
    renderView();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(document.querySelector("table")).toBeNull();
    const list = screen.getByRole("list", { name: "Contas bancárias" });
    expect(list.className).toMatch(/grid-cols-1/u);
    expect(list.className).not.toMatch(/(^|\s)grid-cols-[2-9]/u);
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderView();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    await expectNoAxeViolations(container);
  });

  it("o botão de transferir de um cartão abre a transferência já com aquela conta de origem", async () => {
    renderView();
    const card = await screen.findByRole("region", { name: "Caixa da loja" });
    await userEvent.setup({ advanceTimers: () => undefined }).click(within(card).getByRole("button", { name: "Transferir de Caixa da loja" }));
    const dialog = await screen.findByRole("dialog", { name: "Transferir entre contas" });
    expect(within(dialog).getByLabelText("Sai da conta")).toHaveValue(CAIXA_ID);
  });

  it("sem edição não há botão Editar nos cartões", async () => {
    accessState.options = { denyActions: [["bank_accounts", "edit"]] };
    renderView();
    const card = await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(within(card).queryByRole("button", { name: "Editar Itaú Empresa" })).not.toBeInTheDocument();
    expect(ITAU_ID).toBeTruthy();
  });
});

describe("FIX-TELAS3 item 3: desfazer transferência na tela de contas", () => {
  it("quem aprova em Contas bancárias vê o botão e abre a lista de transferências ativas", async () => {
    vi.useRealTimers();
    renderView();
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    await user.click(await screen.findByRole("button", { name: "Desfazer transferência" }));
    const dialog = await screen.findByRole("dialog", { name: "Desfazer transferência" });
    expect(await within(dialog).findByText("Reforço do caixa")).toBeInTheDocument();
  });

  it("sem bank_accounts.approve o botão nem aparece (e a lista nunca é pedida)", async () => {
    vi.useRealTimers();
    accessState.options = { denyActions: [["bank_accounts", "approve"]] };
    renderView();
    await screen.findByRole("region", { name: "Itaú Empresa" });
    expect(screen.queryByRole("button", { name: "Desfazer transferência" })).not.toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalledWith("/api/finance/transfers", expect.anything());
  });
});
