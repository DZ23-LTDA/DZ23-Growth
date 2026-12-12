import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import { NfcomPanel } from "../telecom/NfcomPanel";
import { bindUtilityApi, newUtilityFake, type UtilityFake } from "./utility-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

/*
 * FIX-O15 (2b): na prévia da NFCom a lacuna "Item <uuid>: informe o CST e a cClassTrib…" (mensagem pronta do servidor) mostrava o
 * id interno do item. A tela troca pelo nome do item da venda do ciclo (ou por "Item da nota"), como a FIX-O13 fez no detalhe.
 */
const mockedApi = apiMock(api);
let fake: UtilityFake;
const ITEM_ID = "09949d3a-1b2c-4d3e-8f40-5a6b7c8d9e0f";
const GAP = {
  code: "REFORM_CLASSIFICATION_REQUIRED", itemId: ITEM_ID, taxKind: null,
  message: `Item ${ITEM_ID}: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação.`,
};

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newUtilityFake();
  fake.fiscal.models = makeModels("servicos", "telecom");
  bindUtilityApi(api, fake);
  fake.forced.set("POST /api/fiscal/v2/telecom/nfcom/preview", () => {
    throw apiError(422, "TAX_CALCULATION_GAPS", "O cálculo recusou.", { gaps: [GAP] });
  });
});

async function openPreview() {
  await userEvent.setup().click(await screen.findByRole("button", { name: "Ver prévia e emitir NFCom" }));
  return screen.findByRole("dialog", { name: /Emitir NFCom/u });
}

describe("NFCom — lacuna da prévia sem o id do item (FIX-O15 2b)", () => {
  it("mostra o nome do item da venda do ciclo no lugar do uuid", async () => {
    fake.forced.set("GET /api/sales/documents/venda-1", () => ok({
      id: "venda-1", items: [{ id: ITEM_ID, description: "Internet 300 Mega", quantity: "1", unitPriceCents: 10000, discountCents: 0 }],
    }));
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/Internet 300 Mega: informe o CST e a cClassTrib/u)).toBeInTheDocument();
    expect(dialog.textContent).not.toContain(ITEM_ID);
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
  });

  it("sem conseguir ler a venda, diz 'Item da nota' e nunca o uuid", async () => {
    fake.forced.set("GET /api/sales/documents/venda-1", () => {
      throw apiError(404, "SALES_DOCUMENT_NOT_FOUND", "Documento não encontrado.");
    });
    renderFiscal(<NfcomPanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/Item da nota: informe o CST e a cClassTrib/u)).toBeInTheDocument();
    expect(dialog.textContent).not.toContain(ITEM_ID);
    expect(mockedApi.get).toHaveBeenCalledWith("/api/sales/documents/venda-1");
  });
});
