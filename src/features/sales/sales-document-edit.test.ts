import { describe, expect, it } from "vitest";

import type { SalesDocument } from "../../../backend/shared/src/sales";
import { changedSalesPatch, formFromDocument, salesDifferences, toSalesPatchBody } from "./sales-document-edit";
import { computeFormTotals } from "./sales-form.schema";
import { documentActions } from "./sales-status";

function doc(overrides: Partial<SalesDocument> = {}): SalesDocument {
  return {
    id: "doc-1", kind: "orcamento", number: 12, status: "enviado", partyId: "cliente-1", issueDate: "2026-12-02", validUntil: "2026-12-17",
    salespersonId: "vend-1",
    items: [{ id: "l1", itemId: "item-arroz", description: "Arroz 5 kg", quantity: "3", unitPriceCents: 1000, discountCents: 100, lineTotalCents: 2900, allocatedDiscountCents: 0 }],
    discount: { type: "percentual", value: 525 }, freightCents: 1500, otherCostsCents: 0,
    totals: { itemsCents: 2900, discountCents: 152, freightCents: 1500, otherCostsCents: 0, totalCents: 4248 },
    installments: [{ number: 1, dueDate: "2026-12-02", amountCents: 4248, method: "pix" }],
    origin: "manual", ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1",
    ...overrides,
  };
}

describe("edição com o mesmo formulário (F2-G5)", () => {
  it("documento gravado vira valores do formulário: itens, desconto em %, frete, validade e vendedor", () => {
    const values = formFromDocument(doc(), "Maria Silva");
    expect(values.kind).toBe("orcamento");
    expect(values.partyName).toBe("Maria Silva");
    expect(values.items[0]).toMatchObject({ itemId: "item-arroz", quantity: "3", unitPrice: "10,00", discount: "1,00", priceSource: "manual" });
    expect(values.discountType).toBe("percentual");
    expect(values.discountValue).toBe("5,25");
    expect(values.freight).toBe("15,00");
    expect(values.validUntil).toBe("2026-12-17");
    expect(values.salespersonId).toBe("vend-1");
    expect(values.paymentMode).toBe("avista");
  });

  it("FIX-O10A (M-02): documento SEM costCents (quem não vê custo) abre a edição sem custo na linha; com custo, a linha guarda o custo", () => {
    const withoutCost = formFromDocument(doc(), "Maria");
    expect(withoutCost.items[0]).not.toHaveProperty("costCents");
    expect(computeFormTotals(withoutCost).totals.totalCents).toBe(4248);
    const [line] = doc().items;
    const withCost = formFromDocument(doc({ items: [{ ...line!, costCents: 600 }] }), "Maria");
    expect(withCost.items[0]).toMatchObject({ costCents: 600 });
  });

  it("parcelas iguais às automáticas seguem automáticas; parcelas mexidas à mão viram 'Editar parcelas'", () => {
    const automatic = formFromDocument(doc({
      totals: { itemsCents: 3000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 3000 },
      installments: [
        { number: 1, dueDate: "2026-12-02", amountCents: 1500, method: "boleto" },
        { number: 2, dueDate: "2027-01-01", amountCents: 1500, method: "boleto" },
      ],
    }), "Maria");
    expect(automatic).toMatchObject({ paymentMode: "parcelado", installmentCount: "2", intervalDays: "30", customInstallments: false, method: "boleto" });

    const manual = formFromDocument(doc({
      totals: { itemsCents: 3000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 3000 },
      installments: [
        { number: 1, dueDate: "2026-12-02", amountCents: 2000, method: "boleto" },
        { number: 2, dueDate: "2027-01-01", amountCents: 1000, method: "boleto" },
      ],
    }), "Maria");
    expect(manual.customInstallments).toBe(true);
    expect(manual.installments.map((line) => line.amount)).toEqual(["20,00", "10,00"]);
  });

  it("R27: com imposto por fora, o formulário trabalha com o preço combinado: abrir e salvar sem mexer não muda parcela", () => {
    const withTaxes = doc({
      discount: { type: "valor", value: 0 }, freightCents: 0,
      items: [{ id: "l1", itemId: "item-arroz", description: "Mesa", quantity: "1", unitPriceCents: 100_000, lineTotalCents: 100_000, allocatedDiscountCents: 0 }],
      totals: { itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: 8_610, totalCents: 108_610 },
      installments: [
        { number: 1, dueDate: "2027-02-04", amountCents: 27_153, method: "pix" },
        { number: 2, dueDate: "2027-03-04", amountCents: 81_457, method: "pix" },
      ],
    });
    const opened = formFromDocument(withTaxes, "Maria");
    expect(opened.installments.map((line) => line.amount)).toEqual(["250,00", "750,00"]);
    expect(changedSalesPatch(opened, computeFormTotals(opened), opened, { isQuote: true })).toEqual({ notes: null });
    const typed = { ...opened, notes: "nova" };
    expect(salesDifferences(withTaxes, "Maria", typed, computeFormTotals(typed), toSalesPatchBody(typed, computeFormTotals(typed), { isQuote: true })).map((row) => row.label)).toEqual(["Observações"]);
  });

  it("PATCH limpa com null o que a pessoa apagou e nunca manda tipo nem chave de idempotência", () => {
    const values = { ...formFromDocument(doc(), "Maria"), salespersonId: "", notes: "", discountValue: "" };
    const body = toSalesPatchBody(values, computeFormTotals(values), { isQuote: true, defaultValidityDays: 15 });
    expect(body).not.toHaveProperty("kind");
    expect(body).not.toHaveProperty("idempotencyKey");
    expect(body.salespersonId).toBeNull();
    expect(body.notes).toBeNull();
    expect(body.discount).toBeNull();
    expect(body.validUntil).toBe("2026-12-17");
    expect(body.items).toEqual([{ itemId: "item-arroz", description: "Arroz 5 kg", quantity: "3", unitPriceCents: 1000, discountCents: 100 }]);
    expect(body.freightCents).toBe(1500);
  });

  it("pedido não manda validade (só orçamento tem)", () => {
    const values = formFromDocument(doc({ kind: "pedido", status: "aberto", validUntil: undefined }), "Maria");
    const body = toSalesPatchBody(values, computeFormTotals(values), { isQuote: false });
    expect(body).not.toHaveProperty("validUntil");
  });
});

describe("ações oferecidas por situação", () => {
  it("orçamento aberto converte, gera pedido, envia e edita; convertido só duplica", () => {
    expect(documentActions({ kind: "orcamento", status: "aprovado" })).toMatchObject({ convert: true, makeOrder: true, send: true, edit: true, cancel: false });
    expect(documentActions({ kind: "orcamento", status: "convertido" })).toMatchObject({ convert: false, makeOrder: false, send: false, edit: false, duplicate: true });
  });

  it("pedido aberto fatura, edita e cancela; venda confirmada só cancela e duplica", () => {
    expect(documentActions({ kind: "pedido", status: "aberto" })).toMatchObject({ invoice: true, edit: true, cancel: true });
    expect(documentActions({ kind: "venda", status: "confirmada" })).toMatchObject({ edit: false, cancel: true, convert: false, invoice: false });
    expect(documentActions({ kind: "venda", status: "cancelada" })).toMatchObject({ cancel: false, duplicate: true });
  });
});
