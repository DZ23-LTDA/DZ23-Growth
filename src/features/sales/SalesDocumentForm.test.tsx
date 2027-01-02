import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeAccess } from "@/test/access";
import { preencher } from "@/test/preencher";
import { lockDrafts, pendingDraftWrites } from "@/features/drafts/draft-storage";
import { storedDrafts } from "@/features/drafts/draft-test-utils";
import type { UseAccessResult } from "@/features/access/useAccess";

import { SalesDocumentForm } from "./SalesDocumentForm";
import { SalesFormScreen } from "./SalesFormScreen";
import { renderSales } from "./test-utils";

const mocks = vi.hoisted(() => ({
  searchCustomers: vi.fn(),
  searchSellableItems: vi.fn(),
  getUnitPrice: vi.fn(),
  listSalespeople: vi.fn(),
  listPriceLists: vi.fn(),
  getSalesSettings: vi.fn(),
  listFinanceCategories: vi.fn(),
  listCostCenters: vi.fn(),
  createSalesDocument: vi.fn(),
  setQuoteStatus: vi.fn(),
  createContract: vi.fn(),
  activateContract: vi.fn(),
  getContract: vi.fn(),
  access: { current: null as unknown as UseAccessResult },
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  searchCustomers: mocks.searchCustomers,
  searchSellableItems: mocks.searchSellableItems,
  getUnitPrice: mocks.getUnitPrice,
  listSalespeople: mocks.listSalespeople,
  listPriceLists: mocks.listPriceLists,
  getSalesSettings: mocks.getSalesSettings,
  listFinanceCategories: mocks.listFinanceCategories,
  listCostCenters: mocks.listCostCenters,
  createSalesDocument: mocks.createSalesDocument,
  setQuoteStatus: mocks.setQuoteStatus,
  createContract: mocks.createContract,
  activateContract: mocks.activateContract,
  getContract: mocks.getContract,
}));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/features/drafts/draft-key-client", async () => ({ fetchDraftKey: (await import("@/features/drafts/draft-test-utils")).serverDraftKey }));

const CLIENTE = { id: "cliente-1", name: "Maria Silva Comércio", defaultPriceListId: "lista-atacado", defaultSalespersonId: "vend-1" };
const ARROZ = { id: "item-arroz", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN", salePriceCents: 2990, costPriceCents: 500, variants: [], type: "produto" };

function savedDocument(overrides: Record<string, unknown> = {}) {
  return {
    id: "doc-1", kind: "venda", number: 7, status: "confirmada", partyId: CLIENTE.id, issueDate: "2026-12-02", items: [],
    discount: { type: "valor", value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: 0, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 0 }, installments: [],
    origin: "manual", ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1", ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mocks.access.current = fakeAccess();
  mocks.searchCustomers.mockResolvedValue([CLIENTE]);
  mocks.searchSellableItems.mockResolvedValue([ARROZ]);
  mocks.getUnitPrice.mockResolvedValue({ unitPriceCents: 1000, source: "lista_item", priceListId: "lista-atacado" });
  mocks.listSalespeople.mockResolvedValue([{ id: "vend-1", name: "Joana Vendas", active: true }]);
  mocks.listPriceLists.mockResolvedValue([{ id: "lista-atacado", name: "Atacado", active: true }]);
  mocks.getSalesSettings.mockResolvedValue({ maxDiscountBp: 1000, defaultValidityDays: 15, defaultInstallments: 1, defaultIntervalDays: 30 });
  mocks.listFinanceCategories.mockResolvedValue([{ id: "cat-1", name: "Vendas de mercadorias" }]);
  mocks.listCostCenters.mockResolvedValue([{ id: "cc-1", name: "Loja" }]);
});

afterEach(() => {
  vi.useRealTimers();
});

async function escolherCliente(user: UserEvent, form: HTMLElement) {
  await preencher(user, within(form).getByLabelText("Cliente *"), "Maria");
  await user.click(await within(form).findByRole("button", { name: /Maria Silva Comércio/u }));
}

async function adicionarArroz(user: UserEvent, form: HTMLElement, quantidade = "3") {
  await user.click(within(form).getByRole("button", { name: "Adicionar item" }));
  await preencher(user, within(form).getByLabelText("Item 1"), "arroz");
  await user.click(await within(form).findByRole("button", { name: /Arroz 5 kg/u }));
  await waitFor(() => expect(within(form).getByLabelText("Preço unitário do item 1")).toHaveValue("10,00"));
  await preencher(user, within(form).getByLabelText("Quantidade do item 1"), quantidade);
}

describe("SalesDocumentForm (F2-G3)", () => {
  it("preço vem da tabela do cliente; trocar de Orçamento para Venda recorrente mantém os itens e mostra a recorrência", async () => {
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="orcamento" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Novo orçamento" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form);
    expect(mocks.getUnitPrice).toHaveBeenCalledWith(expect.objectContaining({ itemId: "item-arroz", partyId: "cliente-1" }));
    expect(within(form).getByText("Preço da tabela Atacado")).toBeInTheDocument();
    expect(within(form).getByLabelText(/^Validade/u)).toBeInTheDocument();

    await user.click(within(form).getByRole("radio", { name: "Venda recorrente" }));
    const recorrente = screen.getByRole("form", { name: "Nova venda recorrente" });
    expect(within(recorrente).getByLabelText("Item 1")).toHaveValue("Arroz 5 kg");
    expect(within(recorrente).getByLabelText("Quantidade do item 1")).toHaveValue("3");
    expect(within(recorrente).getByRole("group", { name: "Recorrência" })).toBeInTheDocument();
    expect(within(recorrente).queryByLabelText(/^Validade/u)).not.toBeInTheDocument();
    await expectNoAxeViolations(recorrente);
  });

  it("totais na tela em centavos; 'Editar parcelas' com 1 centavo faltando bloqueia salvar com 'Faltam R$ 0,01'", async () => {
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "3");
    await preencher(user, within(form).getByLabelText("Desconto do documento"), "1,00");
    const totais = within(form).getByRole("region", { name: "Totais" });
    expect(within(totais).getByText("R$ 30,00")).toBeInTheDocument();
    expect(within(totais).getByTestId("total-documento")).toHaveTextContent("R$ 29,00");
    // R27-D1: o rodapé, junto do botão, diz o mesmo que o resumo.
    expect(within(form).getByText("Cliente paga:", { exact: false })).toHaveTextContent(/^Cliente paga: R\$\s29,00$/u);

    await user.click(within(form).getByRole("radio", { name: "Parcelado" }));
    await preencher(user, within(form).getByLabelText("Número de parcelas"), "2");
    await user.click(within(form).getByRole("button", { name: "Editar parcelas" }));
    expect(within(form).getByLabelText("Valor da parcela 1")).toHaveValue("14,50");
    await preencher(user, within(form).getByLabelText("Valor da parcela 2"), "14,49");
    expect(within(form).getByText("Faltam R$ 0,01 para fechar o total.")).toBeInTheDocument();

    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    expect(mocks.createSalesDocument).not.toHaveBeenCalled();
    expect(within(form).getByLabelText("Valor da parcela 2")).toHaveFocus();
  });

  it("salva a venda em centavos com chave de idempotência e repete a MESMA chave depois de falha de rede", async () => {
    mocks.createSalesDocument
      .mockRejectedValueOnce(new ApiError({ code: "network", message: "Sem conexão." }))
      .mockResolvedValueOnce(savedDocument());
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={onDone} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "2");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Sem conexão.");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(2));
    const [primeiro, chave1] = mocks.createSalesDocument.mock.calls[0]!;
    const [, chave2] = mocks.createSalesDocument.mock.calls[1]!;
    expect(chave1).toBe(chave2);
    expect(chave1).toMatch(/^venda_/u);
    expect(primeiro).toMatchObject({
      kind: "venda", partyId: "cliente-1", salespersonId: "vend-1", priceListId: "lista-atacado",
      items: [{ itemId: "item-arroz", quantity: "2", unitPriceCents: 1000 }],
      installments: [{ number: 1, amountCents: 2000, method: "pix" }],
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ id: "doc-1" }), { andNew: false, send: false }));
    expect(mocks.toast.success).toHaveBeenCalledWith("Venda nº 7 salva.", expect.anything());
  });

  it("clique duplo em Salvar envia um pedido só", async () => {
    let resolve: (value: unknown) => void = () => undefined;
    mocks.createSalesDocument.mockReturnValue(new Promise((done) => { resolve = done; }));
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    await user.dblClick(within(form).getByRole("button", { name: "Salvar" }));
    resolve(savedDocument());
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    expect(mocks.createSalesDocument).toHaveBeenCalledTimes(1);
  });

  it("403 de desconto acima da alçada mostra a mensagem e a próxima ação", async () => {
    mocks.createSalesDocument.mockRejectedValue(new ApiError({
      code: "forbidden", httpStatus: 403, message: "O desconto passa do limite que você pode dar. Peça a quem aprova descontos.",
      details: { serverCode: "SALES_DISCOUNT_APPROVAL_REQUIRED", maxDiscountBp: 1000 },
    }));
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    await user.selectOptions(within(form).getByLabelText("Tipo do desconto"), "percentual");
    await preencher(user, within(form).getByLabelText("Desconto do documento"), "20");
    expect(within(form).getByText(/acima de 10 % precisa de aprovação/u)).toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    const alerta = await within(form).findByRole("alert");
    expect(alerta).toHaveTextContent("O desconto passa do limite que você pode dar.");
    expect(alerta).toHaveTextContent("Peça aprovação a quem aprova descontos (até 10 % você pode dar sozinho).");
  });

  it("409 de crédito mostra em aberto × limite; quem pode aprovar envia overrideCreditLimit", async () => {
    mocks.createSalesDocument
      .mockRejectedValueOnce(new ApiError({
        code: "conflict", httpStatus: 409, message: "Esta venda passa do limite de crédito do cliente.",
        details: { serverCode: "CREDIT_LIMIT_EXCEEDED", openCents: 80000, limitCents: 100000, reason: "limite_excedido" },
      }))
      .mockResolvedValueOnce(savedDocument());
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "3");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    const alerta = await within(form).findByRole("alert");
    expect(alerta).toHaveTextContent("Em aberto: R$ 800,00 · Limite: R$ 1.000,00 · Esta venda: R$ 30,00");
    await waitFor(() => expect(alerta).toHaveFocus());
    await user.click(within(alerta).getByRole("button", { name: "Aprovar mesmo assim" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(2));
    expect(mocks.createSalesDocument.mock.calls[1]![0]).toMatchObject({ overrideCreditLimit: true });
  });

  it("R27: nota que não vai sair: mostra o motivo e o que fazer, e confirmar guarda a ciência; o crédito depois não esquece o total visto", async () => {
    const readinessHash = "a".repeat(64);
    mocks.createSalesDocument
      .mockRejectedValueOnce(new ApiError({
        code: "conflict", httpStatus: 409, message: "Confira o total com o cliente antes de confirmar.",
        details: { serverCode: "SALES_TOTAL_CHANGED", agreedCents: 3000, taxesOnTopCents: 258, totalCents: 3258, readinessHash,
          reasons: [{ code: "FISCAL_FEATURE_NOT_ENABLED", model: null, message: "A emissão de 2027 ainda não está liberada.", nextStep: "Aguarde o aviso." }] },
      }))
      .mockRejectedValueOnce(new ApiError({
        code: "conflict", httpStatus: 409, message: "Esta venda passa do limite de crédito do cliente.",
        details: { serverCode: "CREDIT_LIMIT_EXCEEDED", openCents: 80000, limitCents: 80000, reason: "limite_excedido" },
      }))
      .mockResolvedValueOnce(savedDocument());
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "3");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    const alerta = await within(form).findByRole("alert");
    expect(alerta).toHaveTextContent("A emissão de 2027 ainda não está liberada. Aguarde o aviso.");
    await user.click(within(alerta).getByRole("button", { name: "Confirmar por R$ 32,58 sem emitir a nota" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(2));
    expect(mocks.createSalesDocument.mock.calls[1]![0]).toMatchObject({ expectedTotalCents: 3258, acknowledgeFiscalBlock: { readinessHash } });
    await user.click(await within(form).findByRole("button", { name: "Aprovar mesmo assim" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(3));
    expect(mocks.createSalesDocument.mock.calls[2]![0]).toMatchObject({ overrideCreditLimit: true, expectedTotalCents: 3258, acknowledgeFiscalBlock: { readinessHash } });
  });

  it("sem sales.approve o 409 de crédito não oferece liberar; sem products.edit não mostra custo nem margem", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["sales", "approve"], ["products", "edit"]] });
    mocks.createSalesDocument.mockRejectedValue(new ApiError({
      code: "conflict", httpStatus: 409, message: "O crédito deste cliente está bloqueado.",
      details: { serverCode: "CREDIT_LIMIT_EXCEEDED", openCents: 0, limitCents: null, reason: "credito_bloqueado" },
    }));
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    expect(within(form).queryByText(/Margem/u)).not.toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    const alerta = await within(form).findByRole("alert");
    expect(alerta).toHaveTextContent("O crédito deste cliente está bloqueado.");
    expect(within(alerta).queryByRole("button", { name: "Aprovar mesmo assim" })).not.toBeInTheDocument();
  });

  it("com products.edit mostra custo e margem da linha", async () => {
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    expect(within(form).getByText("Custo R$ 5,00 · Margem 50,0 %")).toBeInTheDocument();
  });

  it("venda recorrente cria o contrato com fim N vezes, mostra a prévia e ativa", async () => {
    mocks.createContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "rascunho", version: "v1" });
    mocks.activateContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "ativo" });
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="recorrente" onDone={onDone} />);
    const form = screen.getByRole("form", { name: "Nova venda recorrente" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    await preencher(user, within(form).getByLabelText("Dia do vencimento"), "10");
    fireEvent.change(within(form).getByLabelText("Início"), { target: { value: "2027-01-01" } });
    await user.click(within(form).getByRole("radio", { name: "Número de vezes" }));
    await preencher(user, within(form).getByLabelText("Quantas cobranças"), "3");
    const previa = within(form).getByRole("list", { name: "Prévia das cobranças" });
    expect(within(previa).getAllByRole("listitem")).toHaveLength(3);
    expect(previa).toHaveTextContent("10/01/2027");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.activateContract).toHaveBeenCalledWith("contrato-1", "v1"));
    const [body, key] = mocks.createContract.mock.calls[0]!;
    expect(key).toMatch(/^contrato_/u);
    expect(body).toMatchObject({ partyId: "cliente-1", billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2027-01-01", end: { mode: "n_vezes", count: 3 } } });
    expect(mocks.createSalesDocument).not.toHaveBeenCalled();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  describe("contrato com imposto por fora (R27-D1)", () => {
    it("antes de ativar, mostra preço, imposto e total por cobrança; confirmar repete só a ativação com o total conferido", async () => {
      mocks.createContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "rascunho", version: "v1" });
      mocks.activateContract.mockReset().mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message: "Confira com o cliente quanto ele vai pagar por cobrança em 01/2027.",
        details: { serverCode: "CONTRACT_TOTAL_CHANGED", competence: "2027-01", agreedCents: 100_000, taxesOnTopCents: 8_610, totalCents: 108_610, fiscalBlock: null } }))
        .mockResolvedValue({ id: "contrato-1", number: 3, status: "ativo", version: "v2" });
      const user = userEvent.setup();
      const onDone = vi.fn();
      renderSales(<SalesDocumentForm initialKind="recorrente" onDone={onDone} />);
      const form = screen.getByRole("form", { name: "Nova venda recorrente" });
      await escolherCliente(user, form);
      await adicionarArroz(user, form, "1");
      await preencher(user, within(form).getByLabelText("Dia do vencimento"), "10");
      fireEvent.change(within(form).getByLabelText("Início"), { target: { value: "2027-01-01" } });
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      const confirmar = await screen.findByRole("button", { name: /^Confirmar por R\$\s1\.086,10$/u });
      expect(screen.getByText("Impostos por fora").nextElementSibling).toHaveTextContent(/86,10/u);
      await user.click(confirmar);
      await waitFor(() => expect(mocks.activateContract).toHaveBeenLastCalledWith("contrato-1", "v1", 108_610));
      await waitFor(() => expect(onDone).toHaveBeenCalled());
      expect(mocks.createContract).toHaveBeenCalledTimes(1);
    });

    it("a nota não vai sair e o total é o combinado: avisa como conferência, sem linha de diferença zero, e confirma pelo mesmo total", async () => {
      mocks.createContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "rascunho", version: "v1" });
      mocks.activateContract.mockReset().mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message: "A nota das cobranças deste contrato não vai sair pelo DZ23 a partir de 01/2027.",
        details: { serverCode: "CONTRACT_TOTAL_CHANGED", competence: "2027-01", agreedCents: 100_000, taxesOnTopCents: 0, totalCents: 100_000, fiscalBlock: { reasons: [] } } }))
        .mockResolvedValue({ id: "contrato-1", number: 3, status: "ativo", version: "v2" });
      const user = userEvent.setup();
      renderSales(<SalesDocumentForm initialKind="recorrente" onDone={vi.fn()} />);
      const form = screen.getByRole("form", { name: "Nova venda recorrente" });
      await escolherCliente(user, form);
      await adicionarArroz(user, form, "1");
      await preencher(user, within(form).getByLabelText("Dia do vencimento"), "10");
      fireEvent.change(within(form).getByLabelText("Início"), { target: { value: "2027-01-01" } });
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      const confirmar = await screen.findByRole("button", { name: /^Confirmar por R\$\s1\.000,00$/u });
      const aviso = confirmar.closest('[role="alert"]')!;
      expect(within(aviso as HTMLElement).getAllByRole("term").map((term) => term.textContent)).toEqual(["Preço combinado", "Cliente paga"]);
      expect(aviso).toHaveClass("border-warning/40");
      expect(aviso).not.toHaveClass("text-danger");
      await user.click(confirmar);
      await waitFor(() => expect(mocks.activateContract).toHaveBeenLastCalledWith("contrato-1", "v1", 100_000));
    });
  });

  describe("R27: mercadoria e serviço na mesma venda", () => {
    const INSTALACAO = { id: "item-instalacao", name: "Instalação", sku: "INS-1", unit: "UN", salePriceCents: 5000, costPriceCents: 0, variants: [], type: "servico" };
    const MISTA = { code: "SALE_MIXED_ITEMS", model: null, message: "Aqui há mercadoria e serviço juntos.", nextStep: "Faça duas vendas." };
    const recusa = () => new ApiError({ code: "validation", httpStatus: 422, message: "Aqui há mercadoria e serviço juntos. Faça duas vendas.", details: { serverCode: "SALES_TAX_UNKNOWN", reasons: [MISTA] } });

    async function mista(user: UserEvent) {
      mocks.searchSellableItems.mockResolvedValue([ARROZ, INSTALACAO]);
      const form = screen.getByRole("form", { name: "Nova venda" });
      await escolherCliente(user, form);
      await adicionarArroz(user, form, "2");
      await user.click(within(form).getByRole("button", { name: "Adicionar item" }));
      await preencher(user, within(form).getByLabelText("Item 2"), "instala");
      await user.click(await within(form).findByRole("button", { name: /Instalação/u }));
      await waitFor(() => expect(within(form).getByLabelText("Preço unitário do item 2")).toHaveValue("10,00"));
      return form;
    }

    it("o botão separa: salva a da mercadoria e abre a do serviço com o mesmo cliente", async () => {
      mocks.createSalesDocument.mockReset().mockRejectedValueOnce(recusa()).mockResolvedValue(savedDocument());
      const onDone = vi.fn();
      const user = userEvent.setup();
      renderSales(<SalesDocumentForm initialKind="venda" onDone={onDone} />);
      const form = await mista(user);
      await preencher(user, within(form).getByLabelText("Frete"), "15,00");
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      await user.click(await screen.findByRole("button", { name: "Separar em duas vendas" }));
      expect(screen.queryByRole("button", { name: "Separar em duas vendas" })).toBeNull();
      expect(within(form).queryByLabelText("Item 2")).toBeNull();
      expect(screen.getByText(/ficou só com a mercadoria/u)).toBeInTheDocument();
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(2));
      expect(mocks.createSalesDocument.mock.calls[1]![0]).toMatchObject({ partyId: "cliente-1", freightCents: 1500, items: [{ itemId: "item-arroz", quantity: "2" }] });

      await waitFor(() => expect(within(screen.getByRole("form", { name: "Nova venda" })).getByLabelText("Item 1")).toHaveValue("Instalação"));
      expect(onDone).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ andNew: true }));
      const segunda = screen.getByRole("form", { name: "Nova venda" });
      expect(screen.queryByText(/ficou só com a mercadoria/u)).toBeNull();
      await user.click(within(segunda).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(3));
      const ultima = mocks.createSalesDocument.mock.calls[2]![0];
      expect(ultima).toMatchObject({ partyId: "cliente-1", items: [{ itemId: "item-instalacao" }] });
      expect(ultima.freightCents ?? 0).toBe(0);
      expect(onDone).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ andNew: false }));
    });

    it("juntar de novo devolve o serviço à venda", async () => {
      mocks.createSalesDocument.mockReset().mockRejectedValue(recusa());
      const user = userEvent.setup();
      renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
      const form = await mista(user);
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      await user.click(await screen.findByRole("button", { name: "Separar em duas vendas" }));
      await user.click(screen.getByRole("button", { name: "Juntar de novo" }));
      expect(within(form).getByLabelText("Item 2")).toHaveValue("Instalação");
    });

    it("com desconto em reais no total, só orienta: o DZ23 não adivinha quanto fica em cada venda", async () => {
      mocks.createSalesDocument.mockReset().mockRejectedValue(recusa());
      const user = userEvent.setup();
      renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
      const form = await mista(user);
      await preencher(user, within(form).getByLabelText("Desconto do documento"), "1,00");
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      expect(await screen.findByText(/Faça duas vendas/u)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Separar em duas vendas" })).toBeNull();
    });
  });

  it("R27: cliente que o cadastro não diz se é órgão público: mostra a pergunta e o caminho até o cadastro, sem perder a venda", async () => {
    mocks.createSalesDocument.mockReset().mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "O cadastro deste cliente não diz se ele é particular ou órgão público.", details: { serverCode: "PUBLIC_BUYER_UNCONFIRMED", reasons: [] } }));
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    const aviso = await screen.findByText(/não diz se ele é particular ou órgão público/u);
    expect(aviso).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Abrir o cadastro do cliente/u })).toHaveAttribute("href", expect.stringMatching(/^\/dashboard\/contatos\?registro=.+/u));
    expect(within(form).getByRole("button", { name: "Salvar" })).toBeEnabled();
  });

  describe("preço cadastrado sem os impostos (R27-D1)", () => {
    it.each([["recorrente", "Nova venda recorrente", "Valor de cada cobrança, sem os impostos por fora"], ["venda", "Nova venda", "Total sem os impostos por fora"]] as const)(
      "%s: antes de o servidor calcular, o valor da tela diz que está sem os impostos", async (kind, name, label) => {
        mocks.getSalesSettings.mockResolvedValue({ maxDiscountBp: 1000, defaultValidityDays: 15, known: true, priceTaxMode: "sem" });
        renderSales(<SalesDocumentForm initialKind={kind} onDone={vi.fn()} />);
        const form = screen.getByRole("form", { name });
        expect(await within(form).findByText(label)).toBeInTheDocument();
        expect(within(form).getByText(/Os impostos entram antes de você confirmar\./u)).toBeInTheDocument();
      });

    it("no padrão, os nomes são os de sempre", async () => {
      renderSales(<SalesDocumentForm initialKind="recorrente" onDone={vi.fn()} />);
      const form = screen.getByRole("form", { name: "Nova venda recorrente" });
      await waitFor(() => expect(mocks.getSalesSettings).toHaveBeenCalled());
      expect(within(form).getByText("Cliente paga em cada cobrança")).toBeInTheDocument();
      expect(within(form).queryByText(/impostos por fora|Os impostos entram/u)).toBeNull();
    });
  });

  describe("contrato que mudou entre criar e ativar (FIX-REV-D)", () => {
    const CHANGED = () => new ApiError({ code: "conflict", httpStatus: 409, message: "Este contrato mudou depois que você abriu a tela.", details: { serverCode: "CONTRACT_CHANGED" } });
    async function preencherRecorrente(user: UserEvent, onDone: () => void) {
      mocks.createContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "rascunho", version: "v1" });
      mocks.activateContract.mockRejectedValueOnce(CHANGED());
      renderSales(<SalesDocumentForm initialKind="recorrente" onDone={onDone} />);
      const form = screen.getByRole("form", { name: "Nova venda recorrente" });
      await escolherCliente(user, form);
      await adicionarArroz(user, form, "1");
      await preencher(user, within(form).getByLabelText("Dia do vencimento"), "10");
      fireEvent.change(within(form).getByLabelText("Início"), { target: { value: "2027-01-01" } });
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      return form;
    }

    it("não ativa às cegas: mostra o valor atual e só ativa no segundo Salvar, com a versão nova", async () => {
      mocks.getContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "rascunho", version: "v2", amountCents: 7700 });
      mocks.activateContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "ativo", version: "v3" });
      const onDone = vi.fn();
      const user = userEvent.setup();
      const form = await preencherRecorrente(user, onDone);
      expect(await within(form).findByRole("alert")).toHaveTextContent(/cada cobrança vale R\$\s77,00/u);
      expect(onDone).not.toHaveBeenCalled();
      expect(mocks.activateContract).toHaveBeenCalledTimes(1);
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(onDone).toHaveBeenCalled());
      expect(mocks.activateContract).toHaveBeenLastCalledWith("contrato-1", "v2");
      expect(mocks.createContract).toHaveBeenCalledTimes(1);
    });

    it("se já está ativo, conclui sem erro e sem ativar de novo", async () => {
      mocks.getContract.mockResolvedValue({ id: "contrato-1", number: 3, status: "ativo", version: "v2", amountCents: 7700 });
      const onDone = vi.fn();
      await preencherRecorrente(userEvent.setup(), onDone);
      await waitFor(() => expect(onDone).toHaveBeenCalled());
      expect(mocks.activateContract).toHaveBeenCalledTimes(1);
    });
  });

  it("orçamento 'Salvar e enviar' grava e marca como enviado", async () => {
    mocks.createSalesDocument.mockResolvedValue(savedDocument({ kind: "orcamento", status: "rascunho", number: 12 }));
    mocks.setQuoteStatus.mockResolvedValue(savedDocument({ kind: "orcamento", status: "enviado", number: 12 }));
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="orcamento" onDone={onDone} />);
    const form = screen.getByRole("form", { name: "Novo orçamento" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    await user.click(within(form).getByRole("button", { name: "Salvar e enviar" }));
    await waitFor(() => expect(mocks.setQuoteStatus).toHaveBeenCalledWith("doc-1", "enviado", "v1"));
    expect(mocks.createSalesDocument.mock.calls[0]![0]).toMatchObject({ kind: "orcamento", validUntil: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) });
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ status: "enviado" }), { andNew: false, send: true }));
  });

  it("o rascunho volta depois de remontar a tela", async () => {
    const user = userEvent.setup();
    const first = renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await preencher(user, within(form).getByLabelText("Observações"), "Entregar na loja 2");
    first.unmount();
    // No navegador, só cifrado; recarregar a página tira da memória o que estava aberto.
    await vi.waitFor(() => expect(pendingDraftWrites()).toBe(0));
    expect(storedDrafts().map(([key]) => key.includes("vendas:novo"))).toEqual([true]);
    expect(storedDrafts()[0]![1]).not.toMatch(/Entregar na loja 2|Maria/u);
    lockDrafts();

    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const again = screen.getByRole("form", { name: "Nova venda" });
    expect(await within(again).findByText(/Recuperamos o que você estava preenchendo/u)).toBeInTheDocument();
    expect(within(again).getByLabelText("Observações")).toHaveValue("Entregar na loja 2");
    expect(within(again).getByText("Maria Silva Comércio")).toBeInTheDocument();
  });
});

describe("SalesFormScreen (F2-G3)", () => {
  it("?novo=orcamento abre já no modo orçamento; ?novo=contrato em venda recorrente", () => {
    const first = renderSales(<SalesFormScreen />, "/dashboard/vendas/novo?novo=orcamento");
    expect(screen.getByRole("heading", { level: 1, name: "Novo orçamento" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Orçamento" })).toBeChecked();
    first.unmount();
    renderSales(<SalesFormScreen />, "/dashboard/vendas/novo?novo=contrato");
    expect(screen.getByRole("radio", { name: "Venda recorrente" })).toBeChecked();
  });

  it("sem sales.create mostra que o perfil não permite, sem formulário", () => {
    mocks.access.current = fakeAccess({ denyActions: [["sales", "create"], ["contracts", "create"]] });
    renderSales(<SalesFormScreen />, "/dashboard/vendas/novo?novo=venda");
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(screen.getByText(/Seu perfil não permite criar vendas/u)).toBeInTheDocument();
  });

  it("390 px: itens em cartões (lista), sem tabela larga", async () => {
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />);
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form, "1");
    expect(within(form).getByRole("list", { name: "Itens" })).toBeInTheDocument();
    expect(within(form).queryByRole("table")).not.toBeInTheDocument();
    await expectNoAxeViolations(form);
  });
});
