import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { Receipt, ReceiptPreview, ReturnPreview } from "./api";
import { ReceiptForm } from "./ReceiptForm";
import { ReturnDialog } from "./ReturnDialog";
import { FORNECEDOR_A, PRODUTO_FARINHA, fakeApi, installFake, makeReceipt, newFake, renderPurchases, type FakePurchases } from "./test-utils";

/*
 * FIX-O14A na tela de Compras (dados SINTETICOS; o servidor é falso):
 *   R3-B-01 — a prévia do recebimento manual mostra o AVISO (não bloqueia) das notas do fornecedor que já entraram por XML antes
 *             da abertura; a nota cujo recebimento está fora do alcance aparece sem ele e o total oculto é contado.
 *   R3-M-02 — a linha da prévia em contagem cega mostra "Oculto (contagem cega)" no custo médio estimado (o servidor omitiu).
 *   R3-M-01 — a devolução em contagem cega mostra "Oculto (contagem cega)" no disponível e NÃO bloqueia por "insuficiente" ausente.
 * A tela não calcula nada: só mostra o que veio.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

const LINE_ID = "dddddddd-0000-4000-8000-0000000014a1";
const NOTE_ID = "acacacac-0000-4000-8000-0000000014a1";
const NOTE_KEY = "35261211222333000181550010000000014000000014";

function savedLine(): Receipt["lines"][number] {
  return {
    id: LINE_ID, lineNo: 1, orderLineId: null, productId: PRODUTO_FARINHA, qtyMilli: 12000, purchaseUnit: "UN", conversionFactor4: 10000, stockQtyMilli: 12000,
    unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 12000, costCents: 12000, lot: null, stockMovementId: null,
  };
}

function receiptPreview(receipt: Receipt, extra: Partial<ReceiptPreview> = {}): ReceiptPreview {
  return {
    receipt, stockEffects: [{ lineId: LINE_ID, productId: PRODUTO_FARINHA, qtyMilli: 12000, valueCents: 12000, estimatedAverageCost: "11.0000" }],
    previewHash: "c".repeat(64), costVisible: true, pendingDivergenceIds: [], canAcceptDivergences: true, ...extra,
  };
}

async function openReceiptPreview(receipt: Receipt, preview: ReceiptPreview) {
  server.receipts = [receipt];
  server.receiptPreview = preview;
  renderPurchases(<ReceiptForm receiptId={receipt.id} onOpenChange={vi.fn()} />);
  await userEvent.click(await screen.findByRole("button", { name: "Ver prévia da entrada" }));
  return screen.findByLabelText("Prévia da entrada no estoque");
}

describe("FIX-O14A — tela de recebimento e de devolução", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("R3-B-01: a prévia avisa a nota que já entrou por XML antes da abertura, sem bloquear a confirmação", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const section = await openReceiptPreview(receipt, receiptPreview(receipt, {
      enteredNotesBefore: [{ id: NOTE_ID, accessKey: NOTE_KEY, issuedAt: "2026-12-08T12:00:00.000Z", enteredBy: "entrada_xml", receiptId: "bcbcbcbc-0000-4000-8000-0000000014a1",
        purchaseOrderId: null, totalCents: 12000 }],
      hiddenEnteredNotesBefore: 0,
    }));
    const warning = within(section).getByRole("region", { name: "Nota deste fornecedor já entrou por XML" });
    expect(within(warning).getByText(/entrada e conta em dobro/u)).toBeInTheDocument();
    const notes = within(warning).getByRole("list", { name: "Notas que já entraram por XML" });
    expect(within(notes).getByText(/…014000000014/u)).toBeInTheDocument();
    expect(within(notes).getByText(/emitida em 08\/12\/2026/u)).toBeInTheDocument();
    expect(within(notes).getByText(/R\$\s?120,00/u)).toBeInTheDocument();
    // Só aviso: o botão de confirmar continua liberado, e o resumo da confirmação repete o aviso.
    const confirm = within(section).getByRole("button", { name: "Confirmar entrada no estoque" });
    expect(confirm).toBeEnabled();
    await expectNoAxeViolations(warning);
    await userEvent.click(confirm);
    const dialog = await screen.findByRole("dialog", { name: "Confirmar a entrada no estoque" });
    expect(within(dialog).getByRole("region", { name: "Nota deste fornecedor já entrou por XML" })).toBeInTheDocument();
  });

  it("R3-B-01: a nota com recebimento fora do alcance aparece sem ele e o total oculto é contado; sem aviso, nada aparece", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const section = await openReceiptPreview(receipt, receiptPreview(receipt, {
      enteredNotesBefore: [{ id: NOTE_ID, accessKey: NOTE_KEY, issuedAt: null, enteredBy: "entrada_xml", purchaseOrderId: null }],
      hiddenEnteredNotesBefore: 1,
    }));
    const warning = within(section).getByRole("region", { name: "Nota deste fornecedor já entrou por XML" });
    expect(within(warning).getByText(/entrada em recebimento fora do seu acesso/u)).toBeInTheDocument();
    expect(within(warning).getByText("1 dessas notas entrou por um recebimento que o seu perfil não vê.")).toBeInTheDocument();
  });

  it("sem aviso do servidor (lista vazia ou servidor antigo), a prévia não mostra o painel", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const section = await openReceiptPreview(receipt, receiptPreview(receipt, { enteredNotesBefore: [], hiddenEnteredNotesBefore: 0 }));
    expect(within(section).queryByRole("region", { name: "Nota deste fornecedor já entrou por XML" })).toBeNull();
  });

  it("R3-M-02: a linha em contagem cega mostra \"Oculto (contagem cega)\" no custo médio estimado e explica", async () => {
    const receipt = makeReceipt({ lines: [savedLine()] });
    const section = await openReceiptPreview(receipt, receiptPreview(receipt, {
      stockEffects: [{ lineId: LINE_ID, productId: PRODUTO_FARINHA, qtyMilli: 12000, valueCents: 12000, blindCount: true }], blindCountActive: true,
    }));
    const table = within(section).getByRole("table", { name: "Efeito no estoque" });
    expect(within(table).getByText("Oculto (contagem cega)")).toBeInTheDocument();
    expect(within(table).queryByText("estimado")).toBeNull();
    expect(within(section).getByText(/Há contagem cega em andamento/u)).toBeInTheDocument();
  });

  it("R3-M-01: a devolução em contagem cega mostra o disponível oculto e não bloqueia a confirmação", async () => {
    const receipt = makeReceipt({
      status: "confirmado", confirmedAt: "2026-12-12T10:00:00.000Z",
      lines: [{ ...savedLine(), qtyMilli: 10000, stockQtyMilli: 10000, productCents: 10000, costCents: 10000, stockMovementId: "m1" }],
    });
    server.receipts = [receipt];
    const preview: ReturnPreview = {
      receiptId: receipt.id, supplierPartyId: FORNECEDOR_A, previewHash: "b".repeat(64), costVisible: true, blindCountActive: true,
      lines: [{ receiptLineId: LINE_ID, productId: PRODUTO_FARINHA, lotId: null, receivedQtyMilli: 10000, alreadyReturnedQtyMilli: 0, qtyMilli: 2000, entryValueCents: 10000,
        desiredValueCents: 2000, blindCount: true }],
      finance: { payableDocumentId: null, financeWired: true },
      fiscalNote: { status: "pendente_fase_futura", available: false, message: "Emissão da nota de devolução de compra chega em fase futura." },
    };
    server.returnPreview = preview;
    renderPurchases(<ReturnDialog receiptId={receipt.id} onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Devolver mercadoria ao fornecedor" });
    await userEvent.type(await within(panel).findByLabelText("Quantidade a devolver de Farinha de trigo"), "2");
    await userEvent.click(within(panel).getByRole("button", { name: "Ver prévia da devolução" }));
    const section = await within(panel).findByLabelText("Prévia da devolução");
    expect(within(section).getAllByText("Oculto (contagem cega)").length).toBeGreaterThanOrEqual(1);
    expect(within(section).queryByText("Sem estoque suficiente: parte já saiu do estoque.")).toBeNull();
    expect(within(section).getByText(/Há contagem cega em andamento/u)).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Confirmar devolução" })).toBeEnabled();
  });
});
