import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { CatalogItem } from "./api";
import { emptyCatalogForm, formFromItem, toCatalogPayload } from "./catalog-form";
import { CatalogItemForm } from "./CatalogItemForm";
import { renderWithClient } from "./test-utils";

/*
 * FIX-O11B (REQ-F5-023, ADR-0007 §2.7): "Controla lote" e "Controla validade" no cadastro do produto. A tela só liga e
 * desliga as marcas: quem confere o estoque (409 com a próxima ação) e a regra (422) é o servidor; a tela mostra o texto dele
 * no campo. Só produto tem a seção; validade fica desativada sem lote e desmarcar o lote desmarca a validade.
 */
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  search: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  createCatalogItem: mocks.create,
  updateCatalogItem: mocks.update,
  searchFiscalCodes: mocks.search,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const SAVED: CatalogItem = {
  id: "22222222-2222-4222-8222-222222222222", type: "produto", format: "simples", name: "Iogurte natural", sku: "IOG-1", unit: "UN",
  salePriceCents: 590, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1",
};

beforeEach(() => {
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.search.mockReset();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  window.localStorage.clear();
});

describe("catalog-form: marcas de lote e validade (FIX-O11B)", () => {
  it("produto envia as duas marcas; serviço e kit não enviam; item antigo sem as chaves vira falso", () => {
    const product = { ...emptyCatalogForm("produto"), name: "Iogurte", sku: "IOG", price: "5,90", tracksLots: true, tracksExpiry: true };
    expect(toCatalogPayload(product)).toMatchObject({ tracksLots: true, tracksExpiry: true });
    const service = { ...emptyCatalogForm("servico"), name: "Instalação", sku: "INS", price: "50", tracksLots: true, tracksExpiry: true };
    expect(toCatalogPayload(service)).not.toHaveProperty("tracksLots");
    expect(toCatalogPayload(service)).not.toHaveProperty("tracksExpiry");
    expect(formFromItem(SAVED)).toMatchObject({ tracksLots: false, tracksExpiry: false });
    expect(formFromItem({ ...SAVED, tracksLots: true, tracksExpiry: true })).toMatchObject({ tracksLots: true, tracksExpiry: true });
  });
});

describe("CatalogItemForm: seção Estoque (FIX-O11B)", () => {
  it("produto novo liga lote e validade e envia as marcas; validade fica desativada sem lote", async () => {
    mocks.create.mockResolvedValue({ item: { ...SAVED, tracksLots: true, tracksExpiry: true }, warnings: [] });
    const user = userEvent.setup();
    renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "new", type: "produto" }} categories={[]} />);
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    const estoque = within(painel).getByRole("region", { name: "Estoque" });
    const lote = within(estoque).getByRole("checkbox", { name: /Controla lote/u });
    const validade = within(estoque).getByRole("checkbox", { name: /Controla validade/u });
    expect(lote).not.toBeChecked();
    expect(validade).toBeDisabled();
    await user.click(lote);
    expect(validade).toBeEnabled();
    await user.click(validade);
    await expectNoAxeViolations(painel);

    await preencher(user, within(painel).getByLabelText(/^Nome/u), "Iogurte natural");
    await preencher(user, within(painel).getByLabelText(/^Código \(SKU\)/u), "IOG-1");
    await preencher(user, within(painel).getByLabelText(/^Preço de venda/u), "5,90");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({ tracksLots: true, tracksExpiry: true });
  });

  it("desmarcar o lote desmarca e desativa a validade", async () => {
    const user = userEvent.setup();
    renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "edit", item: { ...SAVED, tracksLots: true, tracksExpiry: true } }} categories={[]} />);
    const estoque = within(screen.getByRole("dialog")).getByRole("region", { name: "Estoque" });
    const lote = within(estoque).getByRole("checkbox", { name: /Controla lote/u });
    const validade = within(estoque).getByRole("checkbox", { name: /Controla validade/u });
    expect(lote).toBeChecked();
    expect(validade).toBeChecked();
    await user.click(lote);
    expect(validade).not.toBeChecked();
    expect(validade).toBeDisabled();
  });

  it("serviço e kit não mostram a seção Estoque", async () => {
    const user = userEvent.setup();
    renderWithClient(<CatalogItemForm open onOpenChange={vi.fn()} target={{ kind: "new", type: "produto" }} categories={[]} />);
    const painel = screen.getByRole("dialog", { name: "Novo produto" });
    await user.click(within(painel).getByRole("radio", { name: "Serviço" }));
    expect(within(painel).queryByRole("region", { name: "Estoque" })).not.toBeInTheDocument();
    await user.click(within(painel).getByRole("radio", { name: "Kit" }));
    expect(within(painel).queryByRole("region", { name: "Estoque" })).not.toBeInTheDocument();
  });

  it("409 do servidor (saldo sem lote) aparece no campo com o texto do servidor e o painel continua aberto", async () => {
    const message = "Este produto tem saldo em estoque sem lote. Para ligar o controle de lote, zere esse saldo (saída ou ajuste em Estoque) e depois dê entrada informando o lote.";
    mocks.update.mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message, details: { serverCode: "LOT_CONTROL_STOCK_WITHOUT_LOT", field: "tracksLots" } }));
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<CatalogItemForm open onOpenChange={onOpenChange} target={{ kind: "edit", item: SAVED }} categories={[]} />);
    const painel = screen.getByRole("dialog");
    const lote = within(painel).getByRole("checkbox", { name: /Controla lote/u });
    await user.click(lote);
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update.mock.calls[0]![1]).toMatchObject({ tracksLots: true, tracksExpiry: false });
    expect(await within(painel).findAllByText(message)).not.toHaveLength(0);
    expect(lote).toHaveAttribute("aria-invalid", "true");
    expect(lote.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(lote.getAttribute("aria-describedby")!.split(" ")[0]!)).toHaveTextContent(message);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
