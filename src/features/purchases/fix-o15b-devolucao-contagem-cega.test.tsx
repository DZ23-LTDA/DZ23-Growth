import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { setViewport } from "@/test/parties";

import type { PurchaseReturn, Receipt, ReturnPreview } from "./api";
import { ReturnDetail } from "./ReturnDetail";
import { ReturnDialog } from "./ReturnDialog";
import { FORNECEDOR_A, PRODUTO_FARINHA, apiError, fakeApi, installFake, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

/*
 * FIX-O15B (R4-B-02, Ruling R-O15B-01) na tela da devolução de compra. Dados SINTETICOS.
 *   - durante a contagem cega do produto no depósito do recebimento, quem não aprova inventário recebe 409
 *     INVENTORY_COUNT_IN_PROGRESS: a tela mostra a mensagem do servidor (pt-BR, sem número) no diálogo da confirmação;
 *   - devolução que volta sem o valor (produto em contagem cega, `blindCount: true`): resultado e detalhe dizem que o valor
 *     está oculto, sem inventar zero.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const HASH = "c".repeat(64);
const LINE_ID = "dddddddd-0000-4000-8000-0000000015b1";
const RECEIPT: Receipt = makeReceipt({
  status: "confirmado",
  confirmedAt: "2026-12-12T10:00:00.000Z",
  lines: [{
    id: LINE_ID, lineNo: 1, orderLineId: null, productId: PRODUTO_FARINHA, qtyMilli: 10000, purchaseUnit: "UN", conversionFactor4: 10000, stockQtyMilli: 10000,
    unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 10000, costCents: 10000, lot: null, stockMovementId: "m1",
  }],
});
const PREVIEW: ReturnPreview = {
  receiptId: RECEIPT.id,
  supplierPartyId: FORNECEDOR_A,
  lines: [{ receiptLineId: LINE_ID, productId: PRODUTO_FARINHA, lotId: null, receivedQtyMilli: 10000, alreadyReturnedQtyMilli: 0, qtyMilli: 2000, blindCount: true }],
  previewHash: HASH,
  costVisible: true,
  finance: { payableDocumentId: null, financeWired: true },
  fiscalNote: { status: "pendente_fase_futura", available: false, message: "Emissão da nota de devolução de compra chega em fase futura." },
  blindCountActive: true,
} as ReturnPreview;
const COUNT_MESSAGE = "Este produto está em contagem cega no depósito do recebimento. A devolução dele ao fornecedor fica parada até a contagem terminar. "
  + "Espere o fim da contagem ou peça a quem aprova o inventário.";
const HIDDEN_RETURN = {
  id: "rrrrrrrr-0000-4000-8000-0000000015b1", receiptId: RECEIPT.id, supplierPartyId: FORNECEDOR_A, status: "confirmada", reason: null, payableDocumentId: null,
  financeOutcome: "sem_financeiro", lines: [{ id: "llllllll-0000-4000-8000-0000000015b1", lineNo: 1, receiptLineId: LINE_ID, productId: PRODUTO_FARINHA, qtyMilli: 2000, blindCount: true }],
  createdAt: "2026-12-21T10:00:00.000Z", confirmedAt: "2026-12-21T10:00:00.000Z", blindCount: true,
} as PurchaseReturn;

async function confirmDialog() {
  renderPurchases(<ReturnDialog receiptId={RECEIPT.id} onOpenChange={vi.fn()} />);
  const panel = await screen.findByRole("dialog", { name: "Devolver mercadoria ao fornecedor" });
  await userEvent.type(await within(panel).findByLabelText("Quantidade a devolver de Farinha de trigo"), "2");
  await userEvent.click(within(panel).getByRole("button", { name: "Ver prévia da devolução" }));
  const section = await within(panel).findByLabelText("Prévia da devolução");
  await userEvent.click(within(section).getByRole("button", { name: "Confirmar devolução" }));
  return screen.findByRole("dialog", { name: "Confirmar a devolução" });
}

describe("FIX-O15B — devolução de compra durante a contagem cega", () => {
  beforeEach(() => {
    server = newFake({ receipts: [RECEIPT], returns: [HIDDEN_RETURN] });
    server.returnPreview = PREVIEW;
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("409 INVENTORY_COUNT_IN_PROGRESS na confirmação: mostra a mensagem do servidor, sem número, e não registra", async () => {
    server.failAlways("POST", /\/api\/purchases\/returns$/u, apiError(409, "INVENTORY_COUNT_IN_PROGRESS", COUNT_MESSAGE, {
      locationId: "c0000000-0000-4000-8000-000000000001", productIds: [PRODUTO_FARINHA], blindCount: true,
    }));
    const dialog = await confirmDialog();
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await within(dialog).findByText(/Este produto está em contagem cega no depósito do recebimento/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/peça a quem aprova o inventário/u)).toBeInTheDocument();
    expect(screen.queryByLabelText("Resultado da devolução")).toBeNull();
  });

  it("resultado sem o valor (contagem cega): diz que está oculto e avisa da contagem", async () => {
    server.returnConfirm = { purchaseReturn: HIDDEN_RETURN, replayed: false, fiscalNote: PREVIEW.fiscalNote };
    const dialog = await confirmDialog();
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    const result = await screen.findByLabelText("Resultado da devolução");
    expect(within(result).getByText("Valor que saiu do estoque").closest("div")).toHaveTextContent("Oculto (contagem cega)");
    expect(within(result).getByText(/Há contagem cega em andamento/u)).toBeInTheDocument();
    expect(within(result).queryByText(/R\$/u)).toBeNull();
  });

  it("detalhe da devolução sem o valor: cabeçalho e linha ocultos, sem zero inventado", async () => {
    renderPurchases(<ReturnDetail returnId={HIDDEN_RETURN.id} onOpenChange={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Itens devolvidos" });
    expect(within(table).getByText("Oculto (contagem cega)")).toBeInTheDocument();
    expect(screen.getAllByText("Oculto (contagem cega)").length).toBe(2);
    expect(screen.getByText(/Há contagem cega em andamento/u)).toBeInTheDocument();
    expect(screen.queryByText(/R\$\s*0,00/u)).toBeNull();
  });
});
