import { describe, expect, it } from "vitest";

import { computeTotals } from "../../../backend/api/src/sales/sales-totals";

import {
  centsToInput,
  computeFormTotals,
  emptySalesForm,
  installmentsGapCents,
  parseMoneyCents,
  parseQuantity,
  percentToBp,
  planInstallments,
  recurrencePreview,
  toContractBody,
  toSalesDocumentBody,
  validateSalesForm,
  type SalesFormValues,
} from "./sales-form.schema";

const ITEM_A = "11111111-1111-4111-8111-111111111111";
const ITEM_B = "22222222-2222-4222-8222-222222222222";
const ITEM_C = "33333333-3333-4333-8333-333333333333";

function line(itemId: string, quantity: string, unitPrice: string, discount = "") {
  return { key: itemId, itemId, variantId: "", description: "Item", quantity, unitPrice, discount };
}

/** Caso do C2 (backend/tests/sales-totals.test.ts) digitado como a pessoa digita na tela. */
function caseC2(): SalesFormValues {
  const values = emptySalesForm("venda", { today: "2026-12-02" });
  return {
    ...values,
    partyId: "cliente-1",
    partyName: "Cliente Um",
    items: [line(ITEM_A, "3", "10,00"), line(ITEM_B, "0,5", "0,99"), line(ITEM_C, "1", "100,00", "5,00")],
    discountType: "percentual",
    discountValue: "10",
    freight: "15,00",
  };
}

describe("sales-form.schema (F2-G3)", () => {
  it("lê dinheiro, quantidade e percentual como a pessoa digita", () => {
    expect(parseMoneyCents("1.234,56")).toBe(123456);
    expect(parseMoneyCents("R$ 29,90")).toBe(2990);
    expect(parseMoneyCents("")).toBe(0);
    expect(parseMoneyCents("abc")).toBeNull();
    expect(parseMoneyCents("1,234")).toBeNull();
    expect(parseQuantity("0,5")).toBe("0.5");
    expect(parseQuantity("2")).toBe("2");
    expect(parseQuantity("1,00005")).toBeNull();
    expect(parseQuantity("0")).toBeNull();
    expect(percentToBp("10")).toBe(1000);
    expect(percentToBp("5,25")).toBe(525);
    expect(percentToBp("100,01")).toBeNull();
    expect(centsToInput(2990)).toBe("29,90");
    expect(centsToInput(123456)).toBe("1.234,56");
  });

  it("totais da tela iguais ao computeTotals do servidor para o caso do C2", () => {
    const values = caseC2();
    const screen = computeFormTotals(values);
    const server = computeTotals({
      items: [
        { itemId: ITEM_A, quantity: "3", unitPriceCents: 1000 },
        { itemId: ITEM_B, quantity: "0.5", unitPriceCents: 99 },
        { itemId: ITEM_C, quantity: "1", unitPriceCents: 10000, discountCents: 500 },
      ],
      discount: { type: "percentual", value: 1000 },
      freightCents: 1500,
    });
    expect(screen.totals).toEqual(server.totals);
    expect(screen.lines.map((item) => item.lineTotalCents)).toEqual(server.items.map((item) => item.lineTotalCents));
    expect(screen.totals.totalCents).toBe(12795);
  });

  it("parcelas automáticas somam o total ao centavo; a sobra vai para a 1ª", () => {
    const values = { ...caseC2(), paymentMode: "parcelado" as const, installmentCount: "3", firstDueDate: "2027-01-02", intervalDays: "30" };
    const total = computeFormTotals(values).totals.totalCents;
    const plan = planInstallments(values, total);
    expect(plan.map((installment) => installment.amountCents)).toEqual([4265, 4265, 4265]);
    expect(plan.map((installment) => installment.dueDate)).toEqual(["2027-01-02", "2027-02-01", "2027-03-03"]);
    expect(plan.reduce((sum, installment) => sum + installment.amountCents, 0)).toBe(total);
  });

  it("parcelas editadas com 1 centavo faltando bloqueiam salvar com 'Faltam R$ 0,01'", () => {
    const base = { ...caseC2(), paymentMode: "parcelado" as const, installmentCount: "2", firstDueDate: "2027-01-02" };
    const values: SalesFormValues = {
      ...base,
      customInstallments: true,
      installments: [
        { key: "a", dueDate: "2027-01-02", amount: "63,98", method: "boleto" },
        { key: "b", dueDate: "2027-02-01", amount: "63,96", method: "boleto" },
      ],
    };
    const totals = computeFormTotals(values);
    expect(installmentsGapCents(totals.totals.totalCents, planInstallments(values, totals.totals.totalCents))).toBe(1);
    expect(validateSalesForm(values, totals).installments).toBe("Faltam R$ 0,01 para fechar o total.");
    const over = { ...values, installments: [values.installments[0]!, { ...values.installments[1]!, amount: "63,98" }] };
    expect(validateSalesForm(over, computeFormTotals(over)).installments).toBe("Sobram R$ 0,01 além do total.");
  });

  it("valida cliente, itens, quantidade e desconto acima dos itens", () => {
    const values = { ...emptySalesForm("orcamento", { today: "2026-12-02" }) };
    const errors = validateSalesForm(values, computeFormTotals(values));
    expect(errors.partyId).toBe("Escolha o cliente.");
    expect(errors.items).toBe("Inclua pelo menos um item.");
    const bad = { ...caseC2(), items: [line(ITEM_A, "0", "10,00")], discountType: "valor" as const, discountValue: "999,00" };
    const badErrors = validateSalesForm(bad, computeFormTotals(bad));
    expect(badErrors["items.0.quantity"]).toBe("Quantidade maior que zero, até 4 casas.");
    expect(badErrors.discount).toBe("O desconto não pode passar do valor dos itens.");
  });

  it("monta o corpo da venda em centavos e pontos-base, com parcelas e sem campos vazios", () => {
    const values = { ...caseC2(), salespersonId: "vend-1", notes: "Entregar pela manhã" };
    const totals = computeFormTotals(values);
    const body = toSalesDocumentBody(values, totals);
    expect(body).toMatchObject({
      kind: "venda",
      partyId: "cliente-1",
      issueDate: "2026-12-02",
      salespersonId: "vend-1",
      discount: { type: "percentual", value: 1000 },
      freightCents: 1500,
      notes: "Entregar pela manhã",
    });
    expect(body.items).toEqual([
      { itemId: ITEM_A, description: "Item", quantity: "3", unitPriceCents: 1000 },
      { itemId: ITEM_B, description: "Item", quantity: "0.5", unitPriceCents: 99 },
      { itemId: ITEM_C, description: "Item", quantity: "1", unitPriceCents: 10000, discountCents: 500 },
    ]);
    expect(body.installments).toEqual([{ number: 1, dueDate: "2026-12-02", amountCents: 12795, method: "pix" }]);
    expect(body).not.toHaveProperty("priceListId");
    expect(body).not.toHaveProperty("validUntil");
  });

  it("orçamento leva validade; contrato leva recorrência, fim N vezes e reajuste por índice", () => {
    const quote = { ...caseC2(), kind: "orcamento" as const, validUntil: "2027-01-01" };
    expect(toSalesDocumentBody(quote, computeFormTotals(quote))).toMatchObject({ kind: "orcamento", validUntil: "2027-01-01" });

    const contract: SalesFormValues = {
      ...caseC2(),
      kind: "recorrente",
      recurrence: {
        ...caseC2().recurrence,
        frequency: "mensal",
        dayOfMonth: "10",
        startDate: "2027-01-01",
        endMode: "n_vezes",
        endCount: "3",
        adjustmentMode: "indice",
        adjustmentIndex: "ipca",
        adjustmentMonth: "1",
      },
    };
    const body = toContractBody(contract);
    expect(body).toMatchObject({
      partyId: "cliente-1",
      discount: { type: "percentual", value: 1000 },
      billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2027-01-01", end: { mode: "n_vezes", count: 3 }, paymentMethod: "pix" },
      adjustment: { mode: "indice", index: "ipca", month: 1 },
    });
    expect(body).not.toHaveProperty("freightCents");
    expect(recurrencePreview(contract, 12).map((entry) => entry.dueDate)).toEqual(["2027-01-10", "2027-02-10", "2027-03-10"]);
  });

  it("recorrência sem dia, fim antes do início e percentual fixo acima de 100 % são recusados", () => {
    const base = caseC2();
    const values: SalesFormValues = {
      ...base,
      kind: "recorrente",
      recurrence: { ...base.recurrence, dayOfMonth: "", startDate: "2027-01-01", endMode: "ate_data", endDate: "2026-12-01", adjustmentMode: "percentual_fixo", adjustmentPercent: "150" },
    };
    const errors = validateSalesForm(values, computeFormTotals(values));
    expect(errors["recurrence.dayOfMonth"]).toBe("Dia de vencimento de 1 a 31.");
    expect(errors["recurrence.endDate"]).toBe("O fim não pode vir antes do início.");
    expect(errors["recurrence.adjustmentPercent"]).toBe("Percentual de 0 a 100.");
  });
});
