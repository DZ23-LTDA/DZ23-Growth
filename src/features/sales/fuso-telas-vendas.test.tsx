import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";
import { preencher } from "@/test/preencher";
import type { UseAccessResult } from "@/features/access/useAccess";
import { CompanySettingsApiClient } from "@/services/company-settings.service";

import { SalesDocumentForm } from "./SalesDocumentForm";
import { renderSales } from "./test-utils";

/*
 * FUSO-TELAS: a venda feita perto da meia-noite fora de Brasília leva o dia da EMPRESA. Instantes de 10/12/2026 (UTC):
 *   Noronha (UTC−2): 01:30Z = 09/12 23:30 e 02:30Z = 10/12 00:30   |   São Paulo (UTC−3): 02:30Z e 03:30Z
 *   Manaus (UTC−4): 03:30Z e 04:30Z                                |   Rio Branco (UTC−5): 04:30Z e 05:30Z
 * O relógio é controlado (só o `Date`); o computador da pessoa pode estar em outro fuso. Dados SINTETICO.
 */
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
}));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const CLIENTE = { id: "cliente-1", name: "Maria SINTETICO Comércio", defaultPriceListId: "lista-atacado", defaultSalespersonId: "vend-1" };
const ARROZ = { id: "item-arroz", name: "Arroz SINTETICO 5 kg", sku: "ARZ-5", unit: "UN", salePriceCents: 2990, costPriceCents: 500, variants: [], type: "produto" };

const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

function savedDocument() {
  return {
    id: "doc-1", kind: "venda", number: 7, status: "confirmada", partyId: CLIENTE.id, issueDate: "2026-12-09", items: [],
    discount: { type: "valor", value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: 0, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 0 }, installments: [],
    origin: "manual", ownerId: "u", isDemo: false, createdAt: "", updatedAt: "",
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
  mocks.createSalesDocument.mockResolvedValue(savedDocument());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Só o `Date` é controlado: o resto (userEvent, consultas) segue em tempo real. */
function relogio(iso: string) {
  vi.useFakeTimers({ now: new Date(iso), toFake: ["Date"] });
}

async function escolherCliente(user: UserEvent, form: HTMLElement) {
  await preencher(user, within(form).getByLabelText("Cliente *"), "Maria");
  await user.click(await within(form).findByRole("button", { name: /Maria SINTETICO Comércio/u }));
}

async function adicionarArroz(user: UserEvent, form: HTMLElement) {
  await user.click(within(form).getByRole("button", { name: "Adicionar item" }));
  await preencher(user, within(form).getByLabelText("Item 1"), "arroz");
  await user.click(await within(form).findByRole("button", { name: /Arroz SINTETICO 5 kg/u }));
  await waitFor(() => expect(within(form).getByLabelText("Preço unitário do item 1")).toHaveValue("10,00"));
}

const campoData = (form: HTMLElement) => within(form).getByLabelText("Data *") as HTMLInputElement;

describe("Vendas: o dia da venda é o da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: o campo "Data" mostra 09/12 às 23h30 e 10/12 depois da meia-noite da empresa`, () => {
      relogio(antes);
      const primeira = renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: zone });
      expect(campoData(screen.getByRole("form", { name: "Nova venda" })).value).toBe("2026-12-09");
      primeira.unmount();

      relogio(depois);
      renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: zone });
      expect(campoData(screen.getByRole("form", { name: "Nova venda" })).value).toBe("2026-12-10");
    });
  }

  it("Manaus 23h30 com o computador na Nova Zelândia: a venda sai SEM a data (o servidor usa o dia da empresa) e a parcela vence no dia 09", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      relogio("2026-12-10T03:30:00Z");
      expect(new Date().getDate()).toBe(10);
      const user = userEvent.setup();
      renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
      const form = screen.getByRole("form", { name: "Nova venda" });
      expect(campoData(form).value).toBe("2026-12-09");
      await escolherCliente(user, form);
      await adicionarArroz(user, form);
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(1));
      const corpo = mocks.createSalesDocument.mock.calls[0]![0] as Record<string, unknown>;
      expect(corpo).not.toHaveProperty("issueDate");
      expect(corpo).toMatchObject({ kind: "venda", partyId: "cliente-1", installments: [{ number: 1, amountCents: 1000, dueDate: "2026-12-09" }] });
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("a pessoa que escolhe outro dia manda o dia escolhido", async () => {
    relogio("2026-12-10T03:30:00Z");
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form);
    fireEvent.change(campoData(form), { target: { value: "2026-12-01" } });
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(1));
    expect(mocks.createSalesDocument.mock.calls[0]![0]).toMatchObject({ issueDate: "2026-12-01" });
  });

  it("tela aberta desde ontem: virou o dia da empresa, a data não mexida acompanha e a venda sai com o dia novo", async () => {
    relogio("2026-12-10T03:30:00Z"); // Manaus 23h30 de 09/12
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
    const form = screen.getByRole("form", { name: "Nova venda" });
    await escolherCliente(user, form);
    await adicionarArroz(user, form);
    expect(campoData(form).value).toBe("2026-12-09");

    // o dia vira (00h30 em Manaus) e o temporizador da aba ainda não rodou: a pessoa clica em Salvar
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(1));
    const corpo = mocks.createSalesDocument.mock.calls[0]![0] as Record<string, unknown>;
    expect(corpo).not.toHaveProperty("issueDate");
    expect(corpo).toMatchObject({ installments: [{ dueDate: "2026-12-10" }] });
  });

  it("FIX-F6-FINAL (P-F6-05): rascunho de ontem — a venda não sai antes de a pessoa escolher; \"Usar hoje\" leva a data e o vencimento, \"Manter\" manda a data antiga", async () => {
    for (const escolha of ["hoje", "manter"] as const) {
      window.localStorage.clear();
      mocks.createSalesDocument.mockClear();
      relogio("2026-12-10T03:30:00Z"); // Manaus 23h30 de 09/12
      const user = userEvent.setup();
      const first = renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
      const before = screen.getByRole("form", { name: "Nova venda" });
      await escolherCliente(user, before);
      await adicionarArroz(user, before);
      first.unmount();

      relogio("2026-12-10T13:00:00Z");
      const second = renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
      const form = screen.getByRole("form", { name: "Nova venda" });
      const group = within(form).getByRole("group", { name: "Data do rascunho" });
      expect(campoData(form).value).toBe("2026-12-09");
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      expect(mocks.createSalesDocument).not.toHaveBeenCalled();
      await user.click(within(group).getByRole("button", { name: escolha === "hoje" ? "Usar hoje, 10/12/2026" : "Manter 09/12/2026" }));
      await user.click(within(form).getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(1));
      const corpo = mocks.createSalesDocument.mock.calls[0]![0] as Record<string, unknown>;
      if (escolha === "hoje") expect(corpo).not.toHaveProperty("issueDate");
      else expect(corpo).toMatchObject({ issueDate: "2026-12-09" });
      expect(corpo).toMatchObject({ installments: [{ dueDate: escolha === "hoje" ? "2026-12-10" : "2026-12-09" }] });
      second.unmount();
    }
  });

  it("voltar para a aba depois da meia-noite atualiza a data que a pessoa não mexeu", async () => {
    relogio("2026-12-10T03:30:00Z");
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
    const form = screen.getByRole("form", { name: "Nova venda" });
    expect(campoData(form).value).toBe("2026-12-09");
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(campoData(form).value).toBe("2026-12-10"));
  });

  it("a data que a pessoa escolheu não é trocada na virada do dia", async () => {
    relogio("2026-12-10T03:30:00Z");
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: "America/Manaus" });
    const form = screen.getByRole("form", { name: "Nova venda" });
    fireEvent.change(campoData(form), { target: { value: "2026-12-03" } });
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(campoData(form).value).toBe("2026-12-03");
  });

  it("fuso da empresa com erro: nenhuma data sugerida, aviso na tela, Salvar recusa até a pessoa escolher o dia", async () => {
    relogio("2026-12-10T03:30:00Z");
    vi.spyOn(CompanySettingsApiClient, "get").mockRejectedValue(new Error("sem rede"));
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: null });
    const form = screen.getByRole("form", { name: "Nova venda" });
    expect(await within(form).findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(campoData(form).value).toBe("");
    await escolherCliente(user, form);
    await adicionarArroz(user, form);
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    expect(mocks.createSalesDocument).not.toHaveBeenCalled();
    expect(within(form).getByText("Data no formato dd/mm/aaaa.")).toBeInTheDocument();

    fireEvent.change(campoData(form), { target: { value: "2026-12-09" } });
    await user.click(within(form).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.createSalesDocument).toHaveBeenCalledTimes(1));
    expect(mocks.createSalesDocument.mock.calls[0]![0]).toMatchObject({ issueDate: "2026-12-09" });
  });

  it("fuso ainda carregando: aviso na tela e data vazia; quando o fuso chega o campo recebe o dia da empresa, sem apagar o resto", async () => {
    relogio("2026-12-10T03:30:00Z");
    let chegou: (settings: { tenantId: string; companyId: string; businessTimezone: string }) => void = () => undefined;
    vi.spyOn(CompanySettingsApiClient, "get").mockReturnValue(new Promise((resolve) => { chegou = resolve; }));
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: null });
    const form = screen.getByRole("form", { name: "Nova venda" });
    expect(within(form).getByText(/Lendo o fuso horário da empresa/u)).toBeInTheDocument();
    expect(campoData(form).value).toBe("");
    await escolherCliente(user, form);
    act(() => chegou({ tenantId: "t", companyId: "empresa-a", businessTimezone: "America/Manaus" }));
    await waitFor(() => expect(campoData(form).value).toBe("2026-12-09"));
    expect(within(form).getByText(/Maria SINTETICO Comércio/u)).toBeInTheDocument();
    expect(within(form).queryByText(/Lendo o fuso horário da empresa/u)).not.toBeInTheDocument();
  });
});

describe("internet lenta: a venda espera o dia da empresa", () => {
  it('"Salvar" espera o fuso em vez de reclamar da data, e libera quando ele chega', async () => {
    let chegou = () => undefined as void;
    vi.spyOn(CompanySettingsApiClient, "get").mockReturnValue(new Promise((resolve) => { chegou = () => resolve({ tenantId: "t", companyId: "empresa-a", businessTimezone: "America/Manaus" }); }));
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: null });
    const salvar = within(screen.getByRole("form", { name: "Nova venda" })).getByRole("button", { name: "Salvar" });
    expect(salvar).toBeDisabled();
    await act(async () => chegou());
    await waitFor(() => expect(salvar).toBeEnabled());
  });
});

describe("internet lenta: orçamento e parcelado", () => {
  function diaAtrasado() {
    let chegou = () => undefined as void;
    vi.spyOn(CompanySettingsApiClient, "get").mockReturnValue(new Promise((resolve) => { chegou = () => resolve({ tenantId: "t", companyId: "empresa-a", businessTimezone: "America/Manaus" }); }));
    return () => act(async () => chegou());
  }

  it('"Salvar e enviar" espera o dia', async () => {
    const chegar = diaAtrasado();
    renderSales(<SalesDocumentForm initialKind="orcamento" onDone={vi.fn()} />, "/", { timeZone: null });
    const enviar = screen.getByRole("button", { name: "Salvar e enviar" });
    expect(enviar).toBeDisabled();
    await chegar();
    await waitFor(() => expect(enviar).toBeEnabled());
  });

  it('"Salvar e criar outro" espera o dia', async () => {
    const chegar = diaAtrasado();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: null });
    const outro = screen.getByRole("button", { name: "Salvar e criar outro" });
    expect(outro).toBeDisabled();
    await chegar();
    await waitFor(() => expect(outro).toBeEnabled());
  });

  it("parcelado com a emissão digitada ainda espera o 1º vencimento, e o digitado libera", async () => {
    diaAtrasado();
    const user = userEvent.setup();
    renderSales(<SalesDocumentForm initialKind="venda" onDone={vi.fn()} />, "/", { timeZone: null });
    const form = screen.getByRole("form", { name: "Nova venda" });
    const salvar = within(form).getByRole("button", { name: "Salvar" });
    fireEvent.change(campoData(form), { target: { value: "2026-12-09" } });
    expect(salvar).toBeEnabled();
    await user.click(within(form).getByRole("radio", { name: "Parcelado" }));
    expect(salvar).toBeDisabled();
    fireEvent.change(within(form).getByLabelText("1º vencimento"), { target: { value: "2027-01-09" } });
    expect(salvar).toBeEnabled();
  });
});
