import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";
import type { FakeAccessOptions } from "@/test/access";

import { PartyForm } from "./PartyForm";
import { TenantContext } from "@/contexts/tenant-context";
import { loadDraft } from "@/features/drafts/draft-storage";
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

  it("R27 (P9): pelo CNPJ de uma prefeitura, o tipo de comprador vem da natureza jurídica e vai na gravação", async () => {
    const user = userEvent.setup();
    lookups.cnpj.mockResolvedValue({ cnpj: "11222333000181", razaoSocial: "Município SINTETICO", naturezaJuridica: "Município", uf: "SP", provider: "dz23" });
    mockedApi.post.mockResolvedValue(ok(makeParty({ kind: "pj" })));
    renderForm();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    await preencher(user, screen.getByLabelText("CNPJ"), CNPJ_VALIDO);
    await user.click(screen.getByRole("button", { name: "Buscar dados pelo CNPJ" }));
    await waitFor(() => expect(screen.getByLabelText("Tipo de comprador")).toHaveValue("municipio"));
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalled());
    expect(mockedApi.post.mock.calls[0]![1]).toMatchObject({ kind: "pj", buyerType: "municipio" });
  });

  it("R27 (P9): a busca por CNPJ nunca troca o tipo que a pessoa escolheu", async () => {
    const user = userEvent.setup();
    lookups.cnpj.mockResolvedValue({ cnpj: "11222333000181", razaoSocial: "Município SINTETICO", naturezaJuridica: "Município", uf: "SP", provider: "dz23" });
    renderForm();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    await user.selectOptions(screen.getByLabelText("Tipo de comprador"), "consorcio_publico");
    await preencher(user, screen.getByLabelText("CNPJ"), CNPJ_VALIDO);
    await user.click(screen.getByRole("button", { name: "Buscar dados pelo CNPJ" }));
    await waitFor(() => expect(screen.getByLabelText("Nome")).toHaveValue("Município SINTETICO"));
    expect(screen.getByLabelText("Tipo de comprador")).toHaveValue("consorcio_publico");
  });

  it("R27 (P9): nome que lembra órgão público pergunta o tipo; respondido, a pergunta sai. Pessoa física não tem o campo", async () => {
    const user = userEvent.setup();
    const { container } = renderForm();
    expect(screen.queryByLabelText("Tipo de comprador")).toBeNull();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    const campo = screen.getByLabelText("Tipo de comprador");
    expect(campo).not.toHaveAccessibleDescription(/órgão público\?/u);
    await preencher(user, screen.getByLabelText("Nome"), "Prefeitura Municipal SINTETICO");
    expect(screen.getByLabelText("Nome")).toHaveAccessibleDescription(/tipo de comprador/u);
    expect(campo).toHaveAccessibleDescription(/É um órgão público\?.*CBS e IBS/u);
    await expectNoAxeViolations(container);
    await user.selectOptions(campo, "particular");
    expect(screen.getByLabelText("Nome")).not.toHaveAccessibleDescription(/tipo de comprador/u);
    expect(campo).not.toHaveAccessibleDescription(/É um órgão público\?/u);
  });

  it("R27 (P9): a recusa do servidor no tipo de comprador aparece no campo, com o foco", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValue(apiError(400, "PARTY_INVALID", "Tipo de comprador inválido.", { field: "buyerType" }));
    renderForm();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    await preencher(user, screen.getByLabelText("Nome"), "Empresa SINTETICO Ltda");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(screen.getByLabelText("Tipo de comprador")).toHaveFocus());
    expect(screen.getByLabelText("Tipo de comprador")).toHaveAccessibleDescription(/Tipo de comprador inválido/u);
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

  it("FIX-O13 (3): cadastro à mão tem o município (código IBGE, da tabela oficial) que a nota exige, e ele vai no POST", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValue(ok(makeParty({ kind: "pj" })));
    renderForm();
    await user.click(screen.getByRole("radio", { name: "Empresa" }));
    await preencher(user, screen.getByLabelText("Nome"), "Cliente Manual SINTETICO");
    await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
    await preencher(user, screen.getByLabelText("Rua"), "Rua Sem CEP");
    await preencher(user, screen.getByLabelText("Cidade"), "São Paulo");
    await user.selectOptions(screen.getByLabelText("UF"), "SP");
    await preencher(user, screen.getByLabelText("Município (código IBGE)"), "3550308");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    const body = mockedApi.post.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ addresses: [{ street: "Rua Sem CEP", city: "São Paulo", state: "SP", cityIbge: "3550308" }] });
  });

  it("FIX-O13 (3): o CEP preenche o município IBGE no campo; código fora de 7 dígitos é barrado no campo antes de enviar", async () => {
    const user = userEvent.setup();
    lookups.cep.mockResolvedValue({ cep: "01001000", street: "Praça da Sé", neighborhood: "Sé", city: "São Paulo", state: "SP", ibgeCode: "3550308", provider: "viacep" });
    renderForm();
    await preencher(user, screen.getByLabelText("Nome"), "Maria Souza");
    await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
    await preencher(user, screen.getByLabelText("CEP"), "01001-000");
    await user.click(screen.getByRole("button", { name: "Buscar endereço pelo CEP" }));
    await waitFor(() => expect(screen.getByLabelText("Município (código IBGE)")).toHaveValue("3550308"));
    await preencher(user, screen.getByLabelText("Município (código IBGE)"), "355030");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    const field = screen.getByLabelText("Município (código IBGE)");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(/7 dígitos/u);
    expect(mockedApi.post).not.toHaveBeenCalled();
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
    const draft = loadDraft<Record<string, unknown>>({ tenantId: "ws-1", companyId: "empresa-1", userId: "usuario-1" }, "parties:novo:customer");
    const stored = JSON.stringify(draft);
    expect(draft?.values).toMatchObject({ paymentTermsDays: "30" });
    expect(stored).not.toMatch(/Maria|exemplo|@/u);
    expect(Object.keys(draft!.values).sort()).toEqual(
      ["active", "defaultPriceListId", "defaultSalespersonId", "kind", "paymentTermsDays", "roles", "stateRegistrationUf", "taxpayerIndicator"],
    );
    localStorage.clear();
  });

  describe("pessoa no exterior (ONB-T16)", () => {
    const COUNTRIES = [{ code: "2496", description: "ESTADOS UNIDOS" }, { code: "1058", description: "BRASIL" }];
    beforeEach(() => {
      routeApi(mockedApi, {
        get: (path, arg) => {
          if (path === "/api/price-lists") return ok({ items: [] });
          if (path === "/api/salespeople") return ok({ items: [] });
          if (path === "/api/lookups/fiscal-codes") {
            const term = String((arg as { query: { q: string } }).query.q).toLowerCase();
            return ok({ items: COUNTRIES.filter((item) => item.code.includes(term) || item.description.toLowerCase().includes(term)) });
          }
          throw new Error(`GET inesperado ${path}`);
        },
      });
    });

    it("pessoa física e empresa, com endereço no Brasil, não veem NIF, motivo, país nem código do Banco Central", async () => {
      const user = userEvent.setup();
      renderForm();
      await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
      expect(screen.queryByLabelText("NIF (identificação fiscal no exterior)")).toBeNull();
      expect(screen.queryByLabelText("Motivo de não ter o NIF")).toBeNull();
      expect(screen.queryByLabelText("País (sigla de 2 letras)")).toBeNull();
      expect(screen.queryByLabelText("País (Banco Central)")).toBeNull();
      await user.click(screen.getByRole("radio", { name: "Empresa" }));
      expect(screen.queryByLabelText("NIF (identificação fiscal no exterior)")).toBeNull();
    });

    it("estrangeiro: NIF ou motivo (nunca os dois), país do endereço escolhido na tabela do Banco Central e tudo vai no POST", async () => {
      const user = userEvent.setup();
      mockedApi.post.mockResolvedValue(ok(makeParty({ kind: "estrangeiro" })));
      renderForm();
      await user.click(screen.getByRole("radio", { name: "Estrangeiro" }));
      await preencher(user, screen.getByLabelText("Nome"), "Acme Inc");
      const nif = screen.getByLabelText("NIF (identificação fiscal no exterior)");
      const motivo = screen.getByLabelText("Motivo de não ter o NIF");
      expect(nif).toHaveAttribute("maxlength", "40");
      expect(within(motivo).getAllByRole("option").map((option) => option.textContent)).toEqual([
        "Tenho o NIF", "Não informado na nota de origem", "Dispensado do NIF", "Não exigência do NIF",
      ]);
      await preencher(user, nif, "US-123.45/6");
      // Escolher um motivo troca o NIF: o campo esvazia e fica desligado.
      await user.selectOptions(motivo, "1");
      expect(nif).toHaveValue("");
      expect(nif).toBeDisabled();
      await user.selectOptions(motivo, "");
      expect(nif).toBeEnabled();
      await preencher(user, nif, "US-123.45/6");

      await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
      await preencher(user, screen.getByLabelText("País (sigla de 2 letras)"), "us");
      await preencher(user, screen.getByLabelText("País (Banco Central)"), "estados");
      await user.click(await screen.findByRole("button", { name: /2496.*ESTADOS UNIDOS/u }));
      expect(screen.getByLabelText("País (Banco Central)")).toHaveValue("2496");
      await preencher(user, screen.getByLabelText("Rua"), "5th Avenue");
      await user.click(screen.getByRole("button", { name: "Salvar" }));

      await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
      const body = mockedApi.post.mock.calls[0]![1] as Record<string, unknown>;
      expect(body).toMatchObject({ kind: "estrangeiro", foreignTaxId: "US-123.45/6", addresses: [{ street: "5th Avenue", country: "US", countryBacen: "2496" }] });
      expect(body).not.toHaveProperty("foreignTaxIdAbsenceReason");
      expect(body).not.toHaveProperty("document");
    });

    it("estrangeiro sem NIF: o motivo escolhido vai no lugar do NIF", async () => {
      const user = userEvent.setup();
      mockedApi.post.mockResolvedValue(ok(makeParty({ kind: "estrangeiro" })));
      renderForm();
      await user.click(screen.getByRole("radio", { name: "Estrangeiro" }));
      await preencher(user, screen.getByLabelText("Nome"), "Acme Inc");
      await user.selectOptions(screen.getByLabelText("Motivo de não ter o NIF"), "2");
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
      const body = mockedApi.post.mock.calls[0]![1] as Record<string, unknown>;
      expect(body).toMatchObject({ kind: "estrangeiro", foreignTaxIdAbsenceReason: "2" });
      expect(body).not.toHaveProperty("foreignTaxId");
    });

    it("edição de estrangeiro traz o motivo, o país e o código do Banco Central já preenchidos", () => {
      renderForm({
        party: makeParty({
          kind: "estrangeiro", document: undefined, name: "Acme Inc", foreignTaxIdAbsenceReason: "0",
          addresses: [{ id: "a1", kind: "principal", street: "5th Avenue", country: "US", countryBacen: "2496" }],
        }),
      });
      expect(screen.getByLabelText("Motivo de não ter o NIF")).toHaveValue("0");
      expect(screen.getByLabelText("NIF (identificação fiscal no exterior)")).toBeDisabled();
      expect(screen.getByLabelText("País (sigla de 2 letras)")).toHaveValue("US");
      expect(screen.getByLabelText("País (Banco Central)")).toHaveValue("2496");
    });

    it("formato do país e do código do Banco Central é conferido no campo antes de enviar", async () => {
      const user = userEvent.setup();
      renderForm();
      await user.click(screen.getByRole("radio", { name: "Estrangeiro" }));
      await preencher(user, screen.getByLabelText("Nome"), "Acme Inc");
      await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
      await preencher(user, screen.getByLabelText("Rua"), "5th Avenue");
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      const country = screen.getByLabelText("País (sigla de 2 letras)");
      expect(country).toHaveAttribute("aria-invalid", "true");
      expect(country).toHaveAccessibleDescription(/Informe o país do endereço \(sigla de 2 letras, como US\)\./u);
      expect(country).toHaveFocus();
      expect(mockedApi.post).not.toHaveBeenCalled();
    });

    it("PARTY_INVALID aponta o campo pelo details.field: NIF, motivo e o país do endereço", async () => {
      const user = userEvent.setup();
      renderForm({
        party: makeParty({ kind: "estrangeiro", document: undefined, name: "Acme Inc", foreignTaxId: "US-1", addresses: [{ id: "a1", kind: "principal", street: "5th Avenue", country: "US", countryBacen: "1058" }] }),
      });
      mockedApi.patch.mockRejectedValueOnce(apiError(400, "PARTY_INVALID", "NIF do estrangeiro: até 40 letras, dígitos, ponto, dois-pontos, barra, hífen ou espaço.", { field: "foreignTaxId" }));
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      const nif = screen.getByLabelText("NIF (identificação fiscal no exterior)");
      await waitFor(() => expect(nif).toHaveAttribute("aria-invalid", "true"));
      expect(nif).toHaveAccessibleDescription(/NIF do estrangeiro: até 40 letras/u);
      expect(nif).toHaveFocus();

      mockedApi.patch.mockRejectedValueOnce(apiError(400, "PARTY_INVALID", "O código do país do Banco Central não bate com o país do endereço (1058 é o Brasil).", { field: "addresses[0].countryBacen" }));
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      const bacen = screen.getByLabelText("País (Banco Central)");
      await waitFor(() => expect(bacen).toHaveAttribute("aria-invalid", "true"));
      expect(bacen).toHaveAccessibleDescription(/não bate com o país do endereço/u);
      expect(bacen).toHaveFocus();
      expect(screen.queryByRole("alert")).toBeNull();

      mockedApi.patch.mockRejectedValueOnce(apiError(400, "PARTY_INVALID", "Informe o NIF ou o motivo de não ter, não os dois.", { field: "foreignTaxIdAbsenceReason" }));
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      const reason = screen.getByLabelText("Motivo de não ter o NIF");
      await waitFor(() => expect(reason).toHaveAttribute("aria-invalid", "true"));
      expect(reason).toHaveFocus();
    });

    it("PARTY_INVALID de outro campo continua no aviso geral", async () => {
      const user = userEvent.setup();
      renderForm({ party: makeParty() });
      mockedApi.patch.mockRejectedValueOnce(apiError(400, "PARTY_INVALID", "Prazo de pagamento entre 0 e 3650 dias.", { field: "paymentTermsDays" }));
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Prazo de pagamento entre 0 e 3650 dias.");
    });

    it("sem violações de acessibilidade com os campos do exterior (axe)", async () => {
      const user = userEvent.setup();
      renderForm();
      await user.click(screen.getByRole("radio", { name: "Estrangeiro" }));
      await user.click(screen.getByRole("button", { name: "Adicionar endereço" }));
      await expectNoAxeViolations(screen.getByRole("dialog", { name: "Novo cliente" }));
    });
  });
  it("sem violações de acessibilidade (axe)", async () => {
    renderForm();
    await screen.findByRole("option", { name: "Atacado" });
    await expectNoAxeViolations(screen.getByRole("dialog", { name: "Novo cliente" }));
  });
});
