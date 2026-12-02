import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";
import type { FakeAccessOptions } from "@/test/access";

import { PartyForm } from "./PartyForm";
import { TenantContext } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";
import { apiError, apiMock, makeParty, ok, renderWithProviders, routeApi } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const lookups = vi.hoisted(() => ({ cnpj: vi.fn(), cep: vi.fn() }));
vi.mock("@/services/public-apis/cnpj.service", () => ({ lookupCnpj: lookups.cnpj }));
vi.mock("@/services/public-apis/cep.service", () => ({ lookupCep: lookups.cep }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const CNPJ_VALIDO = "11.222.333/0001-81";

function renderForm(props: Partial<Parameters<typeof PartyForm>[0]> = {}) {
  const onSaved = vi.fn();
  const onOpenExisting = vi.fn();
  const onOpenChange = vi.fn();
  const view = renderWithProviders(
    <PartyForm open role="customer" party={null} onOpenChange={onOpenChange} onSaved={onSaved} onOpenExisting={onOpenExisting} {...props} />,
  );
  return { ...view, onSaved, onOpenExisting, onOpenChange };
}

describe("PartyForm (F2-G1, consome F2-B3)", () => {
  beforeEach(() => {
    accessState.options = {};
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    lookups.cnpj.mockReset();
    lookups.cep.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/price-lists") return ok({ items: [{ id: "pl-1", name: "Atacado" }] });
        if (path === "/api/salespeople") return ok({ items: [{ id: "sp-1", name: "Bruno Vendas" }] });
        throw new Error(`GET inesperado ${path}`);
      },
    });
  });

  it("CPF inválido mostra o erro no próprio campo e não envia nada", async () => {
    const user = userEvent.setup();
    renderForm();
    await preencher(user, screen.getByLabelText("Nome"), "Maria Souza");
    await preencher(user, screen.getByLabelText("CPF"), "529.982.247-26");
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    const field = screen.getByLabelText("CPF");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(/CPF inválido/u);
    expect(field).toHaveFocus();
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("CNPJ: a consulta pelo backend preenche nome, fantasia, contato e endereço", async () => {
    const user = userEvent.setup();
    lookups.cnpj.mockResolvedValue({
      cnpj: "11222333000181", razaoSocial: "Padaria Pão Bom Ltda", nomeFantasia: "Pão Bom", email: "contato@paobom.com.br",
      telefone: "(11) 4000-1000", logradouro: "Rua das Flores", numero: "10", bairro: "Centro", municipio: "São Paulo",
      codigoMunicipioIbge: "3550308", uf: "SP", cep: "01001000", provider: "dz23",
    });
    renderForm();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    await preencher(user, screen.getByLabelText("CNPJ"), CNPJ_VALIDO);
    await user.click(screen.getByRole("button", { name: "Buscar dados pelo CNPJ" }));

    await waitFor(() => expect(screen.getByLabelText("Nome")).toHaveValue("Padaria Pão Bom Ltda"));
    expect(lookups.cnpj).toHaveBeenCalledWith("11222333000181");
    expect(screen.getByLabelText("Nome fantasia")).toHaveValue("Pão Bom");
    expect(screen.getByLabelText("E-mail")).toHaveValue("contato@paobom.com.br");
    expect(screen.getByLabelText("Cidade")).toHaveValue("São Paulo");
    expect(screen.getByLabelText("CEP")).toHaveValue("01001-000");
  });

  it("409 de documento duplicado mostra \"Já existe\" e o link para abrir o cadastro", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValue(apiError(409, "PARTY_DOCUMENT_DUPLICATE", "Já existe um cadastro com este CNPJ. Abrir cadastro?", {
      existingId: "22222222-2222-4222-8222-222222222222", existingName: "Padaria Pão Bom Ltda",
    }));
    const { onOpenExisting } = renderForm();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    await preencher(user, screen.getByLabelText("Nome"), "Padaria Pão Bom");
    await preencher(user, screen.getByLabelText("CNPJ"), CNPJ_VALIDO);
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Já existe um cadastro com este documento: Padaria Pão Bom Ltda.");
    await user.click(within(alert).getByRole("button", { name: "Abrir cadastro" }));
    expect(onOpenExisting).toHaveBeenCalledWith("22222222-2222-4222-8222-222222222222");
  });

  it("409 genérico (documento indisponível) não revela nem oferece abrir cadastro", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValue(apiError(409, "PARTY_DOCUMENT_UNAVAILABLE", "Não foi possível usar este documento. Peça a quem administra os cadastros."));
    renderForm();
    await preencher(user, screen.getByLabelText("Nome"), "Maria Souza");
    await preencher(user, screen.getByLabelText("CPF"), "529.982.247-25");
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Não foi possível usar este documento. Peça a quem administra os cadastros.");
    expect(within(alert).queryByRole("button", { name: "Abrir cadastro" })).not.toBeInTheDocument();
    expect(alert).not.toHaveTextContent(/Já existe/u);
  });

  it("fornecedor: salva com o papel do formulário, centavos inteiros, contato de cobrança e chave idempotente", async () => {
    const user = userEvent.setup();
    const saved = makeParty({ id: "33333333-3333-4333-8333-333333333333", roles: ["supplier"], kind: "pj", name: "Distribuidora Sul" });
    mockedApi.post.mockResolvedValue(ok(saved));
    const { onSaved } = renderForm({ role: "supplier" });

    expect(screen.getByRole("dialog", { name: "Novo fornecedor" })).toBeInTheDocument();
    await preencher(user, screen.getByLabelText("Nome"), "Distribuidora Sul");
    await preencher(user, screen.getByLabelText("Limite de crédito (R$)"), "2.500,90");
    await user.click(screen.getByRole("button", { name: "Adicionar contato" }));
    await preencher(user, screen.getByLabelText("Nome do contato 1"), "Ana Financeiro");
    await user.click(screen.getByLabelText("Contato de cobrança (contato 1)"));
    await user.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    const [path, body] = mockedApi.post.mock.calls[0]!;
    expect(path).toBe("/api/parties");
    expect(body).toMatchObject({
      kind: "pj",
      roles: ["supplier"],
      name: "Distribuidora Sul",
      creditLimitCents: 250090,
      contacts: [{ name: "Ana Financeiro", isBilling: true }],
    });
    expect(typeof (body as { idempotencyKey: unknown }).idempotencyKey).toBe("string");
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
  });

  it("CEP preenche o endereço pelo backend", async () => {
    const user = userEvent.setup();
    lookups.cep.mockResolvedValue({ cep: "01001000", street: "Praça da Sé", neighborhood: "Sé", city: "São Paulo", state: "SP", ibgeCode: "3550308", provider: "viacep" });
    renderForm();
    await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
    await preencher(user, screen.getByLabelText("CEP"), "01001-000");
    await user.click(screen.getByRole("button", { name: "Buscar endereço pelo CEP" }));
    await waitFor(() => expect(screen.getByLabelText("Rua")).toHaveValue("Praça da Sé"));
    expect(screen.getByLabelText("Bairro")).toHaveValue("Sé");
    expect(screen.getByLabelText("UF")).toHaveValue("SP");
  });

  it("edição: CPF mascarado fica somente leitura e não volta no PATCH", async () => {
    const user = userEvent.setup();
    const party = makeParty({ document: { kind: "cpf", value: "***.982.247-**", masked: true } });
    mockedApi.patch.mockResolvedValue(ok(party));
    renderForm({ party });
    expect(screen.getByRole("dialog", { name: "Editar Maria Souza" })).toBeInTheDocument();
    expect(screen.getByLabelText("CPF")).toHaveAttribute("readonly");
    await preencher(user, screen.getByLabelText("Nome"), "Maria Souza Lima");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mockedApi.patch).toHaveBeenCalledTimes(1));
    const [path, body] = mockedApi.patch.mock.calls[0]!;
    expect(path).toBe(`/api/parties/${party.id}`);
    expect(body).not.toHaveProperty("document");
    expect(body).toMatchObject({ name: "Maria Souza Lima" });
  });

  it("sem acesso às tabelas de preço e vendedores, os campos dizem isso em vez de quebrar", async () => {
    routeApi(mockedApi, { get: () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso"); } });
    renderForm();
    expect(await screen.findByText(/Sem acesso às tabelas de preço/u)).toBeInTheDocument();
    expect(await screen.findByText(/Sem acesso à lista de vendedores/u)).toBeInTheDocument();
  });

  it("F2-J1: abre com o foco no Nome; digitar e apertar Esc pergunta se descarta (gate de teclado)", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderForm();
    // Espera as listas do formulário (tabelas de preço e vendedores) antes de digitar: nada pendente.
    await screen.findByRole("option", { name: "Atacado" });
    await screen.findByRole("option", { name: "Bruno Vendas" });
    const nome = screen.getByLabelText(/^Nome/u);
    await waitFor(() => expect(nome).toHaveFocus());
    // Cola no campo que já está com o foco (um evento só; tecla por tecla oscila sob a suíte inteira).
    await user.paste("Cliente de teste");
    expect(nome).toHaveValue("Cliente de teste");
    // Esc dentro de um `act` esperado: o pedido de fechar passa pelo bloqueio de navegação do rascunho.
    await act(async () => {
      fireEvent.keyDown(nome, { key: "Escape", code: "Escape" });
    });
    const descartar = await screen.findByRole("alertdialog", { name: "Descartar edições?" });
    expect(descartar).toBeInTheDocument();
    // Esc no aviso volta ao formulário (não reabre o aviso nem fecha o painel).
    await act(async () => {
      fireEvent.keyDown(within(descartar).getByRole("button", { name: "Continuar editando" }), { key: "Escape", code: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog", { name: "Descartar edições?" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Novo cliente" })).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("F2-FIX13 (LGPD): o rascunho no navegador guarda só campos não pessoais — nome, e-mail, telefone e endereço nunca vão para o localStorage", async () => {
    const user = userEvent.setup();
    localStorage.clear();
    const tenant = {
      company: { id: "empresa-1", name: "Empresa", slug: "empresa", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
      workspace: { id: "ws-1", companyId: "empresa-1", name: "ws", slug: "ws" },
      membership: { id: "m-1", userId: "usuario-1", companyId: "empresa-1", workspaceId: "ws-1", role: "owner" },
    } as Tenant;
    const view = renderWithProviders(
      <TenantContext.Provider value={{ tenant, tenants: [tenant], switchTenant: async () => undefined }}>
        <PartyForm open role="customer" party={null} onOpenChange={vi.fn()} onSaved={vi.fn()} onOpenExisting={vi.fn()} />
      </TenantContext.Provider>,
    );
    await preencher(user, screen.getByLabelText("Nome"), "Maria Souza");
    await preencher(user, screen.getByLabelText("E-mail"), "maria@exemplo.test");
    await preencher(user, screen.getByLabelText("Prazo de pagamento (dias)"), "30");
    view.unmount();
    const keys = Object.keys(localStorage).filter((key) => key.startsWith("dz23:draft:"));
    expect(keys).toHaveLength(1);
    const stored = localStorage.getItem(keys[0]!) ?? "";
    expect(JSON.parse(stored).values).toMatchObject({ paymentTermsDays: "30" });
    expect(stored).not.toMatch(/Maria|exemplo|@/u);
    expect(Object.keys(JSON.parse(stored).values).sort()).toEqual(
      ["active", "defaultPriceListId", "defaultSalespersonId", "kind", "paymentTermsDays", "roles", "stateRegistrationUf", "taxpayerIndicator"],
    );
    localStorage.clear();
  });

  it("sem violações de acessibilidade (axe)", async () => {
    renderForm();
    await screen.findByRole("option", { name: "Atacado" });
    await expectNoAxeViolations(screen.getByRole("dialog", { name: "Novo cliente" }));
  });
});
