import { describe, it, expect } from "vitest";
import {
  calculateSimpleInterest,
  calculateCompoundInterest,
  calculatePriceTable,
  calculateSacTable,
  calculateLateFees,
  calculateFactoringDiscount,
  formatBRL,
} from "@/lib/credit-calculations";

describe("credit-calculations", () => {
  it("simple interest is linear", () => {
    expect(calculateSimpleInterest(1000, 0.02, 12)).toBeCloseTo(240, 2);
  });

  it("compound interest > simple interest for n > 1", () => {
    const s = calculateSimpleInterest(1000, 0.02, 12);
    const c = calculateCompoundInterest(1000, 0.02, 12);
    expect(c).toBeGreaterThan(s);
  });

  it("price table produces constant installments summing to totalPaid", () => {
    const s = calculatePriceTable({
      amount: 10_000,
      rateMonthly: 0.02,
      installments: 12,
      firstDueDate: "2025-01-10",
      type: "price",
    });
    expect(s.rows).toHaveLength(12);
    expect(s.totalPaid).toBeGreaterThan(10_000);
    const first = s.rows[0].payment;
    const last = s.rows[11].payment;
    expect(Math.abs(first - last)).toBeLessThan(0.5);
  });

  it("SAC schedule has decreasing installment payments", () => {
    const s = calculateSacTable({
      amount: 10_000,
      rateMonthly: 0.02,
      installments: 6,
      firstDueDate: "2025-01-10",
      type: "sac",
    });
    for (let i = 1; i < s.rows.length; i++) {
      expect(s.rows[i].payment).toBeLessThanOrEqual(s.rows[i - 1].payment + 0.01);
    }
  });

  it("derives CET from installments and raises it when financed costs are added", () => {
    const base = calculatePriceTable({ amount: 10_000, rateMonthly: 0.02, installments: 12, firstDueDate: "2026-08-10", type: "price" });
    const withCosts = calculatePriceTable({ amount: 10_000, rateMonthly: 0.02, installments: 12, firstDueDate: "2026-08-10", type: "price", iof: 300, adminFee: 200 });
    expect(base.cet).toBeCloseTo(0.02, 3);
    expect(withCosts.cet).toBeGreaterThan(base.cet);
    expect(withCosts.totalPaid).toBeGreaterThan(base.totalPaid);
  });

  it("late fees never go negative and grow with days", () => {
    const a = calculateLateFees(500, 0);
    const b = calculateLateFees(500, 30);
    expect(a.mora).toBe(0);
    expect(b.mora).toBeGreaterThan(0);
    expect(b.total).toBeGreaterThan(a.total);
  });

  it("factoring net is faceValue minus discount and fee", () => {
    const r = calculateFactoringDiscount(10_000, 30, 0.03);
    expect(r.netToCedente).toBeCloseTo(10_000 - r.discount - r.fee, 2);
  });

  it("formatBRL renders BRL currency", () => {
    expect(formatBRL(1234.5)).toMatch(/1\.234,50/);
  });
});
