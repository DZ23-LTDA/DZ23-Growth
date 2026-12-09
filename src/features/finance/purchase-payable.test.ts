import { describe, expect, it } from "vitest";

import type { FinanceCategory } from "./api";
import { buildPurchasePayableBody, isoDateFromToday, pickPurchaseCategory } from "./purchase-payable";

const cat = (id: string, name: string, kind: FinanceCategory["kind"], active = true): FinanceCategory => ({ id, name, kind, active, parentId: null });

describe("F3-C6: conta a pagar da compra no financeiro novo", () => {
  it("prefere a categoria de despesa Fornecedores; senão a primeira de despesa ativa; sem despesa, nenhuma", () => {
    expect(pickPurchaseCategory([cat("a", "Aluguel", "despesa"), cat("f", " fornecedores ", "despesa")])?.id).toBe("f");
    expect(pickPurchaseCategory([cat("r", "Vendas", "receita"), cat("a", "Aluguel", "despesa")])?.id).toBe("a");
    expect(pickPurchaseCategory([cat("a", "Aluguel", "despesa", false), cat("r", "Vendas", "receita")])).toBeNull();
  });

  it("monta o corpo em centavos, direção pagar, uma parcela e chave estável por compra", () => {
    const body = buildPurchasePayableBody({
      purchaseId: "po-1", number: "PC-7", productName: "Farinha", supplierId: "sup-1", totalCents: 2_000, dueDate: "2026-12-23", competenceDate: "2026-12-09",
    }, "cat-f");
    expect(body).toEqual({
      idempotencyKey: "compra-po-1", direction: "pagar", partyId: "sup-1", description: "Compra PC-7 · Farinha", competenceDate: "2026-12-09",
      allocations: [{ categoryId: "cat-f", amountCents: 2_000 }], installments: [{ dueDate: "2026-12-23", amountCents: 2_000 }], fineBp: 0, interestMonthlyBp: 0,
    });
    expect(buildPurchasePayableBody({ purchaseId: "po-2", number: "PC-8", productName: "X", totalCents: 1, dueDate: "d", competenceDate: "c" }, "c")).not.toHaveProperty("partyId");
  });

  it("calcula a data local", () => {
    expect(isoDateFromToday(14, new Date(2026, 11, 9))).toBe("2026-12-23");
    expect(isoDateFromToday(0, new Date(2026, 11, 31))).toBe("2026-12-31");
    expect(isoDateFromToday(1, new Date(2026, 11, 31))).toBe("2027-01-01");
  });
});
