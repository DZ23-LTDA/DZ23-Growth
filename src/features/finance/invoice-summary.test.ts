import { describe, expect, it } from "vitest";

import { invoiceInPeriod, paidWithin, sumCents, summarizeInvoices } from "./invoice-summary";

import type { Invoice } from "./invoice-view";

/**
 * F3-FIX12: o resumo do financeiro (Relatórios, Painel, Resumo financeiro) soma em centavos inteiros, separa
 * receber de pagar e usa a data REAL do pagamento (`paidOn` da API) para o período do que foi pago.
 */
const TODAY = "2026-12-09";

function inv(patch: Partial<Invoice> = {}): Invoice {
  return {
    id: "i-1", customer: "Padaria Sol", description: "Mensalidade", amount: 100, amountCents: 10_000, openAmount: 100, openCents: 10_000,
    status: "aberta", dueAt: "2026-12-20", createdAt: "2026-11-01T12:00:00.000Z", direction: "receber", origin: "manual", ...patch,
  };
}

const paid = (patch: Partial<Invoice>) => inv({ status: "paga", openAmount: 0, openCents: 0, ...patch });

describe("F3-FIX12: resumo do financeiro", () => {
  it("Receita (pago) soma só contas a RECEBER pagas; despesas pagas somam só contas a PAGAR", () => {
    const rows = [
      paid({ id: "r1", amountCents: 10_000, amount: 100, paidAt: "2026-12-01" }),
      paid({ id: "p1", direction: "pagar", amountCents: 7_000, amount: 70, paidAt: "2026-12-02" }),
    ];
    const summary = summarizeInvoices(rows, { days: 30, today: TODAY });
    expect(summary.paidRevenueCents).toBe(10_000n);
    expect(summary.paidExpensesCents).toBe(7_000n);
  });

  it("mês trocado: vence em outubro, paga em dezembro → conta no período de dezembro pelo pagamento, não pelo vencimento", () => {
    const rows = [
      paid({ id: "late", dueAt: "2026-10-10", paidAt: "2026-12-05", amountCents: 5_000 }),
      paid({ id: "early", dueAt: "2026-12-05", paidAt: "2026-10-01", amountCents: 3_000 }),
    ];
    const summary = summarizeInvoices(rows, { days: 7, today: TODAY });
    expect(summary.paidRevenueCents).toBe(5_000n);
    expect(summary.periodRows.map((row) => row.id)).toEqual(["late"]);
  });

  it("parcial e estornada (voltou a aberta) não entram no pago; o em aberto usa o que FALTA pagar, só de receber", () => {
    const rows = [
      inv({ id: "parcial", amountCents: 10_000, openCents: 6_000, openAmount: 60 }),
      inv({ id: "estornada", amountCents: 4_000, openCents: 4_000, openAmount: 40 }),
      inv({ id: "despesa", direction: "pagar", amountCents: 9_000, openCents: 9_000 }),
      inv({ id: "vencida", status: "vencida", dueAt: "2026-12-01", amountCents: 2_000, openCents: 2_000 }),
    ];
    const summary = summarizeInvoices(rows, { days: 30, today: TODAY });
    expect(summary.paidRevenueCents).toBe(0n);
    expect(summary.openReceivableCents).toBe(12_000n);
    expect(summary.overdueReceivableCents).toBe(2_000n);
  });

  it("T-O17-04: 'Vencido' vem só do status do servidor: aberta com vencimento no sábado 19/12 NÃO soma na segunda 21/12", () => {
    const rows = [
      inv({ id: "sabado", status: "aberta", dueAt: "2026-12-19", amountCents: 8_000, openCents: 8_000 }),
      inv({ id: "servidor", status: "vencida", dueAt: "2026-12-10", amountCents: 3_000, openCents: 3_000 }),
    ];
    const summary = summarizeInvoices(rows, { days: 30, today: "2026-12-21" });
    expect(summary.overdueReceivableCents).toBe(3_000n);
    expect(summary.openReceivableCents).toBe(11_000n);
  });

  it("soma em centavos inteiros (sem erro de ponto flutuante)", () => {
    const rows = Array.from({ length: 10 }, (_, index) => paid({ id: `c${index}`, amountCents: 10, amount: 0.1, paidAt: TODAY }));
    expect(sumCents(rows, (row) => row.amountCents)).toBe(100n);
    expect(summarizeInvoices(rows, { days: null, today: TODAY }).paidRevenueCents).toBe(100n);
  });

  it("período do pago compara a DATA do pagamento no dia da empresa; sem período, tudo; sem data de pagamento, fora", () => {
    expect(paidWithin(paid({ paidAt: "2026-11-09" }), 30, TODAY)).toBe(true);
    expect(paidWithin(paid({ paidAt: "2026-11-08" }), 30, TODAY)).toBe(false);
    expect(paidWithin(paid({ paidAt: "2026-12-10" }), 30, TODAY)).toBe(false);
    expect(paidWithin(paid({ paidAt: "2020-01-01" }), null, TODAY)).toBe(true);
    expect(paidWithin(paid({}), 30, TODAY)).toBe(false);
  });

  it("lista do período: paga pela data do pagamento; as outras pela criação do título (createdAt)", () => {
    const now = new Date("2026-12-09T15:00:00.000Z");
    expect(invoiceInPeriod(paid({ paidAt: "2026-12-08", createdAt: "2025-01-01T00:00:00.000Z" }), 7, TODAY, now)).toBe(true);
    expect(invoiceInPeriod(inv({ createdAt: "2026-12-08T10:00:00.000Z" }), 7, TODAY, now)).toBe(true);
    expect(invoiceInPeriod(inv({ createdAt: "2026-10-01T10:00:00.000Z" }), 7, TODAY, now)).toBe(false);
  });
});
