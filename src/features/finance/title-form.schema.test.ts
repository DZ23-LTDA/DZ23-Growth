import { describe, expect, it } from "vitest";

import { allocateProportionally, applyBp, splitInstallments } from "../../../backend/shared/src/money";
import { addMonthsClamped } from "../../../backend/shared/src/finance";

import {
  allocationGapCents,
  computeAllocations,
  emptyTitleForm,
  installmentsGapCents,
  percentLineCents,
  planInstallments,
  toCreateBody,
  validateTitleForm,
  type TitleFormValues,
} from "./title-form.schema";
import { CAT_ALUGUEL, CC_LOJA, PESSOA_PJ } from "./test-utils";

const DEFAULTS = { fineBp: 200, interestMonthlyBp: 100 };
const base = (patch: Partial<TitleFormValues> = {}): TitleFormValues => ({
  ...emptyTitleForm("receber", { today: "2026-12-09", ...DEFAULTS }),
  partyId: PESSOA_PJ, partyName: "Padaria Sol", description: "Aluguel", amount: "350,00", singleCategoryId: CAT_ALUGUEL, singleCostCenterId: CC_LOJA,
  firstDueDate: "2026-12-10",
  ...patch,
});

describe("rateio na tela = rateio do servidor (F3-I1)", () => {
  it("60% / 40% de R$ 350,00 dá R$ 210,00 e R$ 140,00", () => {
    const values = base({ split: true, allocMode: "percentual", lines: [
      { key: "a", categoryId: CAT_ALUGUEL, costCenterId: CC_LOJA, amount: "", percent: "60" },
      { key: "b", categoryId: CAT_ALUGUEL, costCenterId: "", percent: "40", amount: "" },
    ] });
    expect(computeAllocations(values, 35000).map((line) => line.amountCents)).toEqual([21000, 14000]);
  });

  it("percentuais que fecham 100% somam sempre o total (maior resto, igual a allocateProportionally)", () => {
    const values = base({ split: true, allocMode: "percentual", lines: [
      { key: "a", categoryId: CAT_ALUGUEL, costCenterId: "", percent: "33,33", amount: "" },
      { key: "b", categoryId: CAT_ALUGUEL, costCenterId: "", percent: "33,33", amount: "" },
      { key: "c", categoryId: CAT_ALUGUEL, costCenterId: "", percent: "33,34", amount: "" },
    ] });
    const lines = computeAllocations(values, 10000);
    expect(lines.map((line) => line.amountCents)).toEqual(allocateProportionally(10000, [3333, 3333, 3334]));
    expect(lines.reduce((sum, line) => sum + line.amountCents, 0)).toBe(10000);
  });

  it("percentual que não fecha 100% usa a mesma regra do servidor (NBR 5891: empate vai ao par) e mostra a diferença", () => {
    // 50% de 25 centavos = 12,5 → 12 (par); 50% de 35 centavos = 17,5 → 18 (par).
    expect(percentLineCents(25, 5000)).toBe(12);
    expect(percentLineCents(35, 5000)).toBe(18);
    for (const [total, bp] of [[25, 5000], [35, 5000], [10001, 3333], [99999, 1], [7, 5000]] as const) {
      expect(percentLineCents(total, bp)).toBe(applyBp(total, bp));
    }
    const values = base({ split: true, allocMode: "percentual", lines: [
      { key: "a", categoryId: CAT_ALUGUEL, costCenterId: "", percent: "50", amount: "" },
      { key: "b", categoryId: CAT_ALUGUEL, costCenterId: "", percent: "30", amount: "" },
    ] });
    const lines = computeAllocations(values, 10000);
    expect(lines.map((line) => line.amountCents)).toEqual([5000, 3000]);
    expect(allocationGapCents(values, 10000)).toBe(2000);
  });

  it("rateio por valor: a diferença para o total aparece", () => {
    const values = base({ split: true, allocMode: "valor", lines: [
      { key: "a", categoryId: CAT_ALUGUEL, costCenterId: "", amount: "200,00", percent: "" },
      { key: "b", categoryId: CAT_ALUGUEL, costCenterId: "", amount: "149,99", percent: "" },
    ] });
    expect(allocationGapCents(values, 35000)).toBe(1);
  });
});

describe("parcelas na tela = parcelas do servidor", () => {
  it("gera N parcelas com a sobra na 1ª e vencimento mensal sem 'puxar' o dia (31/01 → 28/02 → 31/03)", () => {
    const values = base({ paymentMode: "parcelado", installmentCount: "3", firstDueDate: "2027-01-31", every: "mes", amount: "1.000,00" });
    const plan = planInstallments(values, 100000);
    expect(plan.map((p) => p.amountCents)).toEqual(splitInstallments(100000, 3));
    expect(plan.map((p) => p.dueDate)).toEqual(["2027-01-31", "2027-02-28", addMonthsClamped("2027-01-31", 2)]);
    expect(plan[2]!.dueDate).toBe("2027-03-31");
  });

  it("quinzena soma 15 dias e semana 7 dias", () => {
    const quinzena = planInstallments(base({ paymentMode: "parcelado", installmentCount: "3", firstDueDate: "2026-12-10", every: "quinzena" }), 30000);
    expect(quinzena.map((p) => p.dueDate)).toEqual(["2026-12-10", "2026-12-25", "2027-01-09"]);
    const semana = planInstallments(base({ paymentMode: "parcelado", installmentCount: "2", firstDueDate: "2026-12-10", every: "semana" }), 30000);
    expect(semana.map((p) => p.dueDate)).toEqual(["2026-12-10", "2026-12-17"]);
  });

  it("parcelas editadas que não somam: diferença em reais e erro de validação", () => {
    const values = base({ paymentMode: "parcelado", installmentCount: "2", customInstallments: true, installments: [
      { key: "1", dueDate: "2026-12-10", amount: "175,00" },
      { key: "2", dueDate: "2027-01-10", amount: "174,99" },
    ] });
    const plan = planInstallments(values, 35000);
    expect(installmentsGapCents(35000, plan)).toBe(1);
    expect(validateTitleForm(values, { total: 35000 }).installments).toBe("Faltam R$ 0,01 para fechar o total.");
  });
});

describe("validação e corpo do POST /api/finance/documents", () => {
  it("formulário completo não tem erro e monta o corpo em centavos inteiros", () => {
    const values = base({ paymentMode: "parcelado", installmentCount: "2", firstDueDate: "2026-12-10", every: "mes", paymentMethod: "pix", notes: "ref. 12" });
    expect(validateTitleForm(values, { total: 35000 })).toEqual({});
    const body = toCreateBody(values, "chave-12345678");
    expect(body).toMatchObject({
      idempotencyKey: "chave-12345678", direction: "receber", partyId: PESSOA_PJ, description: "Aluguel", competenceDate: "2026-12-09",
      allocations: [{ categoryId: CAT_ALUGUEL, costCenterId: CC_LOJA, amountCents: 35000 }],
      installments: [{ dueDate: "2026-12-10", amountCents: 17500 }, { dueDate: "2027-01-10", amountCents: 17500 }],
      fineBp: 200, interestMonthlyBp: 100, paymentMethod: "pix", notes: "ref. 12",
    });
    expect(JSON.stringify(body)).not.toMatch(/\d\.\d{2}\b/u);
  });

  it("valor, descrição, categoria e vencimento são obrigatórios", () => {
    const errors = validateTitleForm(base({ amount: "", description: "", singleCategoryId: "", firstDueDate: "" }), { total: 0 });
    expect(Object.keys(errors).sort()).toEqual(["amount", "description", "firstDueDate", "singleCategoryId"]);
  });

  it("multa acima de 2% em conta a receber de pessoa física: erro com o limite", () => {
    const errors = validateTitleForm(base({ fine: "3" }), { total: 35000, consumerParty: true });
    expect(errors.fine).toMatch(/2 ?%/u);
    expect(validateTitleForm(base({ fine: "3" }), { total: 35000, consumerParty: false }).fine).toBeUndefined();
    expect(validateTitleForm(base({ direction: "pagar", fine: "3" }), { total: 35000, consumerParty: true }).fine).toBeUndefined();
  });

  it("'Já está pago' exige conta e envia settleNow", () => {
    const sem = validateTitleForm(base({ paidNow: true, paidBankAccountId: "" }), { total: 35000 });
    expect(sem.paidBankAccountId).toBeTruthy();
    const com = base({ paidNow: true, paidOn: "2026-12-09", paidBankAccountId: "c1", paidMethod: "pix" });
    expect(toCreateBody(com, "chave-12345678").settleNow).toEqual({ paidOn: "2026-12-09", bankAccountId: "c1", method: "pix" });
  });
});

describe("FIX-TELAS1 itens 5 e 12: o que está em branco ou inválido vira erro na tela, nunca 0 nem 30 em silêncio", () => {
  it("item 5: rateio por valor com linha vazia dá erro na linha ('Informe o valor ou remova a linha')", () => {
    const values = base({ split: true, allocMode: "valor", lines: [
      { key: "a", categoryId: CAT_ALUGUEL, costCenterId: "", amount: "350,00", percent: "" },
      { key: "b", categoryId: CAT_ALUGUEL, costCenterId: "", amount: "", percent: "" },
    ] });
    const errors = validateTitleForm(values, { total: 35000 });
    expect(errors["lines.1.amount"]).toBe("Informe o valor ou remova a linha.");
    expect(errors["lines.0.amount"]).toBeUndefined();
  });

  it("item 5: valor zero e valor ilegível também são erro", () => {
    const values = base({ split: true, allocMode: "valor", lines: [
      { key: "a", categoryId: CAT_ALUGUEL, costCenterId: "", amount: "0,00", percent: "" },
      { key: "b", categoryId: CAT_ALUGUEL, costCenterId: "", amount: "abc", percent: "" },
    ] });
    const errors = validateTitleForm(values, { total: 35000 });
    expect(errors["lines.0.amount"]).toBeDefined();
    expect(errors["lines.1.amount"]).toBeDefined();
  });

  it("item 12: 'a cada N dias' inválido (vazio, zero, texto, passando de 366) dá erro em everyDays", () => {
    for (const bad of ["", "0", "abc", "1,5", "400"]) {
      const values = base({ paymentMode: "parcelado", installmentCount: "3", every: "dias", everyDays: bad });
      expect(validateTitleForm(values, { total: 35000 }).everyDays, `everyDays="${bad}"`).toBe("Informe de quantos em quantos dias (de 1 a 366).");
    }
  });

  it("item 12: 'a cada N dias' válido não dá erro, e meses/semanas não exigem N", () => {
    const ok = base({ paymentMode: "parcelado", installmentCount: "3", every: "dias", everyDays: "45" });
    expect(validateTitleForm(ok, { total: 35000 }).everyDays).toBeUndefined();
    const monthly = base({ paymentMode: "parcelado", installmentCount: "3", every: "mes", everyDays: "" });
    expect(validateTitleForm(monthly, { total: 35000 }).everyDays).toBeUndefined();
  });
});
