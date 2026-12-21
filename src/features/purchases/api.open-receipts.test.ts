import { describe, expect, it } from "vitest";

import { apiError } from "@/test/parties";

import { purchaseErrorInfo } from "./api";

/*
 * JUNCAO-O11 (triagem O10, T11): o filtro dos recebimentos manuais em aberto do 409 (`details.openReceipts`) só aceita total como
 * centavos inteiros — `null` ou texto vindo do servidor não chega a `formatCents` (o recebimento continua na lista, sem total).
 */
describe("purchaseErrorInfo — recebimentos manuais em aberto (JUNCAO-O11, T11)", () => {
  it("total que não é centavos inteiros sai do item (o item fica); total inteiro fica", () => {
    const info = purchaseErrorInfo(apiError(409, "PURCHASE_XML_OPEN_MANUAL_RECEIPT", "Recebimento em aberto SINTETICO.", {
      openReceipts: [
        { id: "r1", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: 12_345 },
        { id: "r2", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: null },
        { id: "r3", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: "100" },
        { id: "r4", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: 1.5 },
        { id: "r5", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null },
      ],
    }));
    expect(info.openReceipts.map((item) => item.id)).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    expect(info.openReceipts.map((item) => ("totalCostCents" in item ? item.totalCostCents : "sem total"))).toEqual([12_345, "sem total", "sem total", "sem total", "sem total"]);
  });
});

/* FIX-O12E (T-O11-10 b): o mesmo filtro nas notas com conta a pagar (`details.openNotes` do confirm). */
describe("purchaseErrorInfo — notas com conta a pagar (FIX-O12E, T-O11-10)", () => {
  it("total que não é centavos inteiros sai da nota (a nota fica); total inteiro fica", () => {
    const base = { accessKey: "35261211222333000181550010000000011000000011", issuedAt: null, payableDocumentId: "p1" };
    const info = purchaseErrorInfo(apiError(409, "PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE", "Nota com conta SINTETICA.", {
      openNotes: [
        { id: "n1", ...base, totalCents: 12_000 },
        { id: "n2", ...base, totalCents: null },
        { id: "n3", ...base, totalCents: "100" },
        { id: "n4", ...base, totalCents: 1.5 },
        { id: "n5", ...base },
      ],
    }));
    expect(info.openNotes.map((item) => item.id)).toEqual(["n1", "n2", "n3", "n4", "n5"]);
    expect(info.openNotes.map((item) => ("totalCents" in item ? item.totalCents : "sem total"))).toEqual([12_000, "sem total", "sem total", "sem total", "sem total"]);
  });
});

/* JUNCAO-O13 (FIX-O13A): as notas que já entraram por XML (`details.enteredNotes` do confirm), com o mesmo filtro de centavos. */
describe("purchaseErrorInfo — notas que já entraram por XML (JUNCAO-O13, FIX-O13A)", () => {
  it("lê id, chave, emissão, recebimento e pedido; total só como centavos inteiros; item sem id ou chave sai", () => {
    const base = { accessKey: "35261211222333000181550010000000012000000012", issuedAt: "2026-12-09T12:00:00.000Z", enteredBy: "entrada_xml", receiptId: "x1", purchaseOrderId: null };
    const info = purchaseErrorInfo(apiError(409, "PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED", "Nota já entrou SINTETICA.", {
      enteredNotes: [
        { id: "e1", ...base, totalCents: 12_000 },
        { id: "e2", ...base, totalCents: null, issuedAt: null, receiptId: null, purchaseOrderId: "o1" },
        { id: "e3", ...base, totalCents: 1.5 },
        { ...base, totalCents: 10 },
        { id: "e5", issuedAt: null },
      ],
    }));
    expect(info.enteredNotes).toEqual([
      { id: "e1", accessKey: base.accessKey, issuedAt: base.issuedAt, receiptId: "x1", purchaseOrderId: null, totalCents: 12_000 },
      { id: "e2", accessKey: base.accessKey, issuedAt: null, receiptId: null, purchaseOrderId: "o1" },
      { id: "e3", accessKey: base.accessKey, issuedAt: base.issuedAt, receiptId: "x1", purchaseOrderId: null },
    ]);
    expect(info.message).toMatch(/entrada e conta em dobro/u);
  });

  it("outro erro: lista vazia", () => {
    expect(purchaseErrorInfo(apiError(409, "PURCHASE_RECEIPT_PREVIEW_STALE", "Velha.", {})).enteredNotes).toEqual([]);
  });
});
