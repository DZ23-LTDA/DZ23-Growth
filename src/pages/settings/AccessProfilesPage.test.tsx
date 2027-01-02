import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import type { AccessProfileDto } from "@/services/access-profiles.service";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { AccessProfilesPage } from "./AccessProfilesPage";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  assignMember: vi.fn(),
  members: vi.fn(),
  costCenters: vi.fn(),
  bankAccounts: vi.fn(),
}));

const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const { fakeAccess } = await import("@/test/access");
  return { ...(await importOriginal<typeof import("@/features/access/useAccess")>()), useAccess: () => fakeAccess(accessState.options) };
});
vi.mock("@/services/access-profiles.service", () => ({
  AccessProfilesApiClient: {
    list: api.list,
    create: api.create,
    update: api.update,
    remove: api.remove,
    assignMember: api.assignMember,
  },
}));
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: api.members } }));
vi.mock("@/services/team-second-factor.service", () => ({ TeamSecondFactorApiClient: { policy: async () => ({ requiredForAll: false }), requests: async () => [], people: async () => ({ enforced: true, canSendEmail: true, people: [] }) } }));
vi.mock("@/features/finance-settings/api", () => ({ listCostCenters: api.costCenters }));
vi.mock("@/features/banking/api", () => ({ listBankAccounts: api.bankAccounts }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const dono: AccessProfileDto = {
  id: "p-dono", name: "Dono", presetKey: "dono", isSystem: true, memberCount: 1,
  grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" },
};
const vendedor: AccessProfileDto = {
  id: "p-vendedor", name: "Vendedor", presetKey: "vendedor", isSystem: true, memberCount: 2,
  grants: [
    { resource: "customers", actions: ["view", "create", "edit"], ownOnly: false },
    { resource: "sales", actions: ["view", "create", "edit"], ownOnly: true },
  ],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};
const caixaAntigo: AccessProfileDto = {
  id: "p-caixa", name: "Caixa antigo", presetKey: null, isSystem: false, memberCount: 1,
  grants: [{ resource: "pos", actions: ["view"], ownOnly: false }],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

function conflict(serverCode: string, status = 409): ApiError {
  return new ApiError({ code: status === 403 ? "forbidden" : "conflict", httpStatus: status, message: "x", details: { serverCode } });
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AccessProfilesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(api)) fn.mockReset();
  api.list.mockResolvedValue([dono, vendedor, caixaAntigo]);
  api.members.mockResolvedValue([
    { id: "u-ana", name: "Ana Souza", email: "ana@a.test", role: "Dono", status: "Ativo" },
    { id: "u-bruno", name: "Bruno Lima", email: "bruno@a.test", role: "Atendente", status: "Ativo" },
  ]);
  api.costCenters.mockResolvedValue([{ id: "cc-loja", name: "Loja" }]);
  api.bankAccounts.mockResolvedValue([{ id: "ba-x", name: "Conta X", active: true }, { id: "ba-y", name: "Conta Y", active: true }]);
});

describe("AccessProfilesPage (F1-C5)", () => {
  it("lista os perfis da empresa e marca os prontos", async () => {
    renderPage();
    const lista = await screen.findByRole("list", { name: "Perfis de acesso" });
    expect(within(lista).getByText("Vendedor")).toBeInTheDocument();
    expect(within(lista).getByText("Caixa antigo")).toBeInTheDocument();
    expect(within(lista).getAllByText("Perfil pronto").length).toBe(2);
  });

  it("FIX-J2: quem não vê contas nem centros de custo não os pede, lê o motivo e não perde a conta já escolhida", async () => {
    const user = userEvent.setup();
    accessState.options = { allow: ["users"] };
    api.list.mockResolvedValue([dono, { ...caixaAntigo, scopes: { bankAccountIds: ["ba-x"], costCenterIds: "all" } }]);
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Caixa antigo" }));
    expect(screen.getByRole("checkbox", { name: "Conta bancária Conta 1 já escolhida (nome restrito ao seu perfil)" })).toBeChecked();
    expect(screen.getByText(/Restrito ao seu perfil: você não vê os centros de custo/u)).toBeInTheDocument();
    expect(screen.queryByText(/Ainda não há centros de custo/u)).not.toBeInTheDocument();
    expect(api.bankAccounts).not.toHaveBeenCalled();
    expect(api.costCenters).not.toHaveBeenCalled();
  });

  it("salva um perfil novo com a matriz recurso × ações e mostra o resultado", async () => {
    const user = userEvent.setup();
    api.create.mockResolvedValue({ ...caixaAntigo, id: "p-novo", name: "Caixa da loja" });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));

    await user.type(screen.getByLabelText("Nome do perfil"), "Caixa da loja");
    await user.click(screen.getByRole("checkbox", { name: "Caixa (PDV): Criar" }));
    await user.click(screen.getByRole("checkbox", { name: "Clientes: Ver" }));
    await user.click(screen.getByRole("checkbox", { name: "Clientes: só os próprios registros" }));
    await user.click(screen.getByRole("button", { name: "Salvar perfil" }));

    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create).toHaveBeenCalledWith({
      name: "Caixa da loja",
      grants: [
        { resource: "customers", actions: ["view"], ownOnly: true },
        { resource: "pos", actions: ["view", "create"], ownOnly: false },
      ],
      scopes: { bankAccountIds: "all", costCenterIds: "all" },
    });
    expect(await screen.findByRole("status")).toHaveTextContent(/perfil "Caixa da loja" salvo/i);
  });

  it("mudar um perfil ou trocar o de alguém avisa que a pessoa vai entrar de novo; perfil novo não", async () => {
    const user = userEvent.setup();
    api.create.mockResolvedValue({ ...caixaAntigo, id: "p-novo", name: "Caixa da loja" });
    api.update.mockResolvedValue(caixaAntigo);
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));
    await user.type(screen.getByLabelText("Nome do perfil"), "Caixa da loja");
    await user.click(screen.getByRole("checkbox", { name: "Caixa (PDV): Criar" }));
    await user.click(screen.getByRole("button", { name: "Salvar perfil" }));
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(/salvo/i);
    expect(notice).not.toHaveTextContent(/entrar de novo/i);

    await user.click(screen.getByRole("button", { name: "Abrir Caixa antigo" }));
    await user.click(screen.getByRole("button", { name: "Salvar perfil" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Se as permissões mudaram, quem usa este perfil vai precisar entrar de novo."));
  });

  it("nome repetido: mostra o motivo e o que fazer, sem perder o que foi marcado", async () => {
    const user = userEvent.setup();
    api.create.mockRejectedValue(conflict("PROFILE_NAME_TAKEN"));
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));
    await user.type(screen.getByLabelText("Nome do perfil"), "Vendedor");
    await user.click(screen.getByRole("checkbox", { name: "Tarefas: Ver" }));
    await user.click(screen.getByRole("button", { name: "Salvar perfil" }));

    const alerta = await screen.findByRole("alert");
    expect(alerta).toHaveTextContent(/já existe um perfil com este nome/i);
    expect(alerta).toHaveTextContent(/escolha outro nome/i);
    expect(screen.getByRole("checkbox", { name: "Tarefas: Ver" })).toBeChecked();
  });

  it("tirar o último dono: mostra 'A empresa precisa de pelo menos um dono.' e o próximo passo", async () => {
    const user = userEvent.setup();
    api.assignMember.mockRejectedValue(conflict("LAST_OWNER"));
    renderPage();
    const membros = await screen.findByRole("region", { name: "Pessoas e perfis" });
    await within(membros).findByText("Ana Souza");

    await user.selectOptions(within(membros).getByLabelText("Perfil de Ana Souza"), "p-vendedor");
    await user.click(within(membros).getByRole("button", { name: "Aplicar perfil a Ana Souza" }));

    const alerta = await within(membros).findByRole("alert");
    expect(alerta).toHaveTextContent("A empresa precisa de pelo menos um dono.");
    expect(alerta).toHaveTextContent(/dê o perfil dono a outra pessoa/i);
    expect(api.assignMember).toHaveBeenCalledWith("u-ana", "p-vendedor");
  });

  it("perfil pronto não se edita; 'Duplicar perfil' abre uma cópia editável", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Vendedor" }));
    expect(screen.getByRole("checkbox", { name: "Vendas: Ver" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Vendas: só os próprios registros" })).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Duplicar perfil" }));
    expect(screen.getByLabelText("Nome do perfil")).toHaveValue("Cópia de Vendedor");
    expect(screen.getByRole("checkbox", { name: "Vendas: Ver" })).toBeEnabled();
    expect(screen.getByRole("checkbox", { name: "Vendas: só os próprios registros" })).toBeChecked();
  });

  it("excluir perfil em uso: explica e diz o que fazer", async () => {
    const user = userEvent.setup();
    api.remove.mockRejectedValue(conflict("PROFILE_IN_USE"));
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Caixa antigo" }));
    await user.click(screen.getByRole("button", { name: "Excluir perfil" }));
    await user.click(await screen.findByRole("button", { name: "Excluir" }));

    const alerta = await screen.findByRole("alert");
    expect(alerta).toHaveTextContent(/em uso/i);
    expect(alerta).toHaveTextContent(/troque o perfil/i);
  });

  it("a prévia 'O que esta pessoa vê' acompanha a matriz", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));
    const previa = screen.getByRole("region", { name: "O que esta pessoa vê" });
    expect(within(previa).queryByText("Caixa")).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Caixa (PDV): Ver" }));
    expect(within(previa).getByText("Caixa")).toBeInTheDocument();
  });

  it("escopo por centro de custo: escolher só alguns vai no perfil", async () => {
    const user = userEvent.setup();
    api.create.mockResolvedValue({ ...caixaAntigo, id: "p-fin", name: "Financeiro da loja" });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));
    await user.type(screen.getByLabelText("Nome do perfil"), "Financeiro da loja");
    await user.click(screen.getByRole("checkbox", { name: "Contas a pagar: Ver" }));
    await user.click(screen.getByRole("radio", { name: "Só os centros de custo escolhidos" }));
    await user.click(await screen.findByRole("checkbox", { name: "Centro de custo Loja" }));
    await user.click(screen.getByRole("button", { name: "Salvar perfil" }));

    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0][0].scopes).toEqual({ bankAccountIds: "all", costCenterIds: ["cc-loja"] });
  });

  it("F3-J2: escopo por conta bancária — as contas cadastradas aparecem e escolher só uma vai no perfil", async () => {
    const user = userEvent.setup();
    api.create.mockResolvedValue({ ...caixaAntigo, id: "p-fin-x", name: "Financeiro da conta X" });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));
    await user.type(screen.getByLabelText("Nome do perfil"), "Financeiro da conta X");
    await user.click(screen.getByRole("checkbox", { name: "Contas a pagar: Ver" }));
    await user.click(screen.getByRole("radio", { name: "Só as contas bancárias escolhidas" }));
    await user.click(await screen.findByRole("checkbox", { name: "Conta bancária Conta X" }));
    await user.click(screen.getByRole("button", { name: "Salvar perfil" }));

    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0][0].scopes).toEqual({ bankAccountIds: ["ba-x"], costCenterIds: "all" });
  });

  it("falha ao carregar os perfis mostra erro com ação", async () => {
    api.list.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "x" }));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(/não foi possível carregar os perfis/i);
    expect(screen.getByRole("button", { name: /tentar de novo/i })).toBeInTheDocument();
  });

  it("não tem violações de acessibilidade (axe) com o editor aberto", async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await user.click(await screen.findByRole("button", { name: "Novo perfil" }));
    await screen.findByText("Ana Souza");
    await expectNoAxeViolations(container);
  });

  describe("em tela estreita (F1-I3)", () => {
    const original = window.matchMedia;
    function setWide(wide: boolean) {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: (query: string) => ({
          matches: query === "(min-width: 640px)" ? wide : false,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }),
      });
    }
    afterEach(() => {
      Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: original });
    });

    it("em 390 px a matriz vira um bloco por área, sem tabela larga", async () => {
      setWide(false);
      const user = userEvent.setup();
      const { container } = renderPage();
      await user.click(await screen.findByRole("button", { name: "Abrir Vendedor" }));
      expect(screen.queryByRole("table")).toBeNull();
      const vendas = screen.getByRole("group", { name: "Vendas" });
      expect(within(vendas).getByRole("checkbox", { name: "Vendas: Ver" })).toBeChecked();
      expect(within(vendas).getByRole("checkbox", { name: "Vendas: só os próprios registros" })).toBeChecked();
      expect(within(vendas).getByText("Ver")).toBeVisible();
      await screen.findByText("Ana Souza");
      await expectNoAxeViolations(container);
    });

    it("de 640 px para cima continua a tabela área × ação", async () => {
      setWide(true);
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByRole("button", { name: "Abrir Vendedor" }));
      const tabela = screen.getByRole("table");
      expect(within(tabela).getByRole("checkbox", { name: "Vendas: Ver" })).toBeChecked();
    });
  });
});

describe("alcance de cada área, dito na tela", () => {
  const antigo: AccessProfileDto = {
    id: "p-antigo", name: "Financeiro antigo", presetKey: null, isSystem: false, memberCount: 1,
    grants: [{ resource: "payment_batches", actions: ["view"], ownOnly: true }, { resource: "sales", actions: ["view"], ownOnly: true }],
    scopes: { bankAccountIds: "all", costCenterIds: "all" },
  };

  it("diz que quem é de uma unidade vê a empresa inteira nas áreas que não separam por unidade", async () => {
    renderPage();
    expect(await screen.findByText(/Quem é de uma unidade vê a empresa inteira em vendas/u)).toBeInTheDocument();
  });

  it("não oferece \"só os próprios\" em usuários nem nas áreas do banco, e oferece em vendas", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Abrir Caixa antigo" }));
    for (const area of ["Usuários e perfis", "Pagamentos em lote", "Conciliação bancária", "Contas bancárias"]) {
      expect(screen.queryByRole("checkbox", { name: `${area}: só os próprios registros` }), area).not.toBeInTheDocument();
    }
    expect(screen.getByRole("checkbox", { name: "Vendas: só os próprios registros" })).toBeInTheDocument();
    expect(screen.getByText(/porque o que está nelas é da empresa/u)).toBeInTheDocument();
  });

  it("perfil com a marca antiga: avisa na lista, explica e grava só o que a pessoa escolher", async () => {
    const user = userEvent.setup();
    api.list.mockResolvedValue([dono, antigo]);
    api.update.mockResolvedValue({ ...antigo, grants: [antigo.grants[1]!] });
    const { container } = renderPage();
    expect(await screen.findByText("Precisa da sua escolha: Pagamentos em lote")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Abrir Financeiro antigo" }));
    const choice = screen.getByRole("group", { name: "Áreas que precisam da sua escolha" });
    expect(within(choice).getByText(/Ninguém ganhou acesso novo/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    within(choice).getByRole("button", { name: "Pagamentos em lote: tirar o acesso" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("group", { name: "Áreas que precisam da sua escolha" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Salvar/u }));
    await waitFor(() => expect(api.update).toHaveBeenCalled());
    expect(JSON.stringify(api.update.mock.calls[0])).not.toContain("payment_batches");
    expect(JSON.stringify(api.update.mock.calls[0])).toContain("sales");
  });
});
